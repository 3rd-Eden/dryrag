import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { basename, extname, join, matchesGlob } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseIni } from 'ini'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { toString as nodeText } from 'mdast-util-to-string'
import micromatch from 'micromatch'
import { parse as parseVersion } from 'semver'
import { simpleGit } from 'simple-git'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { parse as parseYaml } from 'yaml'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'

const catalog = 'repository-packages'
const authorFormat = 2
const step = z.object({ instruction: z.string().trim().min(1), citation: z.string() })
const section = z.object({
  heading: z.string().trim().min(1).max(120),
  summary: z.preprocess(
    val => (typeof val === 'string' && !val.trim() ? null : val),
    z.string().trim().min(1).max(600).nullish()
  ),
  steps: z.array(step).min(1).max(4)
})
const authoredSections = z.object({
  description: z.string().trim().min(1).max(1024),
  sections: z.array(section).min(1).max(6)
})
const legacyLesson = z.object({
  description: z.string().trim().min(1).max(1024),
  steps: z.array(step).min(1).max(6)
})

const languageByExt = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx',
  '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx',
  '.py': 'py', '.go': 'go', '.rs': 'rust', '.rb': 'rb',
  '.java': 'java', '.kt': 'kotlin', '.scala': 'scala', '.swift': 'swift',
  '.cs': 'csharp', '.php': 'php', '.ex': 'elixir', '.exs': 'elixir',
  '.dart': 'dart', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
  '.sh': 'sh', '.yaml': 'yaml', '.yml': 'yaml', '.json': 'json', '.toml': 'toml',
  '.tf': 'hcl', '.hcl': 'hcl', '.proto': 'protobuf', '.graphql': 'graphql', '.graphqls': 'graphql'
}

