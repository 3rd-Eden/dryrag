import { once } from 'node:events'
import { Etcd3 } from 'etcd3'
import { createDryrag } from '../src/dryrag.js'
import { createEtcdStore } from '../src/etcd.js'

const [namespace, mode] = process.argv.slice(2)
const client = new Etcd3({ hosts: process.env.DRYRAG_ETCD_URL })
const store = createEtcdStore(client, { namespace, ttl: 3, waitMs: 20_000 })
let generations = 0
const library = createDryrag({
  storage: store.storage,
  withClaim(identity, work) {
    process.send({ event: 'claiming' })
    return store.withClaim(identity, guard => work({
      async commit(changes) {
        if (mode === 'pause' && changes.some(change => change.value?.state === 'published')) {
          await once(process, 'message')
        }
        return guard.commit(changes)
      }
    }))
  },
  async generate() {
    generations++
    if (mode === 'generating') {
      process.send({ event: 'generating' })
      await once(process, 'message')
    }
    return { description: 'Show flight data', files: { 'view.json': '{}' } }
  },
  validate() {},
  assess: () => ({ state: 'fresh' })
})
try {
  const result = await library.resolve({ scope: 'test', kind: 'ui', key: 'flight', persist: mode === 'pause' ? 'background' : 'await' })
  if (result.status === 'pending') process.send({ event: 'pending', revision: result.artifact.revision })
  const saved = await (result.persistence ?? result)
  process.send({ event: 'done', status: saved.status, action: result.action, generations,
    revision: saved.revision ?? saved.artifact?.revision })
} finally {
  client.close()
}
