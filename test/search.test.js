import test from 'node:test'
import assert from 'node:assert/strict'
import { createDryrag } from 'dryrag'
import { createRetrieval } from 'dryrag/orama'

const base = { scope: 'travel', revision: 'r1', kind: 'skill', catalog: 'main' }
const artifacts = [
  { ...base, id: 'service', description: 'Reservation cancellation service', entries: ['withdrawBooking'] },
  { ...base, id: 'dialog', kind: 'view', description: 'Reservation cancellation prompt' },
  { ...base, id: 'service', scope: 'rail', description: 'Rail cancellation service' },
  { ...base, id: 'seat', state: 'pending', description: 'Aircraft seat map' }
]
const retrieval = await createRetrieval(artifacts)
const request = { scope: 'travel', intent: 'reservation cancellation' }

test('exact keys preserve scope, kind, catalog, revision and pending state', async () => {
  const app = createDryrag({ retrieval, judge: () => assert.fail('unexpected decision call') })
  const hit = await app.search({ scope: 'rail', key: 'service' })
  assert.equal(hit.match.description, 'Rail cancellation service')
  assert.equal(hit.match.revision, 'r1')
  assert.equal((await app.search({ scope: 'travel', key: 'seat' })).action, 'join')
  assert.equal((await app.search({ scope: 'rail', key: 'service', catalog: 'other' })).action, 'missing')
  assert.equal((await app.search({ scope: 'travel', key: 'service', kind: 'view' })).action, 'missing')
  await assert.rejects(app.search({ intent: 'search' }))
  await assert.rejects(createRetrieval([artifacts[0], artifacts[0]]), /Duplicate artifact/)
})

test('lexical discovery includes named entries and excludes other scopes', async () => {
  const host = createDryrag({ retrieval })
  const found = await host.search({ scope: 'travel', intent: 'withdrawBooking' })
  assert.equal(found.action, 'needs-context')
  assert.deepEqual(found.candidates.map(item => item.id), ['service'])
  const scoped = await host.search({ ...request, kind: 'view' })
  assert.deepEqual(scoped.candidates.map(item => item.id), ['dialog'])
  assert.equal((await host.search({ ...request, scope: 'empty' })).action, 'missing')
  assert.equal((await host.search({ ...request, intent: 'unrelatedword' })).action, 'needs-context')
})

test('remaining candidates cannot change the retrieval snapshot', async () => {
  const snapshot = await createRetrieval(artifacts)
  const exact = { scope: 'travel', key: 'service' }
  const [candidate] = snapshot.remaining({ ...exact, limit: 1 })
  candidate.revision = 'changed'
  candidate.entries.push('differentEntry')
  const [stored] = (await snapshot.retrieve(exact)).candidates
  assert.equal(stored.revision, base.revision)
  assert.deepEqual(stored.entries, ['withdrawBooking'])
})

test('rejecting a shortlist cannot turn an incomplete search into a miss', async () => {
  const app = createDryrag({ retrieval, judge: () => ({ action: 'missing' }) })
  assert.equal((await app.search(request)).action, 'needs-context')
  assert.equal((await app.search({ ...request, kind: 'view' })).action, 'missing')
})

test('judges can refine and inspect only offered evidence within the shared budget', async () => {
  let reads = 0
  const app = createDryrag({
    retrieval, evidenceTokens: 370, countTokens: s => s.length,
    readExcerpt: () => { reads++; return 'x'.repeat(360) },
    judge: async ({ candidates, inspect, refine }) => {
      assert.ok(candidates.length)
      assert.equal(await inspect({ id: candidates[0].id, file: 'SKILL.md' }), null)
      await assert.rejects(inspect({ id: 'other-scope' }), /unavailable/)
      const more = await refine('seat map')
      assert.ok(more.every(item => item.scope === 'travel'))
      assert.deepEqual(await refine('one more'), [])
      return { action: 'missing' }
    }
  })
  const result = await app.search(request)
  assert.equal(result.action, 'needs-context')
  assert.equal(reads, 1)
  assert.ok(result.evidenceTokens <= 370)
})

test('provider errors and out-of-pool choices remain visible', async () => {
  const invalid = createDryrag({ retrieval, judge: () => ({ action: 'select', id: 'outside' }) })
  await assert.rejects(invalid.search(request), /outside/)
  const offline = createDryrag({ retrieval, judge: () => { throw new Error('offline') } })
  await assert.rejects(offline.search(request), /offline/)
  const invalidRank = createDryrag({ retrieval, rerank: () => ['dialog', 'dialog'] })
  await assert.rejects(invalidRank.search(request), /permutation/)
})

test('an insufficient evidence budget prevents selection and no artifact body reaches the judge', async () => {
  const bounded = createDryrag({ retrieval, judge: () => assert.fail('no evidence'), evidenceTokens: 1 })
  assert.equal((await bounded.search(request)).action, 'needs-context')
  const app = createDryrag({
    retrieval: { retrieve: async () => ({ eligibleCount: 1, candidates: [{ ...artifacts[0], files: { private: 'content' } }] }) },
    judge: ({ candidates }) => {
      assert.equal(candidates[0].files, undefined)
      return { action: 'select', id: 'service' }
    }
  })
  assert.equal((await app.search(request)).action, 'reuse')
})


test('invalid provider coverage cannot become a supported miss', async () => {
  const rag = createDryrag({ retrieval: { retrieve: () => ({ candidates: [] }) } })
  await assert.rejects(rag.search(request))
  const wrongScope = createDryrag({ retrieval: { retrieve: () => ({ eligibleCount: 1, candidates: [artifacts[2]] }) } })
  await assert.rejects(wrongScope.search(request), /ineligible/)
})

test('one rewrite can recover a pending artifact without widening the scope', async () => {
  const rag = createDryrag({
    retrieval, judge: async ({ refine }) => {
      const [seat] = await refine('seat map')
      assert.equal(seat.state, 'pending')
      return { action: 'select', id: seat.id }
    }
  })
  assert.equal((await rag.search(request)).action, 'join')
})

test('a supported miss can inspect remaining eligible summaries within one budget', async () => {
  let calls = 0
  const rag = createDryrag({ retrieval, verifyMisses: true,
    judge({ candidates }) {
      calls++
      assert.ok(candidates.length)
      return { action: 'missing' }
    }
  })
  const result = await rag.search(request)
  assert.ok(calls > 1)
  assert.equal(result.action, 'missing')
  assert.equal(result.omitted, 0)
  assert.ok(result.evidenceTokens <= 2000)
})
