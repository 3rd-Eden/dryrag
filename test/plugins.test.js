import assert from 'node:assert/strict'
import test from 'node:test'
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'
import { dryragPlugin } from 'dryrag/plugins'
import { etcdPlugin } from 'dryrag/etcd'
import { gitPlugin } from 'dryrag/git'
import { jevPlugin } from 'dryrag/decisions/jev'
import { openaiPlugin } from 'dryrag/decisions/openai'
import { intentPlugin } from 'dryrag/decisions/intent'
import { Etcd3 } from 'etcd3'

test('startup failure closes resources acquired by previously loaded plugins', async () => {
  const closed = []
  await assert.rejects(createDryrag({ plugins: [
    async host => { host.onClose(async () => { closed.push('storage') }) },
    async host => { host.onClose(async () => { closed.push('retrieval') }) },
    async () => { throw new Error('Provider unavailable') }
  ] }), /Provider unavailable/)
  assert.deepEqual(closed, ['retrieval', 'storage'])
  await assert.rejects(createDryrag({ plugins: async host => {
    host.onClose(async () => { throw new Error('Cleanup failed') })
    throw new Error('Startup failed')
  } }), error => error instanceof AggregateError && error.cause.message === 'Startup failed' &&
    error.errors[1].message === 'Cleanup failed')
})

test('a provider registered after the library binds cannot silently replace its storage', async () => {
  await assert.rejects(createDryrag({ storage: createStorage(), plugins: [
    dryragPlugin, async host => { host.dryragOptions.storage = createStorage() }
  ] }), /Conflicting artifact authority/)
  await assert.rejects(createDryrag({ storage: createStorage(), plugins: async host => {
    host.use(dryragPlugin)
    host.use(dryragPlugin, { storage: createStorage() })
  } }), /already bound/)
})

test('a storage plugin cannot separate a claim from the store it commits to', async () => {
  const authority = async host => {
    Object.assign(host.dryragOptions, { storage: createStorage(), withClaim: () => assert.fail('Unexpected claim') })
  }
  const otherStorage = async host => { host.dryragOptions.storage = createStorage() }
  for (const plugins of [[authority, otherStorage], [otherStorage, authority]]) {
    await assert.rejects(createDryrag({ plugins }), /Conflicting artifact authority option: storage/)
  }
})

test('bundled service plugins accept the clients that the host supplies', async t => {
  const client = new Etcd3()
  t.after(() => client.close())
  for (const judge of [jevPlugin, openaiPlugin, intentPlugin]) {
    const app = await createDryrag({ plugins: async host => {
      host.use(etcdPlugin, { client })
      host.use(gitPlugin, { remote: '/local', branch: 'main' })
      host.use(judge, { client: {}, model: 'configured' })
    } })
    try {
      assert.equal(typeof app.dryragOptions.withClaim, 'function')
      assert.equal(typeof app.dryragOptions.publisher.publish, 'function')
      assert.equal(typeof app.dryragOptions.judge, 'function')
    } finally { await app.close() }
  }
})
