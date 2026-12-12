import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { locks } from 'node:worker_threads'
import { createDryrag } from 'dryrag'
import { diskPlugin, openDiskStore } from 'dryrag/disk'
import { gitPlugin } from 'dryrag/git'
import { oramaPlugin } from 'dryrag/orama'
import { dryragPlugin } from 'dryrag/plugins'
import { mcpPlugin } from 'dryrag/mcp'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { simpleGit } from 'simple-git'
import { createLiveSkill } from 'dryrag/examples/live'
import { fmPlugin } from 'dryrag/decisions/fm'
import { openaiPlugin } from 'dryrag/decisions/openai'
import { createProfile } from 'fm-profile'
import { companyStorage } from 'dryrag-consumer-memory'

const draft = { kind: 'skill', description: 'Find a delivery', files: { 'SKILL.md': 'Follow the parcel.' } }

test('a separately installed storage plugin supports the artifact lifecycle', async t => {
  const library = await createDryrag({
    plugins: [companyStorage, oramaPlugin],
    withClaim: (_id, work) => locks.request('dryrag-consumer', () => work()),
    judge: ({ candidates }) => ({ action: 'select', id: candidates[0].id }),
    validate() {},
    assess: () => ({ state: 'fresh' })
  })
  t.after(() => library.close())
  const ref = { scope: 'warehouse', id: 'track' }
  const { artifact } = await library.cas({ ...ref, expected: null, artifact: draft })
  const found = await library.search({ scope: ref.scope, intent: 'Find a delivery' })
  assert.equal(found.match.revision, artifact.revision)
  const reused = await library.resolve({ scope: ref.scope, key: ref.id })
  assert.equal(reused.action, 'reused')
  assert.equal(reused.artifact.revision, artifact.revision)
  assert.equal((await library.cas({ ...ref, expected: null, artifact: draft })).status, 'conflict')
  assert.ok((await library.dryragOptions.storage.getKeys('dryrag:heads')).length)
})

test('the installed profile selects an artifact from the external storage plugin', async t => {
  const evaluator = createProfile({ generate({ stage }) {
    return { vague: { vague: false }, pick: { pick: 'A' }, direct: { supported: true } }[stage]
  } })
  const library = await createDryrag({
    plugins: async host => {
      host.use(companyStorage)
      host.use(oramaPlugin)
      host.use(fmPlugin, { evaluator })
    },
    withClaim: (_id, work) => locks.request('dryrag-profile', () => work()),
    validate() {},
    assess: () => ({ state: 'fresh' })
  })
  t.after(() => library.close())
  const scope = 'delivery'
  const { artifact } = await library.cas({ scope, id: 'parcel', expected: null, artifact: draft })
  const found = await library.search({ scope, intent: draft.description })
  assert.equal(found.action, 'reuse')
  assert.equal(found.match.revision, artifact.revision)
  assert.match(found.evidence, /Find a delivery/)
})

test('the installed OpenAI plugin verifies only the declared span at the selected revision', async t => {
  const calls = []
  const client = { decisions: { async create(body) {
    const data = body.input[0].content[0].data
    calls.push(data)
    assert.doesNotMatch(JSON.stringify(body), /private notes/)
    const choice = data.source ? 'supported' : 'candidate_1'
    return { answers: [{ name: 'artifact', type: 'choice', choice }] }
  } } }
  const library = await createDryrag({
    plugins: async host => {
      host.use(companyStorage)
      host.use(oramaPlugin)
      host.use(openaiPlugin, { client })
    },
    withClaim: (_id, work) => locks.request('dryrag-openai', () => work()),
    validate() {},
    assess: () => ({ state: 'fresh' })
  })
  t.after(() => library.close())
  const scope = 'delivery'
  const source = 'Track a parcel by its delivery number.'
  const { artifact } = await library.cas({ scope, id: 'parcel', expected: null, artifact: {
    ...draft, files: { 'SKILL.md': source + '\nprivate notes' },
    passages: [{ file: 'SKILL.md', label: 'Track', span: [0, source.length] }]
  } })
  const result = await library.search({ scope, intent: draft.description })
  assert.equal(result.action, 'reuse')
  assert.equal(result.match.revision, artifact.revision)
  assert.equal(result.evidence, source)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].source, undefined)
  assert.equal(calls[1].source, source)
  assert.equal(calls[1].proposed.revision, artifact.revision)
})

