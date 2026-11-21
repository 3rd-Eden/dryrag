import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { on } from 'node:events'
import { test } from 'node:test'
import { Etcd3 } from 'etcd3'
import { createDryrag } from '../src/dryrag.js'
import { createEtcdStore } from '../src/etcd.js'

const hosts = process.env.DRYRAG_ETCD_URL
const live = { skip: !hosts && 'Set DRYRAG_ETCD_URL to run against an etcd v3 server', timeout: 40_000 }

function setup(t) {
  const namespace = 'dryrag-test-' + randomUUID()
  const client = new Etcd3({ hosts })
  t.after(async () => {
    try { await client.namespace('/' + namespace + '/').delete().all() } finally { client.close() }
  })
  return { namespace, ...createEtcdStore(client, { namespace }) }
}

function worker(t, namespace, mode) {
  const child = fork(new URL('./etcd-worker.mjs', import.meta.url), [namespace, mode])
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  const events = on(child, 'message', { close: ['exit'], signal: t.signal })
  return { child, async next(type) {
    const message = (await events.next()).value?.[0]
    assert.equal(message?.event, type, `Expected ${type} from worker ${child.pid}`)
    return message
  } }
}

for (const expires of [false, true]) {
  test(expires ? 'a new process recovers the staged revision after lease expiry' : 'two processes share generation through background publication',
    { ...live, skip: live.skip || (expires && process.platform === 'win32' && 'SIGSTOP requires POSIX') }, async t => {
      const store = setup(t)
      const reader = createDryrag(store)
      const owner = worker(t, store.namespace, 'pause')
      await owner.next('claiming')
      const pending = await owner.next('pending')
      const ref = { scope: 'test', id: 'flight', revision: pending.revision }
      assert.equal((await reader.work(ref)).status, 'pending')
      assert.equal(await reader.read(ref), null)
      if (expires) owner.child.kill('SIGSTOP')
      const follower = worker(t, store.namespace, 'await')
      await follower.next('claiming')
      if (!expires) owner.child.send('continue')
      const reused = await follower.next('done')
      assert.equal(reused.action, 'reused')
      assert.equal(reused.generations, 0)
      assert.equal(reused.revision, pending.revision)
      if (expires) {
        owner.child.kill('SIGCONT')
        owner.child.send('continue')
      }
      const first = await owner.next('done')
      assert.equal(first.generations, 1)
      assert.equal(first.status, expires ? 'conflict' : 'published')
      assert.equal((await reader.read(ref)).revision, pending.revision)
      assert.equal((await reader.work(ref)).status, 'published')
    })
}

for (const crash of [false, true]) {
  test(crash ? 'a process that dies during generation leaves a recoverable claim' : 'a follower waits during generation', live, async t => {
    const store = setup(t)
    const owner = worker(t, store.namespace, 'generating')
    await owner.next('claiming')
    await owner.next('generating')
    const selected = await createDryrag(store).search({ scope: 'test', key: 'flight' })
    assert.equal(selected.action, 'join')
    const follower = worker(t, store.namespace, 'await')
    await follower.next('claiming')
    if (crash) owner.child.kill('SIGKILL')
    else owner.child.send('continue')
    const result = await follower.next('done')
    assert.equal(result.generations, crash ? 1 : 0)
    assert.equal(result.action, crash ? 'created' : 'reused')
    if (!crash) {
      const first = await owner.next('done')
      assert.equal(first.generations, 1)
      assert.equal(first.revision, result.revision)
    }
    assert.equal((await createDryrag(store).read({ scope: 'test', id: 'flight' })).revision, result.revision)
  })
}

test('leases fence multi-item writes, compare-only inputs, and immutable revisions', live, async t => {
  const { withClaim, storage } = setup(t)
  const identity = { scope: 'test', id: 'winner', ids: ['loser', 'winner'] }
  const key = 'dryrag:heads:winner'
  const other = 'dryrag:heads:loser'
  const original = { revision: 'v1' }
  const create = [{ key, expected: null, value: original }]
  const stale = await withClaim(identity, async guard => guard)
  assert.equal(await stale.commit(create), false)
  await withClaim(identity, async guard => {
    assert.equal(await guard.commit(create), true)
    assert.equal(await guard.commit(create), false)
    assert.equal(await guard.commit([{ key, expected: { revision: 'v2' } }, { key: other, expected: null, value: original }]), false)
    assert.equal(await storage.getItem(other), null)
    assert.equal(await guard.commit([{ key, expected: original }, { key: other, expected: null, value: original }]), true)
    assert.equal(await guard.commit([{ key: other, expected: original, value: null }]), true)
    await assert.rejects(guard.commit([{ key, value: null }]), /expected/)
  })
  const revision = 'dryrag:revisions:test'
  await storage.setItem(revision, original)
  await storage.setItem(revision, original)
  await assert.rejects(storage.setItem(revision, { revision: 'v2' }), /different bytes/)
  assert.deepEqual(await storage.getKeys('dryrag:heads:'), [key])
  assert.deepEqual(await storage.getItems([key, other]), [{ key, value: original }, { key: other, value: null }])
})

test('etcd merges content and redirects the duplicate in one conditional transaction', live, async t => {
  const store = setup(t)
  const library = createDryrag({ ...store, validate({ artifact }) {
    assert.ok(artifact.files['SKILL.md'])
  } })
  const scope = 'integration'
  const draft = { kind: 'skill', description: 'Run checks', files: { 'SKILL.md': 'Run checks' } }
  const [canonical, duplicate] = await Promise.all(['tests', 'checks'].map(async id =>
    (await library.cas({ scope, id, expected: null, artifact: draft })).artifact))
  const merged = { ...draft, files: { ...draft.files, 'commands.md': 'npm test' } }
  const request = { scope, canonical, duplicate, artifact: merged }
  const result = await library.reconcile(request)
  assert.equal(result.status, 'merged')
  const fresh = createDryrag({ ...store, storage: { ...store.storage,
    getKeys() { assert.fail('Expected one etcd range read for the scope') }
  } })
  assert.equal((await fresh.search({ scope, key: duplicate.id })).match.id, canonical.id)
  const current = await fresh.read({ scope, id: duplicate.id })
  assert.equal(current.id, canonical.id)
  assert.deepEqual(current.files, merged.files)
  assert.deepEqual(await fresh.read(canonical), canonical)
  assert.deepEqual(await fresh.read(duplicate), duplicate)
  assert.equal((await library.reconcile(request)).status, 'conflict')
})
