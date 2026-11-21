import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { locks } from 'node:worker_threads'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'
import { memoryStoragePlugin } from 'dryrag-consumer-memory'

const draft = { kind: 'skill', description: 'Find a delivery', files: { 'SKILL.md': 'Follow the parcel.' } }

test('a separately installed storage plugin supports the artifact lifecycle', async t => {
  const plugin = memoryStoragePlugin()
  const library = createDryrag({
    plugins: [plugin],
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
  await library.close()
  assert.deepEqual(await plugin.provides.storage.getKeys(), [])
})

test('a shipped disk plugin reopens a published artifact in the installed package', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ref = { scope: 'warehouse', id: 'track' }
  const writer = createDryrag({ plugins: [await diskPlugin(directory)], validate() {} })
  try {
    await writer.cas({ ...ref, expected: null, artifact: draft })
  } finally {
    await writer.close()
  }
  const reader = createDryrag({ plugins: [await diskPlugin(directory)] })
  try {
    assert.deepEqual((await reader.read(ref)).files, draft.files)
  } finally {
    await reader.close()
  }
})

test('the installed skill generator can load its authoring instructions', async () => {
  const source = new URL('./skills/create-repository-skill/SKILL.md', import.meta.resolve('dryrag/examples/live'))
  assert.match(await readFile(source, 'utf8'), /SKILL\.md/)
})
