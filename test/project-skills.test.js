import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { simpleGit } from 'simple-git'
import { openProjectSkills } from 'dryrag/examples/project-skills'

test('agents find a package by its stored reference and refresh the selected checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-packages-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directories = ['rivet', 'vellum'].map(name => join(root, 'packages', name))
  const [rivet, vellum] = directories
  await Promise.all(directories.map(dir => mkdir(join(dir, 'docs'), { recursive: true })))
  const git = simpleGit(root)
  await git.init()
  async function commit() {
    await git.add(['packages'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Update package evidence'])
  }
  const manifest = { name: '@tools/rivet', version: '1.2.0', description: 'Host extensions.', exports: './index.js' }
  const setup = 'const host = new Rivet()'
  await writeFile(join(rivet, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(rivet, 'README.md'), '# Rivet\n\n## Usage\n\n```js\n' + setup + '\n```\n')
  await mkdir(join(rivet, 'engine'))
  await writeFile(join(rivet, 'index.js'), "export { Rivet } from './engine/host.js'")
  await writeFile(join(rivet, 'engine/host.js'), 'export class Rivet {}')
  const reference = join(rivet, 'docs/hooks.md')
  await writeFile(reference, '# Invocation\n\nRegister a plugin with the waterfall dispatcher.')
  await writeFile(join(vellum, 'package.json'), JSON.stringify({ name: 'vellum', version: '3.0.0' }))
  await writeFile(join(vellum, 'README.md'), '# Vellum\n\nRender templates with automatic escaping.')
  await commit()
  const storeDir = join(root, 'store')
  const scope = 'engineering'
  const { library: writer, catalog, packages } = await openProjectSkills({ repositories: directories, storeDir })
  const request = { scope, kind: 'skill', catalog }
  const key = manifest.name
  const ref = { scope, id: key }
  const query = { ...request, intent: 'waterfall' }
  let first
  try {
    for (const key of packages) assert.equal((await writer.resolve({ ...request, key })).action, 'created')
    first = await writer.read(ref)
    assert.match(first.files['SKILL.md'], /name: "tools-rivet"/)
    assert.ok(first.files['SKILL.md'].includes(setup))
    assert.ok(!JSON.stringify([first.description, first.passages.map(p => p.label)]).includes(query.intent))
  } finally { await writer.close() }

  const { library: reader } = await openProjectSkills({ storeDir })
  try {
    const found = await reader.search(query)
    assert.deepEqual(found.candidates.map(item => item.id), [key])
    const [candidate] = found.candidates
    assert.match(await reader.read(candidate, candidate.passages[0]), /Register a plugin/)
    assert.equal((await reader.check(ref)).state, 'unknown')
    assert.deepEqual((await reader.search({ ...query, scope: 'elsewhere' })).candidates, [])
  } finally { await reader.close() }

  // A new agent can use the revision it selected by content for the refresh.
  const { library: agent } = await openProjectSkills({ storeDir, repositories: directories.toReversed() })
  try {
    await writeFile(join(rivet, 'package.json'), JSON.stringify({ ...manifest, version: '1.2.1' }))
    await writeFile(join(vellum, 'notes.txt'), 'Unrelated change.')
    await commit()
    assert.equal((await agent.check(ref)).state, 'fresh')
    assert.equal((await agent.resolve({ ...request, key })).artifact.revision, first.revision)
    await writeFile(join(rivet, 'engine/host.js'), 'export class Rivet { unregister() {} }')
    await commit()
    assert.equal((await agent.check(ref)).state, 'stale')
    const { candidates: [match] } = await agent.search(query)
    const revised = await agent.resolve({ ...query, selected: { id: match.id, revision: match.revision, reason: 'Reference describes the dispatcher' } })
    assert.equal(revised.action, 'revised')
    assert.equal(revised.artifact.parentRevision, first.revision)
    assert.equal(revised.artifact.source.createdAt, first.source.createdAt)
    assert.notEqual(revised.artifact.source.generatedAt, first.source.generatedAt)
    for (const version of ['1.3.0', '2.0.0']) {
      await writeFile(join(rivet, 'package.json'), JSON.stringify({ ...manifest, version }))
      await commit()
      assert.match((await agent.check(ref)).reason, /release/)
      const update = await agent.resolve({ ...request, key })
      assert.equal(update.action, 'revised')
      assert.equal(update.artifact.source.version, version)
    }
    await writeFile(reference, '# Invocation\n\nRegister a plugin with the broadcast dispatcher.')
    await commit()
    await agent.resolve({ ...request, key })
    assert.deepEqual((await agent.search(query)).candidates, [])
    assert.equal((await agent.search({ ...query, intent: 'broadcast' })).candidates[0].id, key)
    assert.match((await agent.read({ ...ref, revision: first.revision })).files[first.passages[0].file], /Rivet/)
    assert.equal((await agent.read({ scope, id: 'vellum' })).source.version, '3.0.0')
  } finally { await agent.close() }
  await assert.rejects(openProjectSkills({ storeDir, repositories: [rivet, rivet] }), /Duplicate package/)
  const { library: invalid } = await openProjectSkills({ storeDir, repositories: [rivet], generateJson: async () => ({
    description: 'Use a package.', steps: [{ instruction: 'Run it.', citation: 'invented passage' }]
  }) })
  try {
    await assert.rejects(invalid.resolve({ ...request, scope: 'reject', key }), /lacks source evidence/)
    assert.equal(await invalid.read({ scope: 'reject', id: key }), null)
  } finally { await invalid.close() }
})

test('a workspace root yields package skills and groups public subpaths under their source module', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = simpleGit(root)
  await git.init()
  const manifest = { name: 'suite', version: '2.0.1', exports: {
    '.': './index.js', './events': { import: './modules/transport/index.js' },
    './events/client': './modules/transport/client.js'
  } }
  const files = {
    'package.json': JSON.stringify(manifest),
    'pnpm-workspace.yaml': "packages: ['.', 'modules/*', '!modules/fixture']",
    'index.js': 'export const suite = true',
    'modules/transport/README.md': '# Events\n\nRoute events.',
    'modules/transport/index.js': 'export const route = true',
    'modules/transport/client.js': '// Deduplicate the envelope.\nexport function postEnvelope() {}',
    'modules/layout/package.json': '{"name":"@suite/layout","version":"1.0.0"}',
    'modules/layout/README.md': '# Layout\n\nRender documents.',
    'modules/fixture/package.json': '{"name":"fixture","version":"1.0.0"}'
  }
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  await git.add(['.'])
  await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add workspace'])
  const storeDir = join(root, 'store')
  const request = { scope: 'workspace', kind: 'skill', catalog: 'repository-packages' }
  const { library, packages } = await openProjectSkills({ storeDir, repositories: [root] })
  try {
    assert.deepEqual(packages.sort(), ['@suite/layout', 'suite', 'suite/events'])
    for (const key of packages) assert.equal((await library.resolve({ ...request, key })).action, 'created')
    const [symbol] = (await library.search({ ...request, intent: 'postEnvelope' })).candidates
    assert.equal(symbol.id, 'suite/events')
    assert.match(await library.read(symbol, symbol.passages[0]), /function postEnvelope/)
    const artifact = await library.read(symbol)
    assert.equal(artifact.source.directory, 'modules/transport')
    assert.equal(artifact.source.owner, 'suite')
    assert.match(artifact.files['SKILL.md'], /suite\/events\/client/)
    const parent = await library.read({ scope: request.scope, id: 'suite' })
    assert.ok(parent.source.paths.every(path => !path.startsWith('modules/transport/')))
    await writeFile(join(root, 'modules/layout/README.md'), '# Updated layout')
    await git.add(['modules/layout/README.md'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Change layout'])
    assert.equal((await library.check({ scope: request.scope, id: '@suite/layout' })).state, 'stale')
    assert.equal((await library.check({ scope: request.scope, id: 'suite/events' })).state, 'fresh')
  } finally { await library.close() }
  const { library: reader } = await openProjectSkills({ storeDir })
  try {
    for (const intent of ['suite/events', 'suite/events/client']) {
      assert.equal((await reader.search({ ...request, intent })).candidates[0].id, 'suite/events')
    }
  } finally { await reader.close() }
})
