import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Etcd3 } from 'etcd3'
import pRetry from 'p-retry'
import { createDryrag } from 'dryrag'
import { createEtcdStore } from 'dryrag/etcd'

const binary = process.env.DRYRAG_ETCD_BIN
test('a leader election preserves generation ownership and quorum loss prevents generation', {
  skip: !binary && 'Set DRYRAG_ETCD_BIN to start a disposable three-member cluster', timeout: 60000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-quorum-'))
  const members = []
  const reservations = []
  const clients = []
  t.after(async () => {
    for (const socket of reservations) if (socket.listening) socket.close()
    for (const client of clients) client.close()
    for (const member of members) member.process.kill('SIGKILL')
    await Promise.all(members.map(member => member.exit))
    await rm(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 6; i++) {
    const socket = createServer()
    reservations.push(socket)
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
  }
  const urls = reservations.map(socket => 'http://127.0.0.1:' + socket.address().port)
  const topology = [0, 1, 2].map(i => 'node' + i + '=' + urls[i + 3]).join(',')
  await Promise.all(reservations.map(socket => new Promise(resolve => socket.close(resolve))))
  for (let i = 0; i < 3; i++) {
    const process = spawn(binary, ['--name', 'node' + i, '--data-dir', join(root, 'node' + i),
      '--listen-client-urls', urls[i], '--advertise-client-urls', urls[i],
      '--listen-peer-urls', urls[i + 3], '--initial-advertise-peer-urls', urls[i + 3],
      '--initial-cluster', topology, '--log-level', 'error'], { stdio: 'ignore' })
    members.push({ process, exit: once(process, 'exit') })
    clients.push(new Etcd3({ hosts: urls[i],
      defaultCallOptions: ({ isStream }) => isStream ? {} : { deadline: Date.now() + 1500 } }))
  }
  // Wait at the HTTP endpoint before opening the SDK's gRPC circuit breakers.
  await pRetry(async () => {
    await Promise.all(urls.slice(0, 3).map(async url => {
      const res = await fetch(url + '/health', { signal: AbortSignal.timeout(2000) })
      assert.equal((await res.json()).health, 'true')
    }))
  }, { retries: 30, minTimeout: 100, maxTimeout: 500 })
  const leader = await pRetry(async () => {
    const statuses = await Promise.all(clients.map(client => client.maintenance.status()))
    const index = statuses.findIndex(s => s.header.member_id === s.leader)
    assert.ok(index >= 0 && statuses.every(s => s.leader === statuses[index].leader))
    return index
  }, { retries: 15, minTimeout: 100, maxTimeout: 500 })
  const survivors = [0, 1, 2].filter(i => i !== leader)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let calls = 0
  const agents = survivors.map(i => createDryrag({
    ...createEtcdStore(clients[i], { namespace: 'failover', ttl: 20 }),
    async generate() {
      calls++
      entered.resolve()
      await finish.promise
      return { description: 'Show flight data', files: { 'ui.json': '{}' } }
    },
    validate() {}, assess: () => ({ state: 'fresh' })
  }))
  const request = { scope: 'air', key: 'flight', kind: 'ui' }
  const owner = agents[0].resolve(request)
  await Promise.race([entered.promise, owner])
  members[leader].process.kill('SIGKILL')
  await members[leader].exit
  await pRetry(async () => {
    const status = await clients[survivors[0]].maintenance.status()
    assert.notEqual(status.leader, '0')
    // A linearizable read proves the remaining members have elected a leader.
    await clients[survivors[0]].get('readiness').string()
  }, { retries: 10, minTimeout: 100, maxTimeout: 500 })
  assert.equal((await agents[1].search(request)).action, 'join')
  const follower = agents[1].resolve(request)
  finish.resolve()
  const [created, reused] = await Promise.all([owner, follower])
  assert.equal(created.action, 'created')
  assert.equal(reused.action, 'reused')
  assert.equal(reused.artifact.revision, created.artifact.revision)
  members[survivors[1]].process.kill('SIGKILL')
  await members[survivors[1]].exit
  await assert.rejects(agents[0].resolve({ ...request, key: 'new-view' }))
  assert.equal(calls, 1)
})
