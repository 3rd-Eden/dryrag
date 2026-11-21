import { EtcdLockFailedError } from 'etcd3'
import pRetry from 'p-retry'
import { headPrefix } from './keys.js'

/** Pass an etcd3 client shared by the application. The caller owns its connection. */
export function createEtcdStore(client, { namespace = 'dryrag', ttl = 30, waitMs = 300_000 } = {}) {
  if (!namespace || !Number.isInteger(ttl) || ttl < 1 || !Number.isFinite(waitMs) || waitMs <= 0) {
    throw new TypeError('Set a namespace, a positive lease TTL in seconds, and a positive wait time in milliseconds')
  }
  const db = client.namespace('/' + encodeURIComponent(namespace) + '/')
  const data = db.namespace('data/')
  const storage = {
    getItem: key => data.get(key).json(),
    getKeys: (prefix = '') => data.getAll().prefix(prefix).keys(),
    getItems: keys => Promise.all(keys.map(async key => ({ key, value: await data.get(key).json() }))),
    async setItem(key, artifact) {
      if (!key.startsWith('dryrag:revisions:')) throw new Error('Use a fenced commit to write a head or a work record')
      const bytes = JSON.stringify(artifact)
      const result = await data.if(key, 'Create', '==', 0).then(data.put(key).value(bytes)).else(data.get(key)).commit()
      if (!result.succeeded && result.responses[0].response_range.kvs[0]?.value.toString() !== bytes) {
        throw new Error('The revision already contains different bytes')
      }
    }
  }

  async function withClaim({ scope, id, ids = [] }, work) {
    const keys = [...new Set([id, ...ids])].sort().map(item => 'claims/' + JSON.stringify([scope, item]))
    const lease = db.lease(ttl)
    const leaseId = await lease.grant()
    try {
      // Acquire the full set in one transaction. A failed attempt holds no keys.
      await pRetry(async () => {
        const acquire = db.if(keys[0], 'Create', '==', 0)
        for (const key of keys.slice(1)) acquire.and(key, 'Create', '==', 0)
        const result = await acquire.then(...keys.map(key => db.put(key).value('').lease(leaseId))).commit()
        if (!result.succeeded) throw new EtcdLockFailedError('Another worker owns this claim')
      }, { retries: Infinity, maxRetryTime: waitMs, minTimeout: 50, maxTimeout: 1000, randomize: true,
        shouldRetry: ({ error }) => error instanceof EtcdLockFailedError })

      return await work({
        async commit(changes) {
          // Compare the lease in the same transaction as the head. A paused worker can wake after expiry.
          const txn = db.if(keys[0], 'Lease', '==', leaseId)
          for (const key of keys.slice(1)) txn.and(key, 'Lease', '==', leaseId)
          const writes = []
          for (const { key, expected, value } of changes) {
            if (!key.startsWith('dryrag:heads:') && !key.startsWith('dryrag:work:')) throw new Error('Invalid conditional write key')
            if (expected === undefined) throw new Error('Supply the expected record or null')
            const path = 'data/' + key
            if (expected === null) txn.and(path, 'Create', '==', 0)
            else txn.and(path, 'Value', '==', JSON.stringify(expected))
            if (value === null) writes.push(db.delete().key(path))
            else if (value !== undefined) writes.push(db.put(path).value(JSON.stringify(value)))
          }
          return (await txn.then(...writes).commit()).succeeded
        }
      })
    } finally {
      await lease.revoke()
    }
  }

  // A single etcd range read observes the same commit for every head in the scope.
  async function listHeads(scope) {
    return Object.values(await data.getAll().prefix(headPrefix(scope)).json())
  }

  return { storage, withClaim, listHeads }
}
