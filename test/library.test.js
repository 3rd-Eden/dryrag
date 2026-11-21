import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const request = { scope: 'library', kind: 'view', intent: 'render a flight view', createId: 'flight' }
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dryrag-library-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = {
    judge: ({ candidates }) => candidates.length ? { action: 'select', id: 'flight' } : { action: 'missing' },
    assess: () => ({ state: 'fresh' }),
    generate: () => ({ description: 'Render a flight view', files: { 'view.json': '{}' } }),
    validate: ({ artifact }) => JSON.parse(artifact.files['view.json'])
  }
  return async (overrides = {}) => {
    const store = await openDiskStore(dir)
    t.after(store.close)
    return createDryrag({ ...store, ...config, ...overrides })
  }
}

test('a rejected revision preserves the published and pinned artifact', async t => {
  const agent = await setup(t)
  const first = await (await agent()).resolve(request)
  const invalid = await agent({
    assess: () => ({ state: 'repair', reason: 'missing field' }),
    generate: ({ previous }) => {
      assert.equal(previous.revision, first.artifact.revision)
      return { description: 'Render a flight view', files: { 'view.json': 'invalid JSON' } }
    }
  })
  await assert.rejects(invalid.resolve(request), SyntaxError)
  const ref = { scope: request.scope, id: first.artifact.id }
  assert.deepEqual(await invalid.read(ref), await invalid.read({ ...ref, revision: first.artifact.revision }))
  assert.equal((await invalid.read(ref)).revision, first.artifact.revision)
})

test('two agents sharing disk generate one revision for the same concurrent miss', async t => {
  const agent = await setup(t)
  let generations = 0
  const create = { generate: async () => {
    generations++
    await new Promise(resolve => setTimeout(resolve, 60))
    return { description: 'Render a flight view', files: { 'view.json': '{}' } }
  } }
  const agents = await Promise.all([agent(create), agent(create)])
  const results = await Promise.all(agents.map(instance => instance.resolve(request)))
  assert.deepEqual(results.map(item => item.action).sort(), ['created', 'reused'])
  assert.equal(generations, 1)
  assert.equal(results[0].artifact.revision, results[1].artifact.revision)
})

test('ambiguity, an incompatible identity and unknown freshness cannot invoke generation', async t => {
  const agent = await setup(t)
  await (await agent()).resolve(request)
  const guarded = await agent({
    judge: () => ({ action: 'needs-context' }), assess: () => ({ state: 'unknown' }),
    generate: () => assert.fail('unexpected generation')
  })
  assert.equal((await guarded.resolve(request)).status, 'needs-context')
  assert.equal((await guarded.resolve({ ...request, key: 'flight' })).status, 'needs-context')
  assert.equal((await guarded.resolve({ ...request, key: 'flight', kind: 'skill' })).status, 'conflict')
})

test('a proposed creation cannot claim an existing ID rejected by the judge', async t => {
  const agent = await setup(t)
  const original = await (await agent()).resolve(request)
  const different = await agent({
    judge: () => ({ action: 'missing' }),
    generate: () => assert.fail('occupied ID')
  })
  const result = await different.resolve({ ...request, intent: 'modify a flight booking' })
  assert.deepEqual(result, { status: 'conflict', revision: original.artifact.revision })
})
