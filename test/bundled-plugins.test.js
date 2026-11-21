import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Etcd3 } from 'etcd3'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'
import { etcdPlugin } from 'dryrag/etcd'
import { gitPlugin } from 'dryrag/git'
import { mcpPlugin } from 'dryrag/mcp'
import { oramaPlugin } from 'dryrag/orama'
import { intentPlugin } from 'dryrag/decisions/intent'
import { jevPlugin } from 'dryrag/decisions/jev'
import { openaiPlugin } from 'dryrag/decisions/openai'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

test('the disk, Orama and MCP plugins share one artifact library', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-plugins-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const library = createDryrag({
    plugins: [await diskPlugin(directory), oramaPlugin(), mcpPlugin({ scope: 'guides' })],
    validate() {}
  })
  t.after(() => library.close())
  const published = await library.cas({ scope: 'guides', id: 'flights', expected: null, artifact: {
    kind: 'skill', description: 'Look up a departure', files: { 'SKILL.md': 'Open the departure board.' }
  } })
  const server = library.interfaces.mcp()
  const client = new Client({ name: 'plugin-client', version: '1' })
  const [host, peer] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(host), client.connect(peer)])
  t.after(async () => { await client.close(); await server.close() })
  const found = await client.callTool({ name: 'search', arguments: { intent: 'departure' } })
  assert.equal(JSON.parse(found.content[0].text).candidates[0].revision, published.artifact.revision)
})

test('optional service plugins expose their capabilities using host clients', t => {
  const client = new Etcd3()
  t.after(() => client.close())
  const authority = etcdPlugin(client)
  assert.equal(typeof authority.provides.storage.getItem, 'function')
  assert.equal(typeof authority.provides.withClaim, 'function')
  assert.equal(typeof gitPlugin({ remote: '.' }).provides.publisher.publish, 'function')
  for (const factory of [intentPlugin, jevPlugin, openaiPlugin]) {
    assert.equal(typeof factory({}).provides.judge, 'function')
  }
})
