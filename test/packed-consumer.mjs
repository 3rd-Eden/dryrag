import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { locks } from 'node:worker_threads'
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'
import { createLiveSkill } from 'dryrag/examples/live'
import { createStorage } from 'unstorage'
import companyDriver from 'dryrag-consumer-memory'

const draft = { kind: 'skill', description: 'Find a delivery', files: { 'SKILL.md': 'Follow the parcel.' } }

test('a separately installed storage plugin supports the artifact lifecycle', async t => {
  const storage = createStorage()
  storage.mount('dryrag', companyDriver())
  const library = createDryrag({
    storage,
    withClaim: (_id, work) => locks.request('dryrag-consumer', () => work()),
    judge: ({ candidates }) => ({ action: 'select', id: candidates[0].id }),
    validate() {},
    assess: () => ({ state: 'fresh' })
  })
  t.after(() => storage.dispose())
  const ref = { scope: 'warehouse', id: 'track' }
  const { artifact } = await library.cas({ ...ref, expected: null, artifact: draft })
  const found = await library.search({ scope: ref.scope, intent: 'Find a delivery' })
  assert.equal(found.match.revision, artifact.revision)
  const reused = await library.resolve({ scope: ref.scope, key: ref.id })
  assert.equal(reused.action, 'reused')
  assert.equal(reused.artifact.revision, artifact.revision)
  assert.equal((await library.cas({ ...ref, expected: null, artifact: draft })).status, 'conflict')
  assert.ok((await storage.getKeys('dryrag:heads')).length)
})

test('a shipped disk plugin reopens a published artifact in the installed package', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ref = { scope: 'warehouse', id: 'track' }
  const first = await openDiskStore(directory)
  const writer = createDryrag({ ...first, validate() {} })
  try {
    await writer.cas({ ...ref, expected: null, artifact: draft })
  } finally {
    await first.close()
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
