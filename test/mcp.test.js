import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { countTokens } from 'gpt-tokenizer'
import { z } from 'zod'
import { createDryragMcpServer } from 'dryrag/mcp'
import { runUiBenchmark } from 'dryrag/examples/ui'
import { runSkillBenchmark } from 'dryrag/examples/skill'

async function call(client, name, args, budget) {
  const result = await client.callTool({ name, arguments: args })
  if (budget) assert.ok(countTokens(JSON.stringify(result)) <= budget, 'Exceeded the response budget')
  assert.ok(!result.isError, result.content[0].text)
  return JSON.parse(result.content[0].text)
}

test('stdio advertises host instructions, serves bounded evidence and publishes through the library', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-stdio-'))
  const client = new Client({ name: 'stdio-test', version: '1' })
  t.after(async () => {
    await client.close()
    await rm(directory, { recursive: true, force: true })
  })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, 'fixtures/mcp-host.mjs'), directory]
  }))
  const packageInfo = JSON.parse(await readFile(new URL('../package.json', import.meta.resolve('dryrag')), 'utf8'))
  const { name, version } = client.getServerVersion()
  assert.deepEqual({ name, version }, { name: packageInfo.name, version: packageInfo.version })
  assert.equal(client.getInstructions(), 'Check the booking library first.')
  const tools = (await client.listTools()).tools.map(tool => tool.name)
  assert.deepEqual(tools.sort(), ['cas', 'check', 'inspect', 'read', 'reconcile', 'resolve', 'resume', 'search', 'work'])
  const key = 'guide'
  const first = await call(client, 'resolve', { kind: 'skill', key, persist: 'background' }, 150)
  assert.equal(first.status, 'pending')
  assert.equal(first.artifact, undefined)
  assert.equal(first.persistence, undefined)
  assert.equal((await call(client, 'resume', first.work, 150)).status, 'published')
  assert.equal((await call(client, 'work', first.work, 150)).status, 'published')
  assert.equal((await call(client, 'search', { key }, 150)).match.revision, first.work.revision)
  const args = { ...first.work, file: 'SKILL.md' }
  assert.equal(await call(client, 'inspect', { ...args, span: [0, 4] }, 150), 'open')
  const large = await client.callTool({ name: 'inspect', arguments: { ...args, span: [0, 7500] } })
  assert.ok(countTokens(JSON.stringify(large)) <= 150)
  assert.ok(!large.content[0].text.includes('open the guide'))
  assert.equal((await call(client, 'read', first.work)).files['SKILL.md'].length, 7500)
  const conflict = await call(client, 'cas', { id: key, expected: null,
    artifact: { kind: 'skill', description: 'Guide', files: { 'SKILL.md': 'Changed' } } }, 150)
  assert.equal(conflict.revision, first.work.revision)
  assert.equal(conflict.status, 'conflict')
  assert.equal((await call(client, 'check', { id: key }, 150)).state, 'fresh')
  await assert.rejects(call(client, 'read', { ...first.work, scope: 'outside' }))
})

// A fresh agent uses the public MCP tools to resolve a reference and deliver its files.
async function resolveArtifact(library, request) {
  const client = new Client({ name: 'benchmark-agent', version: '1' })
  const server = createDryragMcpServer({ library, scope: request.scope, requestFields: {
    title: z.string().optional(), description: z.string().optional(), fields: z.record(z.string(), z.string()).optional()
  } })
  const [downstream, upstream] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(upstream)
    await client.connect(downstream)
    const result = await call(client, 'resolve', request)
    assert.equal(result.status, 'ready', JSON.stringify(result))
    return { ...result, artifact: await call(client, 'read', result.ref) }
  } finally {
    await client.close()
    await server.close()
  }
}

test('independent MCP clients complete the json-render and repository skill benchmarks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-mcp-bench-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ui = await runUiBenchmark({ directory, resolveArtifact })
  assert.deepEqual(ui.steps.map(step => step.generationCalls), [1, 0, 1, 1, 0])
  const skill = await runSkillBenchmark({ directory, resolveArtifact })
  assert.equal(skill.generations, 2)
  assert.equal(skill.current.command, 'npm run test:contracts')
})

test('an MCP agent finds a symbol inside a reference file and fetches its pinned passage', async t => {
  const { createDryrag } = await import('dryrag')
  const { createStorage } = await import('unstorage')
  const library = createDryrag({ storage: createStorage(), withClaim: (_ref, work) => work(), validate() {},
    retrievalOptions: { indexPassageText: true } })
  const server = createDryragMcpServer({ library, scope: 'providers', evidenceTokens: 500 })
  const client = new Client({ name: 'inspection-test', version: '1' })
  const [host, peer] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(host), client.connect(peer)])
  t.after(async () => { await client.close(); await server.close() })
  const file = 'references/provider.md'
  const line = 'Use verifyDeliveryMac to authenticate the event.'
  const text = 'Private setup instructions.\n' + line
  const span = [text.indexOf(line), text.length]
  const created = await call(client, 'cas', { id: 'guide', expected: null, artifact: {
    kind: 'skill', description: 'Handle an incoming notification', files: { [file]: text, 'interface.ts': '// Interface\nexport function parseEnvelope() {}' },
    searchableFiles: ['interface.ts'],
    passages: [{ file, label: 'verifyDeliveryMac', span }]
  } })
  const found = await call(client, 'search', { intent: 'verifyDeliveryMac' }, 500)
  const [hit] = found.candidates
  assert.equal(hit.revision, created.ref.revision)
  assert.doesNotMatch(JSON.stringify(found), /Private setup instructions/)
  const [pointer] = hit.passages
  assert.equal(await call(client, 'inspect', { id: hit.id, revision: hit.revision,
    file: pointer.file, span: pointer.span }, 500), line)
  const api = await call(client, 'search', { intent: 'parseEnvelope' }, 500)
  assert.equal(api.candidates[0].passages[0].file, 'interface.ts')
})

test('resolve asks for clarification before generation and reuses the revision after the agent answers', async t => {
  const { createDryrag } = await import('dryrag')
  const { createStorage } = await import('unstorage')
  const question = 'Which booking operation do you need?'
  let claims = 0
  const library = createDryrag({
    storage: createStorage(), withClaim: (_ref, work) => { claims++; return work() },
    validate() {}, assess: () => ({ state: 'fresh' }), generate: () => assert.fail('Unexpected generation'),
    judge: ({ request, candidates }) => request.intent === 'Cancel the booking'
      ? { action: 'select', id: candidates[0].id } : { action: 'needs-context', question }
  })
  const client = new Client({ name: 'booking-agent', version: '1' })
  const server = createDryragMcpServer({ library, scope: 'booking' })
  const [host, peer] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(host), client.connect(peer)])
  t.after(async () => { await client.close(); await server.close() })
  const created = await call(client, 'cas', { id: 'cancel', expected: null,
    artifact: { kind: 'skill', description: 'Help with a booking. Cancel the booking.', files: { 'SKILL.md': 'Cancel a booking.' } } })
  const request = { intent: 'Help with a booking', kind: 'skill' }
  const before = claims
  assert.equal((await call(client, 'search', request)).question, question)
  const unclear = await call(client, 'resolve', { ...request, persist: 'background' })
  assert.equal(unclear.status, 'needs-context')
  assert.equal(unclear.question, question)
  assert.equal(unclear.work, undefined)
  assert.equal(claims, before)
  const resolved = await call(client, 'resolve', { ...request, intent: 'Cancel the booking' })
  assert.equal(resolved.action, 'reused')
  assert.deepEqual(resolved.ref, created.ref)
})
