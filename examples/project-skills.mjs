import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { matchesGlob } from 'node:path'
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

// The commit pins all evidence to one tree, including a package inside a monorepo.
// A package release line and the content of its public sources govern skill reuse.
async function inspectPackage(directory) {
  const git = simpleGit(directory)
  const commit = (await git.revparse(['HEAD'])).trim()
  const prefix = (await git.revparse(['--show-prefix'])).trimEnd().replace(/\/$/, '')
  const tree = prefix ? commit + ':' + prefix : commit
  const manifest = JSON.parse(await git.show([commit + ':' + (prefix ? prefix + '/' : '') + 'package.json']))
  const version = parseVersion(manifest.version)
  if (!version || !manifest.name) throw new Error('Expected a named, versioned package in ' + directory)
  const api = Object.fromEntries(['name', 'description', 'keywords', 'type', 'main', 'module', 'browser',
    'exports', 'imports', 'types', 'typings', 'typesVersions', 'bin', 'engines', 'peerDependencies']
    .filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]]))
  const targets = entryPaths([api.main, api.module, api.browser, api.exports, api.imports, api.types, api.typings, api.typesVersions, api.bin])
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
  const fingerprint = createHash('sha256').update(JSON.stringify([authorFormat, api,
    evidence.map(({ path, blob }) => [path, blob])])).digest('hex')
  const repository = (typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url) || directory
  return { git, api, evidence, source: { package: manifest.name, version: manifest.version, commit, repository,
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
    '', '# Use ' + api.name, '', description, '', ...instructions, '', '## References', '',
    ...Array.from(links, ([path, file]) => '- [' + path + '](' + file + ')'), ''].join('\n')
  const passages = []
  // Keep each inspection small and cover all retained text, including API and usage references.
  for (const [file, content] of Object.entries(files)) {
    for (const match of content.matchAll(/[\s\S]{1,650}(?:\n|[ \t]|$)|[\s\S]{1,650}/g)) {
      const label = match[0].trim().split(/\r?\n/, 1)[0].slice(0, 64).trim()
      if (label) passages.push({ file, label, span: [match.index, match.index + match[0].length] })
    }
  }
  const now = new Date().toISOString()
  return { description, files, passages, source: { ...source, createdAt: previous?.source.createdAt ?? now,
    generatedAt: now, paths: selected.map(row => row.path), omittedFiles: evidence.length - selected.length } }
}

// Use the package name as the stable claim key. Recheck the selected package,
// even when another checkout was the most recent one to enter the library.
export async function openProjectSkills({ repositories = [], storeDir, generateJson, judge, ...options }) {
  const packages = new Map()
  for (const input of repositories) {
    const directory = await realpath(input)
    const { name } = JSON.parse(await simpleGit(directory).show(['HEAD:./package.json']))
    if (typeof name !== 'string' || !name.trim()) throw new Error('Expected a named package in ' + directory)
    if (packages.has(name)) throw new Error('Duplicate package in this scope: ' + name)
    packages.set(name, directory)
  }
  const library = await createDryrag({
    ...options, plugins: options.plugins ?? (options.storage ? undefined : async host => { host.use(diskPlugin, { directory: storeDir }) }),
    judge, retrievalOptions: { ...options.retrievalOptions, indexPassageText: true },
    async assess({ artifact }) {
      const directory = packages.get(artifact.id)
      if (artifact.catalog !== catalog || !directory) return { state: 'unknown', reason: 'Supply the source checkout for this package' }
      const { source } = await inspectPackage(directory)
      if (artifact.source?.repository !== source.repository || source.package !== artifact.id) {
        return { state: 'unknown', reason: 'The package source does not match the recorded repository' }
      }
      if (source.releaseLine !== artifact.source.releaseLine) return { state: 'stale', reason: 'Major or minor release changed' }
      if (source.fingerprint !== artifact.source.fingerprint) return { state: 'stale', reason: 'Package API, documentation or usage changed' }
      return { state: 'fresh' }
    },
    async generate({ request, previous, reason }) {
      const key = previous?.id ?? request.key
      if (!packages.has(key) || (previous?.catalog ?? request.catalog) !== catalog) throw new Error('Select a registered package for generation')
      return writePackageSkill(await inspectPackage(packages.get(key)), previous, reason, generateJson)
    },
    async validate({ artifact }) {
      const directory = packages.get(artifact.id)
      if (!directory || artifact.catalog !== catalog) throw new Error('Select a registered package for publication')
      const { source } = await inspectPackage(directory)
      if (artifact.id !== source.package || artifact.source?.fingerprint !== source.fingerprint ||
          artifact.source.releaseLine !== source.releaseLine || artifact.source.repository !== source.repository) {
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
