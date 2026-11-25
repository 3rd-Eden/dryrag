import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'

const identity = { scope: 'recipes', id: 'card' }
const content = { kind: 'view', description: 'Show a recipe', files: { 'card.json': '{"title":"Pasta"}' } }
function memory(options = {}) {
  return createDryrag({ storage: createStorage(), withClaim: (_identity, work) => work(),
    assess: () => ({ state: 'fresh' }), validate: ({ artifact }) => JSON.parse(artifact.files['card.json']), ...options })
}

test('CAS returns the winning revision and check reports source freshness', async () => {
  const library = memory({ assess: ({ request }) => ({ state: request.changed ? 'stale' : 'fresh' }) })
  assert.deepEqual(await library.check(identity), { state: 'missing', revision: null })
  const put = (expected, artifact = content) => library.cas({ ...identity, expected, artifact })
  const first = await put(null)
  const v1 = first.artifact.revision
  assert.deepEqual(await put(null), { status: 'conflict', revision: v1 })
  const v2 = (await put(v1)).artifact.revision
  assert.deepEqual(await put(v1), { status: 'conflict', revision: v2 })
  assert.deepEqual(await library.check({ ...identity, changed: true }), { state: 'stale', revision: v2 })
  await assert.rejects(put(v2, { ...content, files: { 'card.json': '{' } }), SyntaxError)
  assert.equal((await library.read(identity)).revision, v2)
  assert.equal(await library.read({ ...identity, revision: v1 }, { file: 'card.json', span: [2, 7] }), 'title')
  assert.deepEqual(await library.work({ ...identity, revision: v1 }), { status: 'published', revision: v1 })
})

test('alias checks both revisions, preserves pinned reads, and directs discovery to one ID', async () => {
  const library = memory()
  const put = (id, expected) => library.cas({ ...identity, id, expected, artifact: content })
  const one = (await put('card', null)).artifact
  const two = (await put('recipe-card', null)).artifact
  const update = (await put(one.id, one.revision)).artifact
  const input = { scope: identity.scope, canonical: one, duplicate: two }
  assert.equal((await library.reconcile(input)).status, 'conflict')
  input.canonical = update
  assert.equal((await library.reconcile(input)).status, 'aliased')
  assert.equal((await library.reconcile(input)).status, 'aliased')
  assert.equal((await library.read({ scope: two.scope, id: two.id })).revision, update.revision)
  assert.equal((await library.read(two)).revision, two.revision)
  const hit = await library.search({ scope: two.scope, key: two.id })
  assert.equal(hit.match.id, one.id)
  assert.equal((await library.search({ scope: two.scope, intent: 'recipe' })).candidates.length, 1)
  assert.equal((await put(two.id, two.revision)).status, 'conflict')
})

test('a failed publication can resume from durable bytes on a new agent', async () => {
  const storage = createStorage()
  let remote = null
  let offline = true
  const publisher = {
    read: () => remote, list: () => remote ? [remote] : [],
    publish({ artifact }) {
      if (offline) throw new Error('offline')
      remote = artifact
      return { status: 'published', revision: artifact.revision }
    }
  }
  const create = () => memory({ storage, publisher, generate: () => assert.fail('unexpected generation') })
  const submitted = await create().cas({ ...identity, expected: null, artifact: content, persist: 'background' })
  await assert.rejects(submitted.persistence, /offline/)
  assert.equal(await create().read(identity), null)
  assert.equal((await create().work(submitted.work)).status, 'failed')
  offline = false
  assert.equal((await create().resume(submitted.work)).status, 'published')
  assert.equal((await create().read(identity)).revision, submitted.work.revision)
})

test('independent processes share generation while the owner saves in the background', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-process-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const events = []
  function start(role) {
    const child = fork(new URL('./fixtures/disk-agent.mjs', import.meta.url), [directory, role])
    t.after(() => child.kill())
    const delivery = Promise.withResolvers()
    const search = Promise.withResolvers()
    child.on('message', message => {
      events.push(message)
      if (message.event === 'delivery') delivery.resolve(message)
      if (message.event === 'search') search.resolve(message)
    })
    return { child, delivered: delivery.promise, searched: search.promise, exited: once(child, 'exit') }
  }
  const owner = start('owner')
  const pending = await owner.delivered
  assert.equal(pending.state, 'pending')
  const follower = start('follower')
  assert.equal((await follower.searched).action, 'join')
  owner.child.send('release')
  assert.equal((await follower.delivered).revision, pending.revision)
  assert.deepEqual(await owner.exited, [0, null])
  assert.deepEqual(await follower.exited, [0, null])
  assert.equal(events.filter(item => item.event === 'generate').length, 1)
})

