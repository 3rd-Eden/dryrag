import assert from 'node:assert/strict'
import { locks } from 'node:worker_threads'
import test from 'node:test'
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'

const scope = 'audit'
const artifact = { kind: 'skill', description: 'Table booking', files: { 'SKILL.md': 'See the guide.' } }
const options = () => ({ storage: createStorage(), validate() {}, assess: () => ({ state: 'fresh' }),
  withClaim: (_ref, run) => locks.request('audit-store', () => run()) })

test('a cold ambiguous resolution asks before claiming, and an explicit key still creates', async () => {
  const opts = options()
  let claims = 0
  const rag = createDryrag({ ...opts, withClaim(ref, run) { claims++; return opts.withClaim(ref, run) },
    judge: ({ candidates }) => { assert.equal(candidates.length, 0); return { action: 'needs-context', question: 'Which operation?' } },
    generate: () => artifact })
  const request = { scope, kind: 'skill', intent: 'My booking' }
  assert.equal((await rag.resolve(request)).question, 'Which operation?')
  assert.equal(claims, 0)
  assert.equal((await rag.resolve({ ...request, key: 'guide' })).action, 'created')
})

test('a concurrent supported miss reuses a winner absent from the snapshot', async () => {
  const opts = options()
  const barrier = Promise.withResolvers()
  let searches = 0
  let generated = 0
  const rag = createDryrag({ ...opts, identify: () => 'travel',
    async judge() { if (++searches === 2) barrier.resolve(); await barrier.promise; return { action: 'missing' } },
    generate() { generated++; return artifact } })
  await rag.cas({ scope, id: 'dining', expected: null, artifact })
  const request = { scope, kind: 'skill', intent: 'Transfer a flight booking' }
  const pair = await Promise.all([rag.resolve(request), rag.resolve(request)])
  assert.deepEqual(pair.map(r => r.action).sort(), ['created', 'reused'])
  assert.equal(pair[0].artifact.revision, pair[1].artifact.revision)
  assert.equal(generated, 1)
})

test('a host that cannot identify an unjudged miss leaves generation to the caller', async () => {
  const rag = createDryrag({ ...options(), identify: () => null, generate: () => assert.fail('Unconfirmed intent') })
  const result = await rag.resolve({ scope, kind: 'skill', intent: 'My booking' })
  assert.equal(result.status, 'needs-context')
  assert.equal(result.reason, 'unconfirmed-intent')
})

test('lookup, resolve and CAS normalize keys and scope constraints', async () => {
  const rag = createDryrag(options())
  const ref = { scope, id: 'dining' }
  const put = await rag.cas({ ...ref, expected: null, artifact: { ...artifact, catalog: 'travel' } })
  const query = { scope: ' audit ', key: ' dining ', kind: ' skill ', catalog: ' travel ' }
  assert.equal((await rag.search(query)).match.revision, put.artifact.revision)
  assert.equal((await rag.resolve(query)).artifact.revision, put.artifact.revision)
  const update = await rag.cas({ ...ref, expected: put.artifact.revision,
    artifact: { ...artifact, kind: query.kind, catalog: query.catalog } })
  assert.equal(update.status, 'ready')
  assert.equal(update.artifact.parentRevision, put.artifact.revision)
})

test('an exact key resolves with an oversized description', async () => {
  const store = options()
  const rag = createDryrag({ ...store, evidenceTokens: 130 })
  const put = await rag.cas({ scope, id: 'known', expected: null, artifact: { ...artifact, description: 'Long entry. '.repeat(1000) } })
  const query = { scope, key: 'known' }
  assert.equal((await rag.resolve(query)).artifact.revision, put.artifact.revision)
  const found = await rag.search(query)
  assert.ok(found.evidenceTokens <= 130)
  assert.equal(found.match.description, undefined)
  assert.equal((await createDryrag({ ...store, evidenceTokens: 1 }).resolve(query)).action, 'reused')
})

test('exhaustive misses work after an empty lexical or external first page', async () => {
  const opts = options()
  const writer = createDryrag(opts)
  const { artifact: one } = await writer.cas({ scope, id: 'one', expected: null, artifact })
  const { artifact: two } = await writer.cas({ scope, id: 'two', expected: null, artifact })
  let pages = 0
  const external = { retrieve: () => ({ eligibleCount: 2, candidates: [one] }),
    remaining: () => { pages++; return [two] } }
  for (const retrieval of [undefined, external]) {
    const seen = []
    const rag = createDryrag({ ...opts, retrieval, verifyMisses: true,
      judge: ({ candidates }) => { seen.push(...candidates.map(x => x.id)); return { action: 'missing' } } })
    const found = await rag.search({ scope, intent: 'Reconcile payouts' })
    assert.equal(found.action, 'missing')
    assert.deepEqual(seen.sort(), ['one', 'two'])
  }
  assert.equal(pages, 1)
})

test('staged entries become searchable to an agent that indexed the active claim', async () => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), saved = Promise.withResolvers()
  const rag = createDryrag({ ...options(), publisher: { read: () => null, list: () => [], publish: () => saved.promise },
    async generate() { started.resolve(); await finish.promise; return { ...artifact, entries: ['printLedgerReceipt'] } } })
  const request = { scope, key: 'report', kind: 'skill', persist: 'background' }
  const owner = rag.resolve(request)
  await started.promise
  const query = { scope, intent: 'printLedgerReceipt' }
  assert.equal((await rag.search(query)).candidates.length, 0)
  finish.resolve()
  const pending = await owner
  try { assert.equal((await rag.search(query)).candidates[0]?.id, 'report') }
  finally { saved.resolve({ status: 'published', revision: pending.work.revision }); await pending.persistence }
})