// Conditional exports and bin maps can contain nested targets with any path.
function entryPaths(value) {
  if (typeof value === 'string') return [value.replace(/^\.\//, '')]
  return value && typeof value === 'object' ? Object.values(value).flatMap(entryPaths) : []
}

// Freshness rule: patch releases reuse the existing skill while minor/major lines
// or Go major module paths establish a new compatibility boundary.
function parseReleaseLine(version, ecosystem, id) {
  if (typeof version === 'string' && version.trim()) {
    const parsed = parseVersion(version.trim())
    if (parsed) return parsed.major + '.' + parsed.minor
    const numeric = /^v?(\d+)\.(\d+)/i.exec(version.trim())
    if (numeric) return numeric[1] + '.' + numeric[2]
  }
  if (ecosystem === 'go') {
    const major = /\/(v\d+)$/.exec(id)
    if (major) return major[1]
  }
  return null
}

// Normalize remote and manifest repository locators to credential-free identifiers
// before storing them in artifact provenance or SKILL.md frontmatter.
function normalizeRepository(value, fallback = '') {
  const raw = typeof value === 'string'
    ? value.trim()
    : value && typeof value === 'object' && typeof value.url === 'string'
      ? value.url.trim()
      : ''
  if (!raw) return fallback
  const candidate = raw.replace(/^git\+/, '')
  const scp = /^[^@\s/]+@([^:\s/]+):([^\s?#]+)$/.exec(candidate)
  if (scp) {
    const slug = scp[2].replace(/^\/+|(?:\.git)?\/?$/g, '')
    return slug ? `${scp[1]}/${slug}` : fallback
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'file:') return fileURLToPath(parsed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ssh:' || parsed.protocol === 'git:') {
      parsed.username = ''
      parsed.password = ''
      parsed.search = ''
      parsed.hash = ''
      parsed.pathname = parsed.pathname.replace(/(?:\.git)?\/+$/, '').replace(/\.git$/, '') || '/'
      return parsed.href.replace(/\/$/, '')
    }
  } catch { /* shorthand slug or local filesystem path */ }
  return candidate.replace(/\/\/[^/\s]+@/, '//').replace(/[?#].*$/, '').replace(/(?:\.git)?\/+$/, '').replace(/\.git$/, '')
}

// Identity rule: derive stable provenance and fallback identity from a remote URL
// when a repository has no package manifest (docs, schemas, or ops configs).
async function remoteIdentity(git, directory) {
  let raw = ''
  try {
    raw = (await git.raw(['config', '--get', 'remote.origin.url'])).trim()
  } catch { /* local checkout without a configured remote */ }
  if (raw) {
    const normalized = normalizeRepository(raw, directory)
    const stripped = raw.replace(/^git\+/, '')
    const scp = /^[^@\s/]+@[^:\s/]+:([^\s?#]+)$/.exec(stripped)
    if (scp) {
      const slug = scp[1].replace(/^\/+|(?:\.git)?\/?$/g, '')
      if (slug) return { url: normalized, slug }
    }
    try {
      const parsed = new URL(stripped)
      if (parsed.protocol !== 'file:') {
        const slug = parsed.pathname.replace(/^\/+|(?:\.git)?\/?$/g, '')
        if (slug) return { url: normalized, slug }
      }
    } catch { /* local filesystem remote path */ }
  }
  return { url: directory, slug: basename(directory) }
}

function parseGoMod(text) {
  const clean = text.replace(/(?:^|\s)\/\/.*$/gm, '')
  const mod = /^\s*module\s+"?([^\s"]+)"?/m.exec(clean)?.[1]
  const go = /^\s*go\s+([0-9.]+)/m.exec(clean)?.[1]
  return mod ? { name: mod, goVersion: go } : null
}

function parseGoWork(text) {
  const clean = text.replace(/(?:^|\s)\/\/.*$/gm, '')
  const dirs = []
  for (const block of clean.matchAll(/^\s*use\s*\(([\s\S]*?)\)/gm)) {
    for (const line of block[1].split(/\r?\n/)) {
      const item = line.trim().replace(/^"|"$/g, '')
      if (item) dirs.push(item.replace(/^\.\/?/, ''))
    }
  }
  for (const single of clean.matchAll(/^\s*use\s+(?!\()"?([^\s"()]+)"?/gm)) {
    dirs.push(single[1].replace(/^\.\/?/, ''))
  }
  return [...new Set(dirs)]
}

function resolveCargoWorkspaceFields(pkg, workspacePkg = {}) {
  const resolved = {}
  for (const [key, value] of Object.entries(pkg ?? {})) {
    resolved[key] = value && typeof value === 'object' && value.workspace === true ? workspacePkg[key] : value
  }
  return resolved
}

function parsePyprojectManifest(raw, fallbackUrl) {
  const parsed = parseToml(raw)
  const project = parsed.project ?? {}
  const poetry = parsed.tool?.poetry ?? {}
  const name = project.name ?? poetry.name
  const rawVersion = project.version ?? poetry.version
  const version = typeof rawVersion === 'string' ? rawVersion : null
  const description = typeof (project.description ?? poetry.description) === 'string'
    ? (project.description ?? poetry.description) : undefined
  const keywords = Array.isArray(project.keywords ?? poetry.keywords) ? (project.keywords ?? poetry.keywords) : undefined
  const requiresPython = project['requires-python'] ?? poetry.dependencies?.python
  const scripts = { ...poetry.scripts, ...project.scripts, ...project['gui-scripts'] }
  const consoleCommands = Object.keys(scripts)
  const scriptTargets = Object.values(scripts)
    .filter(target => typeof target === 'string')
    .flatMap(target => {
      const mod = target.split(':')[0]?.trim()
      if (!mod || !/^[\w.]+$/.test(mod)) return []
      const rel = mod.replaceAll('.', '/') + '.py'
      return [rel, 'src/' + rel]
    })
  const urls = project.urls ?? {}
  const repository = normalizeRepository(
    urls.Repository ?? urls.repository ?? urls.Source ?? urls.source ??
    urls.Homepage ?? urls.homepage ?? poetry.repository,
    fallbackUrl
  )
  const modName = name ? name.replace(/^.*\//, '').replace(/[-.]+/g, '_').toLowerCase() : null
  const entryTargets = [
    ...(modName ? [`${modName}/__init__.py`, `src/${modName}/__init__.py`, `${modName}/__main__.py`, `src/${modName}/__main__.py`] : []),
    ...scriptTargets, 'app/main.py', 'main.py'
  ]
  const entries = [...new Set([...(modName && (project.name || poetry.name) ? [modName] : []), ...consoleCommands])]
  return {
    ecosystem: 'python', name, version, description, keywords, requiresPython,
    ...(consoleCommands.length && { scripts, consoleCommands }), repository, entryTargets, entries,
    uvWorkspace: parsed.tool?.uv?.workspace
  }
}

function readSetupCfg(raw, fallbackUrl) {
  const parsed = parseIni(raw)
  const meta = parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata : {}
  const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined
  const rawVersion = typeof meta.version === 'string' ? meta.version.trim() : ''
  const version = rawVersion && !rawVersion.startsWith('attr:') && !rawVersion.startsWith('file:') ? rawVersion : null
  const description = typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim() : undefined
  const repository = normalizeRepository(meta.url, fallbackUrl)
  const modName = name ? name.replace(/[-.]+/g, '_').toLowerCase() : null
  return {
    ecosystem: 'python', name, version, description, repository,
    entryTargets: modName ? [`${modName}/__init__.py`, `src/${modName}/__init__.py`] : [],
    entries: modName ? [modName] : []
  }
}

function parseCargoManifest(raw, workspacePkg, fallbackUrl) {
  const parsed = parseToml(raw)
  const wsPkg = parsed.workspace?.package ?? workspacePkg ?? {}
  const pkg = parsed.package ? resolveCargoWorkspaceFields(parsed.package, wsPkg) : null
  if (!pkg?.name) return { cargoWorkspace: parsed.workspace, wsPkg }
  const bins = Array.isArray(parsed.bin) ? parsed.bin.map(b => ({ name: b.name, path: b.path })).filter(b => b.name || b.path) : []
  const lib = parsed.lib ? { name: parsed.lib.name, path: parsed.lib.path } : undefined
  const crateIdent = pkg.name.replaceAll('-', '_')
  const entries = [...new Set([pkg.name, ...(crateIdent !== pkg.name ? [crateIdent] : []), ...bins.map(b => b.name).filter(Boolean)])]
  const entryTargets = [lib?.path ?? 'src/lib.rs', 'src/main.rs', ...bins.map(b => b.path).filter(Boolean)]
  return {
    cargoWorkspace: parsed.workspace, wsPkg,
    manifest: {
      ecosystem: 'rust', name: pkg.name, version: typeof pkg.version === 'string' ? pkg.version : null,
      description: pkg.description, keywords: pkg.keywords, edition: pkg.edition,
      rustVersion: pkg['rust-version'], ...(lib && { lib }), ...(bins.length && { bins }),
      repository: normalizeRepository(pkg.repository, fallbackUrl), entryTargets, entries
    }
  }
}

// Artifact identities come from a committed package/module declaration, public import
// subpath, or canonical repository slug when no package manifest exists.
async function packageInventory(directory, git, commit) {
  const prefix = (await git.revparse(['--show-prefix'])).trimEnd()
  const root = prefix ? commit + ':' + prefix.slice(0, -1) : commit
  const tree = (await git.raw(['ls-tree', '--full-tree', '-rtz', root])).split('\0')
  const dirs = tree.filter(row => row.startsWith('040000 tree ')).map(row => row.slice(row.indexOf('\t') + 1))
  const files = new Set(tree.filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.slice(row.indexOf('\t') + 1)))
  const show = path => git.show([commit + ':' + prefix + path])
  const origin = await remoteIdentity(git, directory)
  const result = new Map()

  function register(path, pkg, owner, imports = []) {
    if (!pkg?.name || result.has(pkg.name)) throw new Error('Missing or duplicate package name: ' + pkg?.name)
    result.set(pkg.name, {
      git, commit, prefix: prefix + path, manifest: { ecosystem: 'javascript', ...pkg },
      directory: join(directory, path), owner, imports: [...new Set(imports)], memberPath: path
    })
  }

  function jsImportsAndBins(pkg, excludedDirs = []) {
    if (!pkg.name) return { imports: [], consoleCommands: [] }
    const imports = []
    if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
      const keys = Object.keys(pkg.exports)
      if (keys.some(k => k === '.' || k.startsWith('./'))) {
        for (const [key, value] of Object.entries(pkg.exports)) {
          if (key === './package.json' || key.includes('*')) continue
          const targets = entryPaths(value)
          if (!targets.length || excludedDirs.some(dir => targets.some(t => t.startsWith(dir + '/')))) continue
          if (key === '.') imports.push(pkg.name)
          else if (key.startsWith('./')) imports.push(pkg.name + key.slice(1))
        }
      }
    }
    const consoleCommands = typeof pkg.bin === 'string'
      ? [pkg.name.replace(/^@[^/]+\//, '')]
      : pkg.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin) : []
    return { imports, consoleCommands }
  }

  const ecosystemEntries = []
  let deferredEcosystem = null
  const queueEcosystem = (path, pkg, owner, imports = []) => {
    ecosystemEntries.push([path, pkg, owner, imports])
  }

  if (files.has('Cargo.toml')) {
    const rootCargo = parseCargoManifest(await show('Cargo.toml'), undefined, origin.url)
    if (rootCargo.manifest) queueEcosystem('', rootCargo.manifest, undefined, rootCargo.manifest.entries)
    const ws = rootCargo.cargoWorkspace
    if (Array.isArray(ws?.members) && ws.members.length) {
      const patterns = [
        ...ws.members.map(p => p.replace(/^\.\/+|\/+$/g, '')).filter(p => p && p !== '.'),
        ...(ws.exclude ?? []).map(p => '!' + p.replace(/^\.\/+|\/+$/g, ''))
      ]
      const members = patterns.length ? micromatch(dirs, patterns, { dot: true }) : []
      for (const path of members) {
        if (!files.has(path + '/Cargo.toml')) continue
        const memberCargo = parseCargoManifest(await show(path + '/Cargo.toml'), rootCargo.wsPkg, origin.url)
        if (memberCargo.manifest) queueEcosystem(path, memberCargo.manifest, undefined, memberCargo.manifest.entries)
      }
    }
  }

  if (files.has('pyproject.toml') || files.has('setup.cfg')) {
    const rawPyproject = files.has('pyproject.toml') ? await show('pyproject.toml') : null
    const rootPy = rawPyproject ? parsePyprojectManifest(rawPyproject, origin.url) : null
    const cfgPy = (!rootPy?.name && files.has('setup.cfg')) ? readSetupCfg(await show('setup.cfg'), origin.url) : null
    const mergedPy = rootPy && cfgPy
      ? {
          ...rootPy,
          name: rootPy.name || cfgPy.name,
          version: rootPy.version ?? cfgPy.version,
          description: rootPy.description ?? cfgPy.description,
          repository: rawPyproject && rootPy.repository !== origin.url ? rootPy.repository : cfgPy.repository,
          entryTargets: [...new Set([...cfgPy.entryTargets, ...rootPy.entryTargets])],
          entries: [...new Set([...cfgPy.entries, ...rootPy.entries])]
        }
      : (rootPy ?? cfgPy)
    let pyMembers = 0
    const uvWs = rootPy?.uvWorkspace
    if (Array.isArray(uvWs?.members) && uvWs.members.length) {
      const patterns = [
        ...uvWs.members.map(p => p.replace(/^\.\/+|\/+$/g, '')).filter(p => p && p !== '.'),
        ...(uvWs.exclude ?? []).map(p => '!' + p.replace(/^\.\/+|\/+$/g, ''))
      ]
      for (const path of patterns.length ? micromatch(dirs, patterns, { dot: true }) : []) {
        if (!files.has(path + '/pyproject.toml')) continue
        const memberPy = parsePyprojectManifest(await show(path + '/pyproject.toml'), origin.url)
        if (memberPy.name) {
          queueEcosystem(path, memberPy, undefined, memberPy.entries)
          pyMembers += 1
        }
      }
    }
    if (mergedPy?.name) {
      queueEcosystem('', mergedPy, undefined, mergedPy.entries)
    } else if (!pyMembers && mergedPy) {
      deferredEcosystem ??= [{ ...mergedPy, name: origin.slug }, mergedPy.entries]
    }
  }

  if (files.has('go.work') || files.has('go.mod')) {
    let goCount = 0
    const collectGo = async path => {
      const modFile = path ? path + '/go.mod' : 'go.mod'
      if (!files.has(modFile)) return
      const parsed = parseGoMod(await show(modFile))
      if (!parsed) return
      const short = parsed.name.replace(/\/v\d+$/, '').split('/').pop()
      queueEcosystem(path, {
        ecosystem: 'go', name: parsed.name, version: null, goVersion: parsed.goVersion,
        repository: origin.url, entryTargets: ['doc.go', `${short}.go`, 'main.go', 'cmd/*/main.go']
      }, undefined, [parsed.name])
      goCount += 1
    }
    if (files.has('go.work')) {
      for (const dir of parseGoWork(await show('go.work'))) await collectGo(dir)
    }
    if (files.has('go.mod') && (!files.has('go.work') || !goCount)) await collectGo('')
  }

  if (files.has('composer.json')) {
    const composer = JSON.parse(await show('composer.json'))
    const namespaces = Object.keys(composer.autoload?.['psr-4'] ?? {}).map(ns => ns.replace(/\\+$/, ''))
    const bins = Array.isArray(composer.bin) ? composer.bin.map(b => basename(b)) : []
    if (composer.name) {
      queueEcosystem('', {
        ecosystem: 'php', name: composer.name,
        version: typeof composer.version === 'string' ? composer.version : null,
        description: composer.description, keywords: composer.keywords,
        autoload: composer.autoload, bin: composer.bin,
        repository: normalizeRepository(composer.homepage, origin.url)
      }, undefined, [...namespaces, ...bins])
    } else {
      deferredEcosystem ??= [{
        ecosystem: 'php', name: origin.slug,
        version: typeof composer.version === 'string' ? composer.version : null,
        description: composer.description, keywords: composer.keywords,
        autoload: composer.autoload, bin: composer.bin, repository: origin.url
      }, [...namespaces, ...bins]]
    }
  }

  if (files.has('pubspec.yaml')) {
    const pub = parseYaml(await show('pubspec.yaml')) ?? {}
    const execs = Object.keys(pub.executables ?? {})
    const pkg = {
      ecosystem: 'dart', name: pub.name || origin.slug,
      version: typeof pub.version === 'string' ? pub.version : null,
      description: pub.description, repository: normalizeRepository(pub.repository, origin.url),
      entryTargets: pub.name ? [`lib/${pub.name}.dart`] : []
    }
    if (pub.name) queueEcosystem('', pkg, undefined, execs)
    else deferredEcosystem ??= [pkg, execs]
  }

  let deferredJsRoot = null
  if (files.has('package.json')) {
    const readJson = async path => JSON.parse(await show(path))
    const manifest = await readJson('package.json')
    const rawWs = files.has('pnpm-workspace.yaml')
      ? parseYaml(await show('pnpm-workspace.yaml'))?.packages ?? ['**']
      : Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? []
    const patterns = Array.isArray(rawWs) ? rawWs : []
    const members = micromatch(dirs, patterns, { dot: true }).filter(path => !path.split('/').includes('node_modules'))
    // A recursive pattern discovers manifests. A declared module directory can
    // also own public imports when the root package supplies its manifest.
    const moduleDirs = new Set(micromatch(members, patterns.filter(glob => !glob.includes('**') && !glob.startsWith('!'))))
    const rootRepository = normalizeRepository(manifest.repository, origin.url)
    const rootManifest = { ...manifest, name: manifest.name || origin.slug, repository: rootRepository }
    const memberOwnedDirs = []
    const pendingMembers = []
    for (const path of members) {
      const exports = Object.entries(manifest.exports ?? {}).filter(([key, value]) => key.startsWith('./') &&
        entryPaths(value).some(target => target.startsWith(path + '/')))
      const parentImports = manifest.name ? exports.map(([key]) => manifest.name + key.slice(1)) : []
      if (files.has(path + '/package.json')) {
        const memberPkg = await readJson(path + '/package.json')
        if (memberPkg.name) {
          memberOwnedDirs.push(path)
          const { imports, consoleCommands } = jsImportsAndBins(memberPkg)
          pendingMembers.push([path, {
            ...memberPkg, repository: normalizeRepository(memberPkg.repository, rootRepository),
            ...(consoleCommands.length && { consoleCommands })
          }, undefined, [...parentImports, ...imports]])
        }
        continue
      }
      if (!moduleDirs.has(path) || !manifest.name) continue
      // Group the root's named exports for this directory under its shortest public import.
      const primary = exports.map(([key]) => key).filter(key => !key.includes('*')).sort((a, b) => a.length - b.length)[0]
      if (!primary) continue
      memberOwnedDirs.push(path)
      const localTargets = exports.flatMap(([, value]) => entryPaths(value))
        .filter(target => target.startsWith(path + '/')).map(target => target.slice(path.length + 1))
      pendingMembers.push([path, {
        name: manifest.name + primary.slice(1), version: manifest.version ?? null,
        repository: rootRepository, exports: Object.fromEntries(exports),
        type: manifest.type
      }, { name: manifest.name, localTargets }, parentImports])
    }
    const hasOtherEcosystem = ecosystemEntries.length > 0 || deferredEcosystem !== null
    const hasJsEntry = ['main', 'module', 'browser', 'exports', 'bin', 'types', 'typings', 'typesVersions']
      .some(key => manifest[key] !== undefined)
    const hasJsCode = [...files].some(f =>
      (!f.includes('/') && /\.[cm]?[jt]sx?$/i.test(f) && !/\.(?:config|conf|rc)\.[cm]?[jt]s$/i.test(f)) ||
      /^(?:src|lib)\/.*\.[cm]?[jt]sx?$/i.test(f)
    )
    const shouldRegisterRoot = hasOtherEcosystem
      ? Boolean(manifest.name && !manifest.private && (hasJsEntry || hasJsCode))
      : Boolean(manifest.version || !patterns.length || !pendingMembers.length)
    const { imports, consoleCommands } = jsImportsAndBins(rootManifest, memberOwnedDirs)
    const rootPkg = { ...rootManifest, ...(consoleCommands.length && { consoleCommands }) }
    if (shouldRegisterRoot) {
      register('', rootPkg, undefined, imports)
    } else if (!pendingMembers.length) {
      deferredJsRoot = [rootPkg, imports]
    }
    for (const args of pendingMembers) register(...args)
  }

  for (const [path, pkg, owner, imports] of ecosystemEntries) {
    register(path, pkg, owner, imports)
  }

  if (!result.size && deferredEcosystem) {
    register('', deferredEcosystem[0], undefined, deferredEcosystem[1])
  }
  if (!result.size && deferredJsRoot) {
    register('', deferredJsRoot[0], undefined, deferredJsRoot[1])
  }

  // Repositories without a package manifest (documentation hubs, OpenAPI/Protobuf
  // specs, Envoy/Terraform configs, or polyglot services) register by canonical slug.
  if (!result.size) {
    const ecosystem = files.has('pom.xml') || files.has('build.gradle') || files.has('build.gradle.kts') ? 'java'
      : files.has('setup.py') ? 'python'
      : files.has('Gemfile') || [...files].some(f => !f.includes('/') && f.endsWith('.gemspec')) ? 'ruby'
      : files.has('mix.exs') ? 'elixir'
      : files.has('Package.swift') ? 'swift'
      : files.has('CMakeLists.txt') || files.has('meson.build') ? 'cpp'
      : files.has('main.tf') ? 'terraform'
      : 'repository'
    register('', { ecosystem, name: origin.slug, version: null, repository: origin.url })
  }

  const dirCounts = new Map()
  for (const item of result.values()) {
    dirCounts.set(item.memberPath, (dirCounts.get(item.memberPath) ?? 0) + 1)
  }
  const paths = Array.from(result.values(), item => item.memberPath)
  for (const item of result.values()) {
    const itemPrefix = item.memberPath && item.memberPath + '/'
    item.excluded = paths.filter(path => path !== item.memberPath && path.startsWith(itemPrefix))
      .map(path => path.slice(itemPrefix.length))
    item.sharedDirectory = (dirCounts.get(item.memberPath) ?? 0) > 1
  }
  return result
}

const manifestBasenames = new Set([
  'package.json', 'pnpm-workspace.yaml', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'Cargo.toml', 'Cargo.lock', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock',
  'setup.cfg', 'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'composer.json', 'composer.lock',
  'pubspec.yaml', 'pubspec.lock'
])

const ecosystemCodePattern = {
  javascript: /\.[cm]?[jt]sx?$/i,
  python: /\.py$/i,
  rust: /\.rs$/i,
  go: /\.go$/i,
  php: /\.php$/i,
  dart: /\.dart$/i
}

// A skill depends on its own committed sources, API metadata, and release line.
async function inspectPackage({ git, commit, prefix, directory, manifest, excluded, sharedDirectory, owner, imports }) {
  const path = prefix.replace(/\/$/, '')
  const tree = path ? commit + ':' + path : commit
  if (!manifest.name) throw new Error('Expected a named package or repository in ' + directory)
  const ecosystem = manifest.ecosystem ?? 'javascript'
  const releaseLine = parseReleaseLine(manifest.version, ecosystem, manifest.name)
  const apiKeys = ['ecosystem', 'name', 'description', 'keywords', 'type', 'main', 'module', 'browser',
    'exports', 'imports', 'types', 'typings', 'typesVersions', 'bin', 'bins', 'lib', 'engines', 'peerDependencies',
    'requiresPython', 'scripts', 'edition', 'rustVersion', 'goVersion', 'autoload']
  const api = Object.fromEntries(apiKeys.filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]]))
  const consoleCommands = manifest.consoleCommands ?? []
  const explicitTargets = owner?.localTargets ?? [
    ...entryPaths([api.main, api.module, api.browser, api.exports, api.imports, api.types, api.typings, api.typesVersions, api.bin]),
    ...(api.lib?.path ? [api.lib.path] : []),
    ...(api.bins ?? []).map(b => b.path).filter(Boolean)
  ]
  // Node replaces each star in an export target with the same subpath, including slashes.
  const exportPatterns = ecosystem === 'javascript' ? explicitTargets.filter(target => target.includes('*')).map(target => {
    const [prefix, ...parts] = target.split('*').map(part => RegExp.escape(part))
    return new RegExp('^' + prefix + '(.+)' + parts.join('\\1') + '$', 'u')
  }) : []
  const targets = [
    ...(manifest.entryTargets ?? []),
    'openapi.yaml', 'openapi.yml', 'openapi.json', 'swagger.yaml', 'swagger.yml', 'swagger.json',
    'asyncapi.yaml', 'asyncapi.yml', 'asyncapi.json', 'schema.graphql', 'schema.graphqls',
    'action.yml', 'action.yaml',
    ...((ecosystem === 'repository' || ecosystem === 'terraform')
      ? ['Justfile', 'justfile', 'Makefile', 'main.tf', 'variables.tf', 'outputs.tf'] : [])
  ]
  const codePattern = (sharedDirectory && ecosystemCodePattern[ecosystem]) ||
    /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|scala|swift|cs|php|ex|exs|dart|c|h|cc|cpp|hpp|tf|hcl)$/i
  const listing = await git.raw(['ls-tree', '--full-tree', '-rlz', tree])
  const entries = listing.split('\0')
  const nestedPackages = entries.flatMap(entry => {
    const match = /\t(.+)\/(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod)$/.exec(entry)
    return match ? [match[1] + '/'] : []
  })
  const evidence = []
  for (const entry of entries) {
    const row = /^(100644|100755) blob (\w+)\s+(\d+)\t([^\r\n]+)$/.exec(entry)
    if (!row) continue
    const [, , blob, size, filePath] = row
    if (/(^|\/)(?:\.[^/]+|node_modules)(\/|$)/.test(filePath)) continue
    if (manifestBasenames.has(filePath) || excluded.some(dir => filePath.startsWith(dir + '/'))) continue
    // Exclude community, governance, and release boilerplate so changelogs and licenses
    // neither crowd out the 12-file budget nor churn skills during patch releases.
    if (/^(?:changelog|changes|history|news|contributing|code_of_conduct|conduct|governance|security|ai_policy|release[-_]checklist|license|copying|notice|authors|maintainers|patents|agents|claude)(?:\.[a-z0-9]+)?$/i.test(basename(filePath))) continue
    const readme = /^readme(?:\.(?:md|mdx|markdown|rst|adoc|txt))?$/i.test(filePath)
    const isTest = /(^|[/.])(?:__tests__|tests?|specs?|fixtures?|testdata|benches|benchmarks?|benchsuite|fuzz|mocks?|__mocks__)(?:[/.]|$)/i.test(filePath) ||
      /_test\.(?:go|py|rs|rb|exs)$/i.test(filePath) || /^test_[^/]+\.py$/i.test(basename(filePath)) ||
      /\.(?:test|spec|stories)\.[^/]+$/i.test(filePath) || /^(?:conftest|setup)\.py$/i.test(basename(filePath))
    // Explicitly declared manifest targets (such as ./dist/api.js) take precedence
    // over generated-directory exclusions so public API changes invalidate freshness.
    const explicitEntry = explicitTargets.includes(filePath) || exportPatterns.some(pattern => pattern.test(filePath))
    if (!explicitEntry && /(?:^|\/)(?:vendor|target|dist|build|out|coverage|__pycache__|venv|site-packages|Pods|DerivedData)(\/|$)/.test(filePath)) continue
    const entrypoint = explicitEntry || (!isTest && (targets.some(pattern => matchesGlob(filePath, pattern)) || /\.proto$/i.test(filePath)))
    const docGuide = !readme && !isTest && (
      (/^(?:docs?|documentation|guides?|recipes?|how-?tos?|tutorials?|architecture|adr|rfcs?)\//i.test(filePath) &&
        /\.(?:md|mdx|markdown|rst|adoc|txt)$/i.test(filePath)) ||
      /\.(?:md|mdx|markdown|rst|adoc)$/i.test(filePath)
    )
    const exampleFile = !readme && !isTest && /^_?(?:examples?|samples?|usage)\//i.test(filePath) &&
      /\.(?:md|mdx|markdown|rst|adoc|txt|[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|php|ex|exs|dart|sh|ya?ml|toml|tf)$/i.test(filePath)
    const docs = docGuide || exampleFile
    const code = !readme && !entrypoint && !docs && !isTest && !nestedPackages.some(nested => filePath.startsWith(nested)) && (
      codePattern.test(filePath) ||
      (ecosystem === 'repository' && /^(?:config|manifests|charts|policies|routes)\/.*\.ya?ml$/i.test(filePath))
    )
    if (readme || entrypoint || docs || code) {
      evidence.push({ path: filePath, blob, size: Number(size), order: readme ? 0 : entrypoint ? 1 : docs ? 2 : 3 })
    }
  }
  evidence.sort((a, b) => a.order - b.order || (a.path < b.path ? -1 : 1))
  const fingerprint = createHash('sha256').update(JSON.stringify([
    authorFormat, api, ...(imports.length ? [imports] : []),
    evidence.map(({ path: p, blob }) => [p, blob])
  ])).digest('hex')
  const repository = normalizeRepository(manifest.repository, directory)
  return {
    git, api, ecosystem, imports, consoleCommands, evidence,
    source: {
      package: manifest.name, version: manifest.version ?? null, ecosystem, commit, repository,
      directory: path || '.', ...(owner && { owner: owner.name }), releaseLine, fingerprint
    }
  }
}

function sanitizeMdx(path, content) {
  if (!/\.mdx$/i.test(path)) return content
  return content
    .replace(/^\s*import\s+[^\r\n]*from\s+['"]@storybook\/[^'"]+['"];?[ \t]*\r?\n?/gm, '')
    .replace(/^\s*<(?:Meta|ArgsTable|ArgTypes|Canvas|Story)\b[^>]*\/?>[ \t]*\r?\n?/gm, '')
}

function isProseFile(path) {
  return /\.(?:md|mdx|markdown|rst|adoc|txt)$/i.test(path)
}

function fenceFor(text) {
  let max = 2
  for (const match of text.matchAll(/`{3,}/g)) max = Math.max(max, match[0].length)
  return '`'.repeat(max + 1)
}

function formatCodeBlock(path, text) {
  const fence = fenceFor(text)
  const lang = languageByExt[extname(path).toLowerCase()] ?? ''
  return `${fence}${lang}\n${text.trimEnd()}\n${fence}`
}

// Readability rule: map repository paths to deterministic, human- and agent-readable
// filenames under references/ instead of opaque numeric source-N indices.
function referencePathFor(filePath, used) {
  const prose = isProseFile(filePath)
  const slugify = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '')
  const withoutExt = prose ? filePath.replace(/\.[^./]+$/, '') : filePath
  const stripped = withoutExt.replace(/^(?:docs?|documentation|guides?|src|lib|pkg|internal)\//i, '')
  const shortBase = /^(?:index|readme)$/i.test(stripped) && withoutExt !== stripped ? withoutExt : stripped
  const candidates = [slugify(shortBase), slugify(withoutExt)].filter(Boolean)
  for (const candidate of candidates) {
    if (!used.has(candidate)) {
      used.add(candidate)
      return `references/${candidate}.md`
    }
  }
  const fallback = candidates[0] || 'source'
  let n = 2
  while (used.has(`${fallback}-${n}`)) n++
  const unique = `${fallback}-${n}`
  used.add(unique)
  return `references/${unique}.md`
}

function stripFrontmatter(text) {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
}

function cleanLeadParagraph(text) {
  const body = stripFrontmatter(text).replace(/^```[\s\S]*?^```[^\n]*/gm, '')
  for (const rawBlock of body.split(/\r?\n\s*\r?\n/)) {
    const lines = rawBlock.split(/\r?\n/).map(line => line.trim()).filter(line =>
      line &&
      !/^#{1,6}\s/.test(line) &&
      !/^[=\-~^`]{3,}$/.test(line) &&
      !/^\[?!\[[^\]]*\]\([^)]*\)/.test(line) &&
      !/^<\/?(?:p|div|img|picture|source|br|hr|table|tr|td|th|h[1-6]|center|a|span)\b/i.test(line) &&
      !/^\.\.\s+[\w-]+::/.test(line) &&
      !/^:[a-zA-Z0-9_-]+:/.test(line) &&
      !/^[|+]-[-|+]+$/.test(line)
    )
    if (!lines.length) continue
    const paragraph = lines.join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (/^[\p{L}]/u.test(paragraph) && paragraph.length >= 16) return paragraph
  }
  return null
}

function truncateClean(text, limit) {
  if (text.length <= limit) return text
  const slice = text.slice(0, limit)
  const sentence = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '))
  if (sentence >= limit * 0.5) return slice.slice(0, sentence + 1)
  const space = slice.lastIndexOf(' ')
  return (space > 0 ? slice.slice(0, space) : slice).replace(/[,;:\s]+$/, '') + '…'
}

function parseDocOutline(path, content) {
  if (!isProseFile(path)) return { title: null, topics: [], sections: [] }
  let fmTitle = null
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (fmMatch) {
    try {
      const fm = parseYaml(fmMatch[1])
      if (typeof fm?.title === 'string' && fm.title.trim()) fmTitle = fm.title.trim()
    } catch { /* non-YAML thematic break */ }
  }
  const body = stripFrontmatter(content)
  const blocks = []
  if (/\.(?:md|mdx|markdown)$/i.test(path)) {
    for (const node of fromMarkdown(body).children) {
      const start = node.position.start.offset
      const end = node.position.end.offset
      if (node.type === 'heading' && node.depth <= 4) {
        blocks.push({ level: node.depth, text: nodeText(node), start, end })
      } else if (node.type === 'code') {
        blocks.push({ start, end, code: true })
      }
    }
  } else {
    // Underlined titles identify evidence sections in plain-text and RST guides.
    for (const match of body.matchAll(/^([^\r\n]+)\r?\n([=\-~^])\2{2,}[ \t]*\r?$/gm)) {
      blocks.push({ level: match[2] === '=' ? 1 : 2, text: match[1], start: match.index, end: match.index + match[0].length })
    }
  }
  let title = fmTitle
  const topics = []
  const sections = []
  let section = { heading: 'Overview', snippets: [] }
  let start = 0
  for (const block of blocks) {
    if (block.code) {
      section.snippets.push({ quote: body.slice(block.start, block.end), index: block.start - start })
      continue
    }
    if (block.start > start) sections.push({ ...section, body: body.slice(start, block.start) })
    const heading = block.text.replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/gu, '').trim() || 'Overview'
    if (block.level === 1 && !title) title = heading
    else if (block.level <= 3) topics.push(heading)
    section = { heading, snippets: [] }
    start = block.end
  }
  if (body.length > start) sections.push({ ...section, body: body.slice(start) })
  return { title, topics: [...new Set(topics)].slice(0, 5), sections }
}

function extractRstCodeBlocks(sectionBody) {
  const blocks = []
  const directive = /^\.\.\s+(?:code-block|sourcecode)::\s*([\w+-]*)[ \t]*\r?\n(?:\s+:[a-z-]+:[^\r\n]*\r?\n)*\r?\n((?:[ \t]{2,}[^\r\n]*\r?\n?|\r?\n)+)/gm
  for (const match of sectionBody.matchAll(directive)) {
    const quote = match[0].trim()
    if (quote && quote.length <= 1000) blocks.push({ quote, lang: match[1] || '' })
  }
  return blocks
}

function extractPublicSymbols(path, content, ecosystem) {
  if (isProseFile(path)) return []
  const found = []
  const push = name => {
    if (name && /^[A-Za-z_][\w$]*$/.test(name) && !found.includes(name)) found.push(name)
  }
  if (ecosystem === 'javascript') {
    for (const m of content.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm)) push(m[1])
    for (const m of content.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
      for (const part of m[1].split(',')) {
        const alias = part.trim().split(/\s+as\s+/).pop()?.replace(/^type\s+/, '').trim()
        if (alias && alias !== 'default') push(alias)
      }
    }
  } else if (ecosystem === 'python') {
    const dunderAll = /__all__\s*=\s*\[([\s\S]*?)\]/.exec(content)
    if (dunderAll) {
      for (const m of dunderAll[1].matchAll(/['"]([A-Za-z]\w*)['"]/g)) push(m[1])
    } else {
      for (const m of content.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm)) push(m[1])
    }
  } else if (ecosystem === 'go') {
    for (const m of content.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z]\w*)\s*\(/gm)) push(m[1])
    for (const m of content.matchAll(/^type\s+([A-Z]\w*)\s+(?:struct|interface)\b/gm)) push(m[1])
  } else if (ecosystem === 'rust') {
    for (const m of content.matchAll(/^pub\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_]\w*)/gm)) push(m[1])
    for (const m of content.matchAll(/^pub\s+use\s+([\s\S]*?);/gm)) {
      const group = /\{([\s\S]*?)\}/.exec(m[1])
      if (group) {
        for (const item of group[1].split(',')) {
          const alias = item.trim().split(/\s+as\s+/).pop()?.trim()
          if (alias && /^[A-Z]\w*$/.test(alias)) push(alias)
        }
      } else {
        const single = /::([A-Z]\w*)\s*$/.exec(m[1].trim())
        if (single) push(single[1])
      }
    }
  }
  return found.slice(0, 10)
}

function summarizeReference(row, content, ecosystem) {
  const { path, order } = row
  if (isProseFile(path)) {
    const { title, topics } = parseDocOutline(path, content)
    const label = title || (order === 0 ? 'Overview' : basename(path, extname(path)))
    const detail = topics.length ? ` — ${topics.slice(0, 4).join(', ')}` : (order === 0 ? ' — project overview and usage' : '')
    return { label, detail }
  }
  const symbols = extractPublicSymbols(path, content, ecosystem)
  const role = order === 1 ? 'Entry point' : /^(?:examples?|samples?|usage)\//i.test(path) ? 'Usage example' : 'Source module'
  const detail = symbols.length ? ` — defines ${symbols.slice(0, 5).map(s => '`' + s + '`').join(', ')}` : ''
  return { label: role, detail }
}

const boilerplateSectionPattern = /\b(?:license|contributing|sponsors?|backers?|acknowledg(?:e)?ments?|credits|changelog|authors|badges?|star\s+history|security\s+contact|code\s+of\s+conduct)\b/i
const prioritySectionPattern = /\b(?:quick\s*start|getting\s*started|usage|examples?|basic|install(?:ation)?|setup|configuration|cli|commands?|api|endpoints?|workflow|authentication|routing|client)\b/i

function buildDeterministicSections(selected, references, primary) {
  const primaryContent = references[primary.path]
  if (!isProseFile(primary.path)) {
    const quote = primaryContent.trim().slice(0, 900)
    return [{ heading: primary.order === 1 ? 'Entry Point' : 'Source Excerpt', steps: [{ instruction: `Inspect the implementation in \`${primary.path}\`:`, path: primary.path, quote }] }]
  }

  const { sections } = parseDocOutline(primary.path, primaryContent)
  const candidates = sections.filter(s => !boilerplateSectionPattern.test(s.heading))
  const ranked = [
    ...candidates.filter(s => prioritySectionPattern.test(s.heading)),
    ...candidates.filter(s => !prioritySectionPattern.test(s.heading))
  ]

  const built = []
  let totalSteps = 0
  for (const sec of ranked) {
    if (totalSteps >= 5) break
    const mdBlocks = sec.snippets.filter(item => item.quote.length <= 1200)
    const rstBlocks = !mdBlocks.length && /\.rst$/i.test(primary.path)
      ? extractRstCodeBlocks(sec.body).map(b => ({ quote: b.quote, index: sec.body.indexOf(b.quote), rst: true }))
      : []
    const snippets = [...mdBlocks, ...rstBlocks].slice(0, 2)
    if (!snippets.length) continue
    const steps = []
    let lastEnd = 0
    for (const snippet of snippets) {
      if (totalSteps >= 5) break
      const between = sec.body.slice(Math.max(0, lastEnd), Math.max(lastEnd, snippet.index))
      lastEnd = snippet.index >= 0 ? snippet.index + snippet.quote.length : lastEnd
      const lead = cleanLeadParagraph(between.split(/\r?\n\s*\r?\n/).slice(-2).join('\n\n'))
      steps.push({
        instruction: lead ? truncateClean(lead, 280) : `From the ${sec.heading} section in \`${primary.path}\`:`,
        path: primary.path,
        quote: snippet.quote,
        wrapCode: Boolean(snippet.rst)
      })
      totalSteps++
    }
    if (steps.length) built.push({ heading: sec.heading || 'Usage', steps })
  }

  // If the README had only prose without code blocks, check if an example or entry
  // point provides a concrete snippet alongside the primary overview quote.
  if (!built.length) {
    const proseQuote = (cleanLeadParagraph(primaryContent) && stripFrontmatter(primaryContent).split(/\r?\n\s*\r?\n/)
      .map(block => block.trim())
      .find(block => block && !/^#{1,6}\s/.test(block) && !/^\[?!\[/.test(block) && primaryContent.includes(block)))
      || primaryContent.trim().slice(0, 600)
    built.push({
      heading: 'Overview',
      steps: [{ instruction: `Documented summary in \`${primary.path}\`:`, path: primary.path, quote: proseQuote.slice(0, 900) }]
    })
    const codeSample = selected.find(row => row.path !== primary.path && !isProseFile(row.path) && references[row.path].trim().length <= 1200)
    if (codeSample) {
      built.push({
        heading: codeSample.order === 1 ? 'Entry Point' : 'Example Source',
        steps: [{
          instruction: `Public module \`${codeSample.path}\`:`,
          path: codeSample.path,
          quote: references[codeSample.path].trim().slice(0, 900)
        }]
      })
    }
  }
  return built
}

// Retain bounded, semantically named references and cite their exact text in the skill.
// A host can supply the same model callback as the UI and testing examples.
async function writePackageSkill(snapshot, previous, reason, generateJson) {
  const { api, ecosystem, consoleCommands = [], git, source, evidence } = snapshot
  const candidates = evidence.filter(row => row.size > 0 && row.size <= 65536).slice(0, 12)
  const rawReferences = Object.fromEntries(await Promise.all(candidates.map(async ({ path, blob }) =>
    [path, sanitizeMdx(path, await git.catFile(['blob', blob]))])))
  const references = {}
  const selected = candidates.filter(({ path }) => {
    const content = rawReferences[path]
    if (content.trim() && !/[\0\uFFFD]/u.test(content)) {
      references[path] = content
      return true
    }
    return false
  })
  if (!selected.length) throw new Error('No readable documentation or public source for ' + api.name)

  const usedSlugs = new Set()
  const links = new Map(selected.map(({ path }) => [path, referencePathFor(path, usedSlugs)]))
  const files = {}
  for (const [path, file] of links) {
    const content = references[path]
    files[file] = '# ' + path + '\n\n' + (isProseFile(path) ? content.trimEnd() + '\n' : formatCodeBlock(path, content) + '\n')
  }

  const readme = selected.find(row => row.order === 0)
  const primary = readme ?? selected[0]
  const leadSummary = cleanLeadParagraph(references[primary.path])
  let description = (api.description || leadSummary || `Use ${api.name} (${ecosystem}).`).replace(/\s+/g, ' ').trim().slice(0, 1024)

  const entrySymbols = [...new Set(selected.filter(row => row.order === 1)
    .flatMap(row => extractPublicSymbols(row.path, references[row.path], ecosystem)))].slice(0, 12)
  const referenceOutline = selected.map(row => {
    const file = links.get(row.path)
    const { label, detail } = summarizeReference(row, references[row.path], ecosystem)
    return { path: row.path, file, label, detail }
  })

  let sections
  if (generateJson) {
    const evidenceBlocks = new Map()
    const perFile = Math.min(4000, Math.floor(16000 / selected.length))
    for (const [path, content] of Object.entries(references)) {
      let currentHeading = isProseFile(path) ? 'Overview' : 'Source'
      const blocks = content.slice(0, perFile).match(/^`{3,}[^\n]*\n[\s\S]*?^`{3,}[^\n]*|(?:^(?!`{3,})[^\n]+(?:\n|$))+/gm) ?? []
      for (const block of blocks) {
        const headingMatch = /^#{1,4}\s+(.+?)\s*$/m.exec(block)
        if (headingMatch) currentHeading = headingMatch[1].trim()
        const trimmed = block.trim().slice(0, 900)
        if (!trimmed) continue
        evidenceBlocks.set('s' + (evidenceBlocks.size + 1), { path, heading: currentHeading, quote: trimmed })
      }
    }
    const citationEnum = z.enum([...evidenceBlocks.keys()])
    const strictStep = z.strictObject({ instruction: z.string(), citation: citationEnum })
    const strictSection = z.strictObject({
      heading: z.string(),
      summary: z.string().nullable(),
      steps: z.array(strictStep)
    })
    const { $schema, ...schema } = z.toJSONSchema(z.strictObject({
      description: z.string(),
      sections: z.array(strictSection)
    }))
    const rawResult = await generateJson({
      system: await readFile(new URL('./skills/document-package/SKILL.md', import.meta.url), 'utf8'),
      prompt: JSON.stringify({
        package: api, ecosystem, entries: snapshot.imports, publicSymbols: entrySymbols,
        references: referenceOutline.map(({ path, label, detail }) => ({ path, summary: label + detail })),
        reason, previousSkill: previous?.files['SKILL.md'] && stripFrontmatter(previous.files['SKILL.md']).slice(0, 3000),
        evidence: Object.fromEntries(evidenceBlocks)
      }),
      schema
    })
    const parsed = rawResult && Array.isArray(rawResult.sections)
      ? authoredSections.parse(rawResult)
      : (() => {
          const legacy = legacyLesson.parse(rawResult)
          return { description: legacy.description, sections: [{ heading: 'Usage', steps: legacy.steps }] }
        })()
    description = parsed.description
    sections = parsed.sections.map(sec => ({
      heading: sec.heading,
      summary: sec.summary,
      steps: sec.steps.map(({ instruction, citation }) => {
        if (!evidenceBlocks.has(citation)) throw new Error('Skill step lacks source evidence: ' + citation)
        return { instruction, ...evidenceBlocks.get(citation) }
      })
    }))
  } else {
    sections = buildDeterministicSections(selected, references, primary)
  }

  const renderedSections = sections.map(sec => {
    const renderedSteps = sec.steps.map(({ instruction, path, quote, wrapCode }) => {
      if (!quote.trim() || !Object.hasOwn(references, path) || !references[path].includes(quote)) {
        throw new Error('Skill step lacks source evidence in ' + path)
      }
      const formattedQuote = (!isProseFile(path) || wrapCode) && !/^`{3,}/m.test(quote)
        ? formatCodeBlock(path, quote)
        : quote
      return `${instruction}\n\n${formattedQuote}\n\nSource: [${path}](${links.get(path)})`
    })
    return [`## ${sec.heading}`, ...(sec.summary ? ['', sec.summary] : []), '', renderedSteps.join('\n\n')].join('\n')
  })

  const surfaceLines = []
  if (snapshot.imports.length) {
    surfaceLines.push(...snapshot.imports.slice(0, 16).map(entry => '- `' + entry + '`'))
  }
  for (const cmd of consoleCommands) {
    if (!snapshot.imports.includes(cmd)) surfaceLines.push('- CLI command: `' + cmd + '`')
  }
  if (entrySymbols.length) {
    surfaceLines.push('- Exported symbols: ' + entrySymbols.map(sym => '`' + sym + '`').join(', '))
  }

  const name = api.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64).replace(/-$/, '')
  if (!name) throw new Error('Package name cannot identify a skill')

  const frontmatterMeta = [
    'metadata:',
    '  id: ' + JSON.stringify(api.name),
    '  ecosystem: ' + JSON.stringify(ecosystem),
    ...(source.version ? ['  version: ' + JSON.stringify(source.version)] : []),
    '  repository: ' + JSON.stringify(source.repository)
  ]

  files['SKILL.md'] = [
    '---',
    'name: ' + JSON.stringify(name),
    'description: ' + JSON.stringify(description),
    ...frontmatterMeta,
    '---',
    '',
    '# ' + api.name,
    '',
    description,
    '',
    renderedSections.join('\n\n'),
    '',
    ...(surfaceLines.length ? ['## Public Surface', '', ...surfaceLines, ''] : []),
    '## Reference Guides',
    '',
    ...referenceOutline.map(({ path, file, label, detail }) => `- **${label}** ([${path}](${file}))${detail}`),
    ''
  ].join('\n')

  const allEntries = [...new Set([...snapshot.imports, ...entrySymbols.slice(0, 6)])]
  const now = new Date().toISOString()
  return {
    description,
    files,
    ...(allEntries.length && { entries: allEntries }),
    searchableFiles: Object.keys(files),
    source: {
      ...source,
      createdAt: previous?.source.createdAt ?? now,
      generatedAt: now,
      paths: selected.map(row => row.path),
      references: Object.fromEntries(links),
      omittedFiles: evidence.length - selected.length
    }
  }
}

// Use the canonical package/module/repository name as the stable claim key. Recheck
// the selected checkout even when another checkout was added later.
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
      const recorded = artifact.source
      // Older skills stored the manifest URL verbatim or the absolute package directory.
      const sameLegacyCheckout = recorded && !recorded.ecosystem && recorded.repository === member.directory
      if ((normalizeRepository(recorded?.repository) !== source.repository && !sameLegacyCheckout) || source.package !== artifact.id) {
        return { state: 'unknown', reason: 'The package source does not match the recorded repository' }
      }
      if (recorded.repository !== source.repository) return { state: 'stale', reason: 'Update package source provenance' }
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
          artifact.source.ecosystem !== source.ecosystem ||
          artifact.source.releaseLine !== source.releaseLine || artifact.source.repository !== source.repository ||
          artifact.source.directory !== source.directory) {
        throw new Error('Package evidence changed during generation')
      }
      const skill = artifact.files['SKILL.md']
      const header = skill?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
      const metadata = header && parseYaml(header[1])
      const refMap = artifact.source.references
      if (!metadata?.name || metadata.description !== artifact.description ||
          !artifact.source.paths?.length || !refMap || typeof refMap !== 'object') {
        throw new Error('Expected a package skill with linked source references')
      }
      const seenFiles = new Set()
      for (const path of artifact.source.paths) {
        const file = refMap[path]
        if (typeof file !== 'string' || !/^references\/[a-z0-9][a-z0-9-]*\.md$/.test(file) ||
            seenFiles.has(file) || !skill.includes('](' + file + ')') ||
            !artifact.files[file]?.startsWith('# ' + path + '\n\n')) {
          throw new Error('Expected a package skill with linked source references')
        }
        seenFiles.add(file)
      }
    }
  })
  return { library, packages: [...packages.keys()], catalog }
}
