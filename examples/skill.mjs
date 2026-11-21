import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parse } from 'yaml'
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const reference = 'references/testing.md'

async function readTestSources(repoDir) {
  const entries = await readdir(join(repoDir, 'test'), { withFileTypes: true })
  const tests = entries.filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => 'test/' + entry.name).sort()
  if (!tests.length) throw new Error('Expected test/*.test.js in the example repository')
  const paths = ['package.json', ...tests]
  const files = Object.fromEntries(await Promise.all(paths.map(async path =>
    [path, await readFile(join(repoDir, path), 'utf8')])))
  const scripts = JSON.parse(files['package.json']).scripts ?? {}
  const alternatives = Object.keys(scripts).filter(key => /^test:[\w:-]+$/.test(key))
  const testScript = scripts.test ? 'test' : alternatives.length === 1 && alternatives[0]
  if (!testScript) throw new Error('Expected a test script or one named test:<suite>')
  const fingerprint = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  return { files, testScript, source: { paths, fingerprint } }
}

// A deterministic repository-to-skill callback. Hosts can inject a model-backed author.
export function createRepositorySkill({ files, testScript }) {
  const manifest = JSON.parse(files['package.json'])
  const description = `Run the automated test suite for ${manifest.name} and locate its repository test files.`
  const suites = Object.keys(files).filter(path => path.startsWith('test/')).map(path => {
    const first = files[path].match(/^test\(['"](.+?)['"],/m)?.[1]
    return `- \`${path}\`${first ? ' covers ' + first : ''}.`
  })
  return {
    description,
    files: {
      'SKILL.md': [
        '---', 'name: run-repository-tests', 'description: ' + JSON.stringify(description), '---',
        '', '# Run repository tests', '',
        'From the repository root, follow the command in [Testing](' + reference + ').',
        'Use its test file list to locate failures reported by the runner.', ''
      ].join('\n'),
      [reference]: [
        '# Testing ' + manifest.name, '',
        'With the project dependencies installed, run the following command from the repository root.',
        '', '```sh', 'npm run ' + testScript, '```', '', '## Test files', '', ...suites, ''
      ].join('\n')
    }
  }
}

// Follow the link and extract the npm script as an argument, without evaluating Markdown as shell.
export function readSkillInstructions(files) {
  const skill = files['SKILL.md'] ?? ''
  const header = skill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const metadata = header && parse(header[1])
  if (metadata?.name !== 'run-repository-tests' || typeof metadata.description !== 'string' ||
      !metadata.description.trim() || metadata.description.length > 1024) throw new Error('Invalid testing skill frontmatter')
  const body = skill.slice(header[0].length)
  const path = [...body.matchAll(/\[[^\]\n]+\]\(([^)\n]+)\)/g)].map(match => match[1])
    .find(path => path === reference)
  const instructions = path && files[path]
  const command = instructions?.match(/^```(?:sh|shell|bash)?[ \t]*\r?\n\s*npm run ([\w:-]+)\s*\r?\n```[ \t]*$/m)
  if (!command) throw new Error('Expected a linked testing reference with an npm run command')
  const mentions = [skill, instructions].join('\n').matchAll(/\bnpm[ \t]+(?:run[ \t]+([\w:-]+)|(test)\b)/g)
  for (const mention of mentions) {
    if ((mention[1] ?? mention[2]) !== command[1]) throw new Error('Conflicting npm commands in skill bundle')
  }
  const label = 'npm run ' + command[1]
  const start = command.index + command[0].indexOf(label)
  return { testScript: command[1], reference: path, passage: { file: path, label, span: [start, start + label.length] } }
}

async function writeSkillDirectory(files, outputParent) {
  const directory = join(await mkdtemp(join(outputParent, 'dryrag-skill-')), 'run-repository-tests')
  await mkdir(join(directory, 'references'), { recursive: true })
  for (const name of ['SKILL.md', reference]) await writeFile(join(directory, name), files[name])
  return directory
}

function judgeTestingSkill({ request, candidates }) {
  const relevant = /\b(?:test|tests|testing|suite)\b/i
  if (!relevant.test(request.intent)) return { action: 'needs-context' }
  const matches = candidates.filter(item => relevant.test(item.description))
  if (matches.length === 1) return { action: 'select', id: matches[0].id }
  return { action: matches.length ? 'needs-context' : 'missing' }
}

export async function openSkillAgent({ repoDir, storeDir, createSkill = createRepositorySkill, judge = judgeTestingSkill }) {
  const store = await openDiskStore(storeDir)
  const rag = createDryrag({
    ...store, judge,
    async generate(context) {
      const { files, testScript, source } = await readTestSources(repoDir)
      const bundle = await createSkill({ ...context, files, testScript })
      const { passage } = readSkillInstructions(bundle.files)
      return { ...bundle, source, passages: [passage] }
    },
    async assess({ artifact }) {
      const { source } = await readTestSources(repoDir)
      return artifact.source?.fingerprint === source.fingerprint
        ? { state: 'fresh' } : { state: 'stale', reason: 'The test instructions or suites changed' }
    },
    async validate({ artifact }) {
      const { testScript, source } = await readTestSources(repoDir)
      const instructions = readSkillInstructions(artifact.files)
      if (artifact.source?.fingerprint !== source.fingerprint || instructions.testScript !== testScript) {
        throw new Error('The skill must describe the current repository test command')
      }
      for (const path of source.paths.slice(1)) {
        if (!artifact.files[instructions.reference].includes(basename(path))) {
          throw new Error('The testing reference is missing ' + path)
        }
      }
    }
  })
  return { ...rag, close: store.close }
}

// A small checkout assembled from this project's actual source. Only this controlled
// directory runs commands, using installed dependencies and the provider tests' offline clients.
export async function runSkillBenchmark({ directory, createSkill = createRepositorySkill, judge, projectDir = join(import.meta.dirname, '..'),
  resolveArtifact = (agent, request) => agent.resolve(request) }) {
  await mkdir(directory, { recursive: true })
  const runDir = await mkdtemp(join(directory, 'skill-run-'))
  const repoDir = join(runDir, 'repo')
  const storeDir = join(runDir, 'store')
  await mkdir(join(repoDir, 'test'), { recursive: true })
  const manifest = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'))
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({
    name: manifest.name + '-provider-contracts', type: 'module', scripts: { test: manifest.scripts.test }
  }))
  await cp(join(projectDir, 'test/decisions.test.js'), join(repoDir, 'test/decisions.test.js'))
  // Give the disposable checkout the same public packages that the host installed.
  const packages = {
    dryrag: join(import.meta.dirname, '..'),
    openai: dirname(findPackageJSON('openai', import.meta.url)),
    '@typesafe-ai/sdk': dirname(findPackageJSON('@typesafe-ai/sdk', import.meta.url))
  }
  for (const [name, location] of Object.entries(packages)) {
    const target = join(repoDir, 'node_modules', name)
    await mkdir(dirname(target), { recursive: true })
    await symlink(location, target, 'junction')
  }

  const scope = 'dryrag/provider-contracts'
  const visits = []
  let generations = 0
  async function visit(intent, createId) {
    const agent = await openSkillAgent({
      repoDir, storeDir, judge,
      createSkill(input) {
        generations++
        return createSkill(input)
      }
    })
    try {
      const result = await resolveArtifact(agent, { scope, kind: 'skill', intent, ...(createId && { createId }) })
      assert.equal(result.status, 'ready')
      visits.push({ intent, action: result.action, id: result.artifact.id, revision: result.artifact.revision })
      return result.artifact
    } finally {
      await agent.close()
    }
  }

  async function follow(artifact) {
    const skillDir = await writeSkillDirectory(artifact.files, runDir)
    const files = {}
    for (const path of ['SKILL.md', reference]) files[path] = await readFile(join(skillDir, path), 'utf8')
    const { testScript } = readSkillInstructions(files)
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const { stdout } = await promisify(execFile)('npm', ['run', testScript], { cwd: repoDir, env, timeout: 30000 })
    assert.match(stdout, /Jev sends a bounded choice/)
    return { skillDir, command: 'npm run ' + testScript, output: stdout }
  }

  const first = await visit('Write a skill for running the automated repository tests', 'project-checks')
  const question = 'How do I run the test suite before submitting a patch?'
  const second = await visit(question)
  assert.deepEqual(second, first)
  const original = await follow(second)
  await writeFile(join(repoDir, 'README.md'), '# A new project title\n')
  assert.deepEqual(await visit(question), first)
  const manifestPath = join(repoDir, 'package.json')
  const revisedManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  revisedManifest.scripts = { 'test:contracts': revisedManifest.scripts.test }
  await writeFile(manifestPath, JSON.stringify(revisedManifest))
  const revised = await visit(question)
  const nextAgent = await visit('Which command runs the repository tests locally?')
  assert.deepEqual(nextAgent, revised)
  const current = await follow(nextAgent)

  const reader = await openSkillAgent({ repoDir, storeDir, judge })
  let pinned, commandEvidence
  try {
    pinned = await reader.read({ scope, id: first.id, revision: first.revision })
    assert.deepEqual(pinned, first)
    const result = await reader.search({ scope, kind: 'skill', intent: 'test:contracts' })
    const hit = result.candidates.find(item => item.id === revised.id && item.revision === revised.revision)
    assert.ok(hit, 'The revised command must lead to the current skill')
    const pointer = hit.passages.find(passage => passage.label === 'npm run test:contracts')
    assert.ok(pointer)
    commandEvidence = { ...pointer, revision: hit.revision, text: await reader.read(hit, pointer) }
    assert.equal(commandEvidence.text, current.command)
  } finally {
    await reader.close()
  }
  assert.deepEqual(visits.map(item => item.action), ['created', 'reused', 'reused', 'revised', 'reused'])
  assert.equal(generations, 2)
  assert.equal(revised.id, first.id)
  assert.notEqual(revised.revision, first.revision)
  assert.notEqual(revised.source.fingerprint, first.source.fingerprint)
  assert.equal(original.command, 'npm run test')
  assert.equal(current.command, 'npm run test:contracts')
  return { repoDir, storeDir, skillDir: current.skillDir, visits, generations, original, current, commandEvidence, pinnedRevision: pinned.revision }
}