test('a shipped disk plugin reopens a published artifact in the installed package', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ref = { scope: 'warehouse', id: 'track' }
  const writer = await createDryrag({ validate() {}, plugins: async host => {
    host.use(diskPlugin, { directory })
    host.use(dryragPlugin)
    host.use(mcpPlugin, { scope: ref.scope })
  } })
  try {
    await writer.cas({ ...ref, expected: null, artifact: draft })
    const client = new Client({ name: 'consumer', version: '1' })
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    try {
      await Promise.all([writer.mcp.connect(serverSide), client.connect(clientSide)])
      const found = await client.callTool({ name: 'search', arguments: { key: ref.id } })
      assert.equal(JSON.parse(found.content[0].text).match.id, ref.id)
    } finally { await client.close() }
  } finally {
    await writer.close()
  }
  const second = await openDiskStore(directory)
  const reader = createDryrag(second)
  try {
    assert.deepEqual((await reader.read(ref)).files, draft.files)
  } finally {
    await second.close()
  }
})

test('the installed skill generator can load its authoring instructions', async () => {
  const author = createLiveSkill(async ({ system }) => {
    assert.match(system, /^name: create-repository-skill$/m)
    return { description: 'Run the tests', whenToUse: 'Before submitting a change.', command: 'npm run test', tests: {} }
  })
  const result = await author({ request: { intent: 'Write testing instructions' },
    files: { 'package.json': '{"name":"demo"}' }, testScript: 'test' })
  assert.match(result.files['references/testing.md'], /npm run test/)
})

test('gitPlugin projects readable skill trees alongside an independently packaged storage plugin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-packed-git-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  const seed = join(root, 'seed')
  await simpleGit().raw(['init', '--initial-branch=main', '--bare', remote])
  await simpleGit().clone(remote, seed)
  const seedGit = simpleGit(seed)
  await seedGit.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Init'])
  await seedGit.push('origin', 'main')
  for (const role of ['AUTHOR', 'COMMITTER']) {
    for (const [field, value] of [['NAME', 'Fixture'], ['EMAIL', 'fixture@example.invalid']]) {
      const variable = 'GIT_' + role + '_' + field
      const original = process.env[variable]
      process.env[variable] = value
      t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original })
    }
  }
  const library = await createDryrag({
    withClaim: (_id, work) => locks.request('dryrag-packed-git', () => work()),
    validate() {},
    plugins: async host => {
      host.use(companyStorage)
      host.use(gitPlugin, { remote, project: item => `skills/${item.id}` })
    }
  })
  t.after(() => library.close())
  const published = await library.cas({ scope: 'warehouse', id: 'track', expected: null, artifact: draft })
  assert.equal(published.status, 'ready')
  await seedGit.pull('origin', 'main', ['--ff-only'])
  assert.equal(await seedGit.show(['HEAD:skills/track/SKILL.md']), 'Follow the parcel.')
})


test('installed FM evaluator works as an optional plugin or direct judge with independent storage', async t => {
  const { createEvaluator } = await import('fm-decisions')
  const { fmPlugin, fmJudge } = await import('dryrag/decisions/fm')
  const evaluator = createEvaluator({ client({ stage }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: 'option0' }
    return { quote: draft.description, verdict: 'supported' }
  } })
  for (const options of [
    { judge: fmJudge(evaluator), plugins: [companyStorage, oramaPlugin] },
    { plugins: async host => {
      host.use(companyStorage)
      host.use(oramaPlugin)
      host.use(fmPlugin, { evaluator })
    } }
  ]) {
    const library = await createDryrag({ ...options, validate() {},
      withClaim: (_id, work) => locks.request('fm-consumer', () => work()) })
    t.after(() => library.close())
    const { artifact } = await library.cas({ scope: 'warehouse', id: 'track', expected: null, artifact: draft })
    const found = await library.search({ scope: 'warehouse', intent: draft.description })
    assert.equal(found.match.revision, artifact.revision)
    assert.equal(found.evidence, draft.description)
  }
})