test('a stale selected reference cannot trigger generation', async () => {
  const library = memory({ generate: () => assert.fail('unexpected generation') })
  const first = await library.cas({ ...identity, expected: null, artifact: content })
  const selected = { id: identity.id, revision: first.artifact.revision, reason: 'Render this card' }
  const request = { scope: identity.scope, intent: 'show a recipe', selected }
  assert.equal((await library.resolve(request)).action, 'reused')
  await library.cas({ ...identity, expected: selected.revision, artifact: content })
  assert.equal((await library.resolve(request)).status, 'needs-context')
})

test('a delayed external index cannot turn an existing artifact into a miss', async () => {
  const retrieval = { retrieve: () => ({ candidates: [], eligibleCount: 0 }) }
  const library = memory({ retrieval, generate: () => assert.fail('stale index triggered generation') })
  const first = await library.cas({ ...identity, expected: null, artifact: content })
  const query = { scope: identity.scope, kind: 'view', intent: 'show a recipe' }
  assert.equal((await library.resolve(query)).status, 'needs-context')
  assert.equal((await library.search({ ...query, key: identity.id })).match.revision, first.artifact.revision)
})

test('unchanged summary vectors survive a revision of a different artifact', async () => {
  const encoded = []
  const library = memory({ retrievalOptions: { dimensions: 2, embed(texts) {
    encoded.push(...texts)
    return texts.map(() => [0.2, 0.8])
  } } })
  for (const id of ['soup', 'bread']) await library.cas({ ...identity, id, expected: null, artifact: content })
  const query = { scope: identity.scope, intent: 'serve a recipe' }
  await library.search(query)
  const bread = await library.read({ ...identity, id: 'bread' })
  await library.cas({ ...identity, id: 'bread', expected: bread.revision, artifact: content })
  await library.search(query)
  await library.search(query)
  assert.equal(encoded.filter(text => text.startsWith('soup\n')).length, 1)
  assert.equal(encoded.filter(text => text.startsWith('bread\n')).length, 2)
})

test('independent agents share cached summary vectors by model version', async () => {
  const storage = createStorage()
  const cache = createStorage()
  const encoded = []
  const open = model => memory({ storage, retrievalOptions: { cache, embeddingModel: model, dimensions: 2,
    embed(texts) { encoded.push(...texts); return texts.map(() => [0.2, 0.8]) } } })
  await open('encoder-1').cas({ ...identity, expected: null, artifact: content })
  const query = { scope: identity.scope, intent: 'recipe' }
  for (const model of ['encoder-1', 'encoder-1', 'encoder-2']) await open(model).search(query)
  assert.equal(encoded.filter(text => text.startsWith('card\n')).length, 2)
})

test('published heads can reference bytes kept in another shared store', async () => {
  const storage = createStorage()
  const blobs = createStorage()
  const result = await memory({ storage, blobs }).cas({ ...identity, expected: null, artifact: content })
  assert.equal((await storage.getKeys('dryrag:revisions')).length, 0)
  assert.equal((await blobs.getKeys('dryrag:revisions')).length, 1)
  assert.deepEqual(await memory({ storage, blobs }).read(identity), result.artifact)
})

test('concurrent duplicate decisions converge on one canonical artifact', async t => {
  const { openDiskStore } = await import('dryrag/disk')
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-alias-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stores = await Promise.all([openDiskStore(directory), openDiskStore(directory)])
  t.after(async () => { for (const store of stores) await store.close() })
  const agents = stores.map(store => memory(store))
  const [a, b, duplicate] = await Promise.all(['a', 'b', 'duplicate'].map(async id =>
    (await agents[0].cas({ ...identity, id, expected: null, artifact: content })).artifact))
  const outcomes = await Promise.all([a, b].map((canonical, i) => agents[i].reconcile({
    scope: identity.scope, canonical, duplicate
  })))
  assert.deepEqual(outcomes.map(r => r.status).sort(), ['aliased', 'conflict'])
  const third = await openDiskStore(directory)
  try {
    const reader = memory(third)
    const canonical = outcomes.find(r => r.status === 'aliased').canonical
    assert.equal((await reader.read({ scope: identity.scope, id: duplicate.id })).id, canonical.id)
    assert.deepEqual(await reader.read(duplicate), duplicate)
  } finally {
    await third.close()
  }
})

