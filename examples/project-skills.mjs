import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { join, matchesGlob } from 'node:path'
import micromatch from 'micromatch'
import { parse as parseVersion } from 'semver'
import { simpleGit } from 'simple-git'
import { z } from 'zod'
import { parse as parseYaml } from 'yaml'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'

const catalog = 'repository-packages'
const authorFormat = 1
const step = z.object({ instruction: z.string().trim().min(1), citation: z.string() })
const lesson = z.object({ description: z.string().trim().min(1).max(1024), steps: z.array(step).min(1).max(6) })

// Conditional exports and bin maps can contain nested targets with any path.
function entryPaths(value) {
  if (typeof value === 'string') return [value.replace(/^\.\//, '')]
  return value && typeof value === 'object' ? Object.values(value).flatMap(entryPaths) : []
}

// Artifact identities come from a committed package name or a public import path.
// A workspace glob alone does not establish that a directory is a package.
async function packageInventory(directory, git, commit) {
  const prefix = (await git.revparse(['--show-prefix'])).trimEnd()
  const root = prefix ? commit + ':' + prefix.slice(0, -1) : commit
  const tree = (await git.raw(['ls-tree', '--full-tree', '-rtz', root])).split('\0')
  const dirs = tree.filter(row => row.startsWith('040000 tree ')).map(row => row.slice(row.indexOf('\t') + 1))
  const files = new Set(tree.filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.slice(row.indexOf('\t') + 1)))
  const readManifest = async path => JSON.parse(await git.show([commit + ':' + prefix + path]))
  const manifest = await readManifest('package.json')
  const patterns = files.has('pnpm-workspace.yaml')
    ? parseYaml(await git.show([commit + ':' + prefix + 'pnpm-workspace.yaml']))?.packages ?? ['**']
    : manifest.workspaces?.packages ?? manifest.workspaces ?? []
  const members = micromatch(dirs, patterns, { dot: true }).filter(path => !path.split('/').includes('node_modules'))
  // A recursive pattern discovers manifests. A declared module directory can
  // also own public imports when the root package supplies its manifest.
  const moduleDirs = new Set(micromatch(members, patterns.filter(glob => !glob.includes('**') && !glob.startsWith('!'))))
  const result = new Map()
  function register(path, pkg, owner, imports = []) {
    if (!pkg.name || result.has(pkg.name)) throw new Error('Missing or duplicate package name: ' + pkg.name)
    result.set(pkg.name, { git, commit, prefix: prefix + path, manifest: pkg,
      directory: join(directory, path), owner, imports, memberPath: path })
  }
  if (manifest.version || !patterns.length) register('', manifest)
  for (const path of members) {
    const exports = Object.entries(manifest.exports ?? {}).filter(([key, value]) => key.startsWith('./') &&
      entryPaths(value).some(target => target.startsWith(path + '/')))
    const imports = exports.map(([key]) => manifest.name + key.slice(1))
    if (files.has(path + '/package.json')) {
      register(path, await readManifest(path + '/package.json'), undefined, imports)
      continue
    }
    if (!moduleDirs.has(path)) continue
    // Group the root's named exports for this directory under its shortest public import.
    const primary = exports.map(([key]) => key).filter(key => !key.includes('*')).sort((a, b) => a.length - b.length)[0]
    if (!primary || !manifest.version) continue
    const localTargets = exports.flatMap(([, value]) => entryPaths(value))
      .filter(target => target.startsWith(path + '/')).map(target => target.slice(path.length + 1))
    register(path, { name: manifest.name + primary.slice(1), version: manifest.version,
      repository: manifest.repository, exports: Object.fromEntries(exports),
      type: manifest.type }, { name: manifest.name, localTargets }, imports)
  }
  if (!result.size) throw new Error('No versioned packages or public workspace modules in ' + directory)
  const paths = Array.from(result.values(), item => item.memberPath)
  for (const item of result.values()) {
    const prefix = item.memberPath && item.memberPath + '/'
    item.excluded = paths.filter(path => path !== item.memberPath && path.startsWith(prefix)).map(path => path.slice(prefix.length))
  }
  return result
}

// A skill depends on its own committed sources and its owner's release line.
async function inspectPackage({ git, commit, prefix, directory, manifest, excluded, owner, imports }) {
  const path = prefix.replace(/\/$/, '')
  const tree = path ? commit + ':' + path : commit
  const version = parseVersion(manifest.version)
  if (!version || !manifest.name) throw new Error('Expected a named, versioned package in ' + directory)
  const api = Object.fromEntries(['name', 'description', 'keywords', 'type', 'main', 'module', 'browser',
    'exports', 'imports', 'types', 'typings', 'typesVersions', 'bin', 'engines', 'peerDependencies']
    .filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]]))
  const targets = owner?.localTargets ?? entryPaths([api.main, api.module, api.browser, api.exports, api.imports, api.types, api.typings, api.typesVersions, api.bin])
  const listing = await git.raw(['ls-tree', '--full-tree', '-rlz', tree])
  const entries = listing.split('\0')
  const nestedPackages = entries.flatMap(entry => {
    const match = /\t(.+)\/package\.json$/.exec(entry)
    return match ? [match[1] + '/'] : []
  })
  const evidence = []
  for (const entry of entries) {
    const row = /^(100644|100755) blob (\w+)\s+(\d+)\t([^\r\n]+)$/.exec(entry)
    if (!row) continue
    const [, , blob, size, path] = row
    if (/(^|\/)(?:\.|node_modules\/|vendor\/|coverage\/)/.test(path)) continue
    if (path === 'package.json' || excluded.some(dir => path.startsWith(dir + '/'))) continue
    const readme = /^readme(?:\.md|\.markdown|\.rst|\.txt)?$/i.test(path)
    const docs = /^(?:docs?|examples?|usage)\//i.test(path) && /\.(?:md|mdx|txt|[cm]?[jt]sx?)$/i.test(path)
    const entrypoint = targets.some(pattern => matchesGlob(path, pattern))
    // A public entry can re-export code from any directory. Track package code
    // conservatively and leave sibling workspace packages to their own skills.
    const code = /\.[cm]?[jt]sx?$/.test(path) && !nestedPackages.some(prefix => path.startsWith(prefix)) &&
      !/(^|[/.])(?:__tests__|tests?|specs?|fixtures?)(?:[/.]|$)/.test(path)
    if (readme || docs || entrypoint || code) {
      evidence.push({ path, blob, size: Number(size), order: readme ? 0 : entrypoint ? 1 : docs ? 2 : 3 })
    }
  }
  evidence.sort((a, b) => a.order - b.order || (a.path < b.path ? -1 : 1))
  const fingerprint = createHash('sha256').update(JSON.stringify([authorFormat, api, ...(imports.length ? [imports] : []),
    evidence.map(({ path, blob }) => [path, blob])])).digest('hex')
  const repository = (typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url) || directory
  return { git, api, imports, evidence, source: { package: manifest.name, version: manifest.version, commit, repository, directory: path || '.', ...(owner && { owner: owner.name }),
    releaseLine: version.major + '.' + version.minor, fingerprint } }
}