test('CAS accepts the current merged revision even if its proposal receipt still says pending', async () => {
  let published = null
  let proposed
  const publisher = {
    read: ({ revision }) => !revision || revision === published?.revision ? published : null,
    list: () => published ? [published] : [],
    publish({ artifact }) {
      proposed = artifact
      return { status: 'proposed', revision: artifact.revision, pullRequest: 1 }
    }
  }
  const library = memory({ publisher })
  const first = await library.cas({ ...identity, expected: null, artifact: content })
  assert.equal(first.status, 'proposed')
  assert.equal((await library.cas({ ...identity, expected: null, artifact: content })).status, 'conflict')
  published = proposed
  const next = await library.cas({ ...identity, expected: published.revision, artifact: content })
  assert.equal(next.status, 'proposed')
  assert.notEqual(next.revision, first.revision)
})

test('publication recovery preserves a merged revision after the target moves on', async () => {
  const history = new Map()
  let published = null
  let proposed
  const publisher = {
    read: ({ revision }) => revision ? history.get(revision) ?? null : published,
    list: () => published ? [published] : [],
    publish({ artifact, expected }) {
      if ((published?.revision ?? null) !== expected) return { status: 'conflict', revision: published.revision }
      proposed = artifact
      return { status: 'proposed', revision: artifact.revision }
    }
  }
  const library = memory({ publisher })
  for (const id of ['resumed', 'replaced']) {
    published = null
    const address = { ...identity, id }
    const put = expected => library.cas({ ...address, expected, artifact: content })
    const first = await put(null)
    history.set(proposed.revision, proposed)
    published = { ...proposed, revision: crypto.randomUUID(), parentRevision: proposed.revision }
    history.set(published.revision, published)
    const work = { ...address, revision: first.revision }
    if (id === 'resumed') {
      assert.deepEqual(await library.resume(work), { status: 'published', revision: first.revision })
      assert.equal((await library.search({ scope: address.scope, key: id })).match.revision, published.revision)
    } else {
      assert.equal((await put(published.revision)).status, 'proposed')
    }
    assert.deepEqual(await library.work(work), { status: 'published', revision: first.revision })
  }
})

test('a nontransactional store keeps both heads intact if a combined merge is requested', async () => {
  const library = memory()
  const [canonical, duplicate] = await Promise.all(['today', 'daily'].map(async id =>
    (await library.cas({ ...identity, id, expected: null, artifact: content })).artifact))
  await assert.rejects(library.reconcile({ scope: identity.scope, canonical, duplicate, artifact: content }), /atomic multi-record/)
  assert.equal((await library.read({ scope: identity.scope, id: duplicate.id })).id, duplicate.id)
  assert.equal((await library.read({ scope: identity.scope, id: canonical.id })).revision, canonical.revision)
})

test('a prose search can join active generation even when its caller proposes a different ID', async t => {
  const { openDiskStore } = await import('dryrag/disk')
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-prose-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stores = await Promise.all([openDiskStore(directory), openDiskStore(directory)])
  t.after(() => Promise.all(stores.map(store => store.close())))
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let calls = 0
  const [owner, follower] = stores.map(store => memory({ ...store,
    judge: ({ candidates }) => candidates.length ? { action: 'select', id: candidates[0].id } : { action: 'missing' },
    async generate() {
      calls++
      started.resolve()
      await finish.promise
      return content
    }
  }))
  const request = { scope: identity.scope, kind: 'view', intent: 'show a recipe' }
  const first = owner.resolve({ ...request, createId: 'recipe-card' })
  await started.promise
  const paraphrase = { ...request, intent: 'find the recipe display', createId: 'my-card' }
  const found = await follower.search(paraphrase)
  assert.equal(found.action, 'join')
  assert.equal(found.match.id, 'recipe-card')
  const second = follower.resolve(paraphrase)
  finish.resolve()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.artifact.revision, b.artifact.revision)
  assert.equal(calls, 1)
})

test('host identity coalesces differently worded simultaneous misses', async t => {
  const { openDiskStore } = await import('dryrag/disk')
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-identify-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stores = await Promise.all([openDiskStore(directory), openDiskStore(directory)])
  t.after(() => Promise.all(stores.map(store => store.close())))
  const bothMissed = Promise.withResolvers()
  let misses = 0
  let generations = 0
  const agents = stores.map(store => memory({ ...store, generate() { generations++; return content },
    async identify({ request }) {
      if (++misses === 2) bothMissed.resolve()
      await bothMissed.promise
      return request.entity + '-' + request.kind
    } }))
  const requests = ['Render my recipe', 'Show the cooking instructions']
  const results = await Promise.all(agents.map((agent, i) => agent.resolve({
    intent: requests[i], createId: 'suggestion-' + i, scope: 'kitchen', kind: 'view', entity: 'recipe'
  })))
  assert.equal(generations, 1)
  assert.equal(results[0].artifact.id, 'recipe-view')
  assert.equal(results[0].artifact.revision, results[1].artifact.revision)
})