// Retain bounded references and cite their exact text in the skill. A host can
// supply the same model callback as the UI and testing examples.
async function writePackageSkill(snapshot, previous, reason, generateJson) {
  const { api, git, source, evidence } = snapshot
  const candidates = evidence.filter(row => row.size > 0 && row.size <= 65536).slice(0, 12)
  const references = Object.fromEntries(await Promise.all(candidates.map(async ({ path, blob }) =>
    [path, await git.catFile(['blob', blob])])))
  const selected = candidates.filter(({ path }) => {
    if (references[path].trim() && !/[\0\uFFFD]/u.test(references[path])) return true
    delete references[path]
    return false
  })
  if (!selected.length) throw new Error('No readable documentation or public source for ' + api.name)
  const readme = selected.find(row => row.order === 0)
  const primary = readme ?? selected[0]
  const body = references[primary.path]
  const summary = body.split(/\r?\n\s*\r?\n/).find(line => /^[\p{L}]/u.test(line.trim()))
  let description = (api.description || summary || 'Use the public API of ' + api.name).trim().slice(0, 1024)
  const steps = []
  if (generateJson) {
    const evidence = new Map()
    const perFile = Math.min(4000, Math.floor(16000 / selected.length))
    for (const [path, content] of Object.entries(references)) {
      // Let the author select repository text by ID. The library supplies the exact quote.
      const blocks = content.slice(0, perFile).match(/^```[^\n]*\n[\s\S]*?^```[^\n]*|(?:^(?!```)[^\n]+(?:\n|$))+/gm) ?? []
      for (const block of blocks) {
        evidence.set('s' + (evidence.size + 1), { path, quote: block.trim().slice(0, 900) })
      }
    }
    const result = lesson.parse(await generateJson({
      system: await readFile(new URL('./skills/document-package/SKILL.md', import.meta.url), 'utf8'),
      prompt: JSON.stringify({ package: api, reason, previousSkill: previous?.files['SKILL.md']?.slice(0, 3000),
        evidence: Object.fromEntries(evidence) }),
      schema: z.toJSONSchema(lesson.extend({ steps: z.array(step.extend({ citation: z.enum([...evidence.keys()]) })).min(1).max(6) }))
    }))
    description = result.description
    for (const { instruction, citation } of result.steps) {
      if (!evidence.has(citation)) throw new Error('Skill step lacks source evidence: ' + citation)
      steps.push({ instruction, ...evidence.get(citation) })
    }
  } else {
    const usage = /^#{1,6}\s+(?:usage|quick start|getting started|examples?)\b/im.exec(body)
    const samples = [...body.slice(usage?.index ?? 0).matchAll(/^```[^\n]*\n[\s\S]+?^```[ \t]*$/gm)]
      .map(match => match[0]).filter(sample => sample.length <= 1000).slice(0, 3)
    for (const quote of samples.length ? samples : [summary?.trim() ?? body.trim().slice(0, 500)]) {
      steps.push({ instruction: 'See the example in ' + primary.path + '.', path: primary.path, quote })
    }
  }
  const links = new Map(selected.map(({ path }, i) => [path, 'references/source-' + (i + 1) + '.md']))
  const files = {}
  for (const [path, file] of links) files[file] = '# ' + path + '\n\n' + references[path]
  const instructions = steps.map(({ instruction, path, quote }) => {
    if (!quote.trim() || !Object.hasOwn(references, path) || !references[path].includes(quote)) throw new Error('Skill step lacks source evidence in ' + path)
    return instruction + '\n\n' + quote + '\n\n[Source](' + links.get(path) + ')'
  })
  const name = api.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64).replace(/-$/, '')
  if (!name) throw new Error('Package name cannot identify a skill')
  files['SKILL.md'] = ['---', 'name: ' + JSON.stringify(name), 'description: ' + JSON.stringify(description), '---',
    '', '# Use ' + api.name, '', description, '', ...instructions, '',
    ...(snapshot.imports.length ? ['## Public imports', '', ...snapshot.imports.map(name => '- `' + name + '`'), ''] : []),
    '## References', '',
    ...Array.from(links, ([path, file]) => '- [' + path + '](' + file + ')'), ''].join('\n')
  const now = new Date().toISOString()
  return { description, files, ...(snapshot.imports.length && { entries: snapshot.imports }), searchableFiles: Object.keys(files), source: { ...source, createdAt: previous?.source.createdAt ?? now,
    generatedAt: now, paths: selected.map(row => row.path), omittedFiles: evidence.length - selected.length } }
}

// Use the package name as the stable claim key. Recheck the selected package,
// even when another checkout was the most recent one to enter the library.
export async function openProjectSkills({ repositories = [], storeDir, generateJson, judge, ...options }) {
  const packages = new Map()
  for (const input of repositories) {
    const directory = await realpath(input)
    const git = simpleGit(directory)
    let version, inventory
    // Resolve the current commit for every check. Reuse its immutable workspace
    // inventory across sibling packages and rebuild it when HEAD changes.
    async function current() {
      const commit = (await git.revparse(['HEAD'])).trim()
      if (commit !== version) {
        inventory = await packageInventory(directory, git, commit)
        version = commit
      }
      return inventory
    }
    for (const name of (await current()).keys()) {
      if (packages.has(name)) throw new Error('Duplicate package in this scope: ' + name)
      packages.set(name, current)
    }
  }
  const library = await createDryrag({
    ...options, plugins: options.plugins ?? (options.storage ? undefined : async host => { host.use(diskPlugin, { directory: storeDir }) }),
    judge, retrievalOptions: { ...options.retrievalOptions, indexPassageText: true },
    async assess({ artifact }) {
      const member = (await packages.get(artifact.id)?.())?.get(artifact.id)
      if (artifact.catalog !== catalog || !member) return { state: 'unknown', reason: 'Supply the source checkout for this package' }
      const { source } = await inspectPackage(member)
      if (artifact.source?.repository !== source.repository || source.package !== artifact.id) {
        return { state: 'unknown', reason: 'The package source does not match the recorded repository' }
      }
      if (source.directory !== artifact.source.directory) return { state: 'stale', reason: 'Package source directory changed' }
      if (source.releaseLine !== artifact.source.releaseLine) return { state: 'stale', reason: 'Major or minor release changed' }
      if (source.fingerprint !== artifact.source.fingerprint) return { state: 'stale', reason: 'Package API, documentation or usage changed' }
      return { state: 'fresh' }
    },
    async generate({ request, previous, reason }) {
      const key = previous?.id ?? request.key
      const member = (await packages.get(key)?.())?.get(key)
      if (!member || (previous?.catalog ?? request.catalog) !== catalog) throw new Error('Select a registered package for generation')
      return writePackageSkill(await inspectPackage(member), previous, reason, generateJson)
    },
    async validate({ artifact }) {
      const member = (await packages.get(artifact.id)?.())?.get(artifact.id)
      if (!member || artifact.catalog !== catalog) throw new Error('Select a registered package for publication')
      const { source } = await inspectPackage(member)
      if (artifact.id !== source.package || artifact.source?.fingerprint !== source.fingerprint ||
          artifact.source.releaseLine !== source.releaseLine || artifact.source.repository !== source.repository ||
          artifact.source.directory !== source.directory) {
        throw new Error('Package evidence changed during generation')
      }
      const skill = artifact.files['SKILL.md']
      const header = skill?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
      const metadata = header && parseYaml(header[1])
      if (!metadata?.name || metadata.description !== artifact.description ||
          !artifact.source.paths?.length || !artifact.source.paths.every((path, i) => {
            const file = 'references/source-' + (i + 1) + '.md'
            return skill.includes('](' + file + ')') && artifact.files[file]?.startsWith('# ' + path + '\n\n')
          })) throw new Error('Expected a package skill with linked source references')
    }
  })
  return { library, packages: [...packages.keys()], catalog }
}
