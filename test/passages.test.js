import assert from 'node:assert/strict'
import test from 'node:test'
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'

const scope = 'integrations'
const file = 'references/hooks.md'
const symbols = ['formatEnvelope', 'decodePayload', 'verifyDeliveryMac']
function makeDraft(entries) {
  const lines = entries.map(label => 'Use ' + label + ' with the incoming delivery.')
  const body = 'Private deployment note.\n' + lines.join('\n')
  return { kind: 'skill', description: 'Handle a notification',
    files: { [file]: body }, passages: lines.map((line, i) => ({
      file, label: entries[i], span: [body.indexOf(line), body.indexOf(line) + line.length]
    })) }
}

test('a request for an operation can distinguish skills without naming a command', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const storage = createStorage()
  const source = 'npm run frames:check compares the rendered views against the saved images.'
  let choice = 'clarify'
  const rag = createDryrag({
    storage, withClaim: (_ref, run) => run(), validate() {},
    judge: intentJudge({ chat: { completions: { async create({ messages }) {
      const args = JSON.parse(messages[1].content)
      const answer = args.available ? { decision: choice } : args.documentation ?
        { documentedCapability: source, supported: args.documentation === source } :
        { needsGoal: false, statedOutcome: 'Compare rendered views with saved images', question: '' }
      return { choices: [{ message: { content: JSON.stringify(answer) } }] }
    } } } }, 'fixture')
  })
  await rag.cas({ scope, id: 'visuals', expected: null, artifact: {
    kind: 'skill', catalog: 'web', description: 'Test the rendered views', files: { [file]: source },
    passages: [{ file, label: 'npm run frames:check', span: [0, source.length] }]
  } })
  const found = await rag.search({ scope, intent: 'Which operation compares rendered views with saved images?' })
  assert.equal(found.action, 'reuse')
  assert.equal(found.evidence, source)
  await rag.cas({ scope, id: 'screens', expected: null, artifact: {
    kind: 'skill', catalog: 'mobile', description: 'Test rendered views in another project', files: { [file]: source },
    passages: [{ file, label: 'frames:check', span: [0, source.length] }]
  } })
  for (choice of ['none', 'clarify']) {
    const ambiguous = await rag.search({ scope, intent: 'Which operation compares rendered views with saved images?' })
    assert.equal(ambiguous.action, 'needs-context')
    assert.ok(ambiguous.question)
  }
})

test('a summary-only retriever can offer a reference without an excerpt reader', async () => {
  const rag = createDryrag({
    retrieval: { retrieve: () => ({ eligibleCount: 1, candidates: [{
      id: 'guide', scope, kind: 'skill', revision: 'r1', description: 'Test the rendered views',
      passages: [{ file, label: 'check', span: [0, 5] }]
    }] }) },
    judge({ candidates, inspect }) {
      assert.equal(candidates[0].passages.length, 1)
      assert.equal(inspect, undefined)
      return { action: 'needs-context' }
    }
  })
  assert.equal((await rag.search({ scope, intent: 'Which command checks a view?' })).action, 'needs-context')
})

test('an unrelated excerpt does not rule out a competing guide whose summary supports the request', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const intent = 'Compare the rendered pages with reference images.'
  const candidates = ['first', 'second'].map((id, index) => ({
    id, kind: 'skill', description: index === 0 ? 'Project testing guide' : intent,
    passages: [{ file, label: id, span: [0, 5] }]
  }))
  const judge = intentJudge({ chat: { completions: { async create({ messages }) {
    const data = JSON.parse(messages[1].content)
    const answer = data.available ? { decision: 'clarify' } : data.documentation ?
      { documentedCapability: data.documentation, supported: data.documentation === intent } :
      { needsGoal: false, statedOutcome: intent, question: '' }
    return { choices: [{ message: { content: JSON.stringify(answer) } }] }
  } } } }, 'fixture')
  const result = await judge({ request: { scope, intent }, candidates, omitted: 0,
    inspect: ({ id }) => id === 'first' ? intent : 'Run the formatting check.' })
  assert.equal(result.action, 'needs-context')
  assert.ok(result.question)
})

test('find and inspect a symbol present only inside a pinned skill reference', async () => {
  const storage = createStorage()
  const library = createDryrag({ storage, withClaim: (_identity, run) => run(), validate() {} })
  const put = (id, expected, content) => library.cas({ scope, id, expected, artifact: content })
  const first = (await put('delivery', null, makeDraft(symbols))).artifact
  await put('calendar', null, makeDraft(['updateCalendar']))
  const query = { scope, kind: 'skill', intent: 'verifyDeliveryMac' }
  const before = await library.search(query)
  assert.deepEqual(before.candidates.map(item => item.id), ['delivery'])
  const [hit] = before.candidates
  assert.deepEqual(hit.passages.map(p => p.label), [query.intent])
  assert.doesNotMatch(JSON.stringify(before), /Private deployment note/)
  const inspector = createDryrag({ storage, judge: async ({ candidates, inspect }) => {
    const { id, passages } = candidates[0]
    assert.equal(await inspect({ id, ...passages[0] }), 'Use verifyDeliveryMac with the incoming delivery.')
    return { action: 'select', id }
  } })
  assert.equal((await inspector.search(query)).match.revision, first.revision)
  const bad = makeDraft(['verifyDeliveryMac'])
  bad.passages[0].span = [0, 3]
  await assert.rejects(put('delivery', first.revision, bad), /passage/i)
  assert.equal((await library.read({ scope, id: 'delivery' })).revision, first.revision)
  const next = (await put('delivery', first.revision, makeDraft(['verifyWebhookSignature']))).artifact
  assert.deepEqual((await library.search(query)).candidates, [])
  assert.equal((await library.search({ ...query, intent: 'verifyWebhookSignature' })).candidates[0].revision, next.revision)
  assert.match(await library.read(hit, hit.passages[0]), /verifyDeliveryMac/)
})

test('content search reads the published revision when the local staging store is unavailable', async () => {
  const storage = createStorage()
  const writer = createDryrag({ storage, withClaim: (_ref, run) => run(), validate() {} })
  const { artifact } = await writer.cas({ scope, id: 'delivery', expected: null, artifact: makeDraft(symbols) })
  const { files, ...head } = artifact
  const reader = createDryrag({
    storage: createStorage(),
    blobs: { getItem() { throw new Error('Staging store unavailable') } },
    publisher: { list: () => [head], read: ref => writer.read(ref) },
    retrievalOptions: { indexPassageText: true }
  })
  const result = await reader.search({ scope, intent: 'incoming delivery' })
  assert.equal(result.candidates[0].revision, artifact.revision)
  assert.equal(await reader.read(head, head.passages[0]), files[file].slice(...head.passages[0].span))
})

test('a small budget retains the candidate, and a delayed external index cannot invent a passage', async () => {
  const storage = createStorage()
  const library = createDryrag({ storage, withClaim: (_ref, work) => work(), validate() {} })
  const { artifact } = await library.cas({ scope, id: 'delivery', expected: null, artifact: makeDraft(symbols) })
  const query = { scope, intent: 'verifyDeliveryMac' }
  const { passages, ...summary } = (await library.search(query)).candidates[0]
  const budget = JSON.stringify([summary]).length
  const small = createDryrag({ storage, countTokens: text => text.length, evidenceTokens: budget })
  assert.deepEqual((await small.search(query)).candidates, [summary])

  const retrieval = { retrieve: () => ({ candidates: [{ ...artifact, passages: [
    { label: 'private', file: 'unpublished.md', span: [0, 5] }, ...passages
  ] }], eligibleCount: 1 }) }
  const external = createDryrag({ storage, retrieval })
  assert.deepEqual((await external.search(query)).candidates[0].passages, passages)
})

test('the intent judge can inspect a pinned passage and abstains when that read exceeds its budget', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const storage = createStorage()
  const writer = createDryrag({ storage, withClaim: (_identity, run) => run(), validate() {} })
  const artifact = makeDraft(['verifyDeliveryMac'])
  await writer.cas({ scope, id: 'hooks', expected: null, artifact })
  const query = { scope, intent: 'verifyDelivery' }
  const summary = (await writer.search(query)).candidates
  async function run(budget) {
    const calls = []
    const client = { chat: { completions: { async create({ messages }) {
      const data = JSON.parse(messages[1].content)
      calls.push(data)
      const answer = data.documentation ? { documentedCapability: 'Authenticate a delivery', supported: true } :
        data.available ? { decision: data.available[0].passages[0].choice } :
        { statedOutcome: 'Verify the delivery', needsGoal: false, question: '' }
      return { choices: [{ message: { content: JSON.stringify(answer) } }] }
    } } } }
    const library = createDryrag({ storage, judge: intentJudge(client, 'fixture'), evidenceTokens: budget,
      countTokens: text => text.length })
    const result = await library.search(query)
    assert.doesNotMatch(JSON.stringify(calls), /Private deployment note/)
    assert.ok(result.evidenceTokens <= budget)
    return { result, calls }
  }
  const full = await run(1000)
  assert.equal(full.result.action, 'reuse')
  assert.equal(full.calls.length, 3)
  assert.equal(full.calls.at(-1).documentation, 'Use verifyDeliveryMac with the incoming delivery.')
  const capped = await run(JSON.stringify(summary).length)
  assert.equal(capped.result.action, 'needs-context')
  assert.equal(capped.calls.length, 2)
})

test('live intent judge checks a requested delivery channel against its source', {
  skip: !process.env.DRYRAG_LOCAL_URL && 'Set DRYRAG_LOCAL_URL and DRYRAG_LOCAL_MODEL to run the local judge'
}, async () => {
  const { default: OpenAI } = await import('openai')
  const { intentJudge } = await import('dryrag/decisions/intent')
  const endpoint = new URL(process.env.DRYRAG_LOCAL_URL)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))
  const client = new OpenAI({ baseURL: endpoint.href, apiKey: 'local', maxRetries: 0 })
  const judge = intentJudge(client, process.env.DRYRAG_LOCAL_MODEL)
  let inspections = 0
  const app = createDryrag({ storage: createStorage(), withClaim: (_ref, run) => run(), validate() {},
    judge: args => judge({ ...args, inspect: pointer => { inspections++; return args.inspect(pointer) } }) })
  const source = 'dispatchReceipt sends the message by email after the delivery is complete.'
  await app.cas({ scope, id: 'dispatch-reference', expected: null, artifact: {
    kind: 'skill', description: 'Reference for dispatch operations.', files: { [file]: source },
    passages: [{ label: 'dispatchReceipt', file, span: [0, source.length] }]
  } })
  for (const [intent, expected] of [
    ['Does dispatchReceipt support sending an email after delivery?', 'reuse'],
    ['Can dispatchReceipt send an SMS to the driver before arrival?', 'needs-context']
  ]) {
    const result = await app.search({ scope, kind: 'skill', intent })
    assert.equal(result.action, expected)
    assert.ok(result.evidenceTokens <= 2000)
  }
  assert.equal(inspections, 2)
})

test('a target question requires a second supported catalog within the evidence budget', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const candidates = [
    { scope: 'booking', revision: 'r1', kind: 'view', id: 'card', catalog: 'web', description: 'Show a seat assignment' },
    { scope: 'booking', revision: 'r1', kind: 'view', id: 'panel', catalog: 'kiosk', description: 'Show a seat on the terminal' }
  ]
  async function search({ supported, budget = 2000, catalog }) {
    const checks = []
    const client = { chat: { completions: { async create({ messages }) {
      const data = JSON.parse(messages[1].content)
      let answer = { needsGoal: false, statedOutcome: 'Show a seat', question: '' }
      if (data.available) answer = { decision: 'use/card' }
      if (data.documentation) {
        checks.push(data)
        answer = { documentedCapability: 'Display the seat', supported: data.environment ? supported : true }
      }
      return { choices: [{ message: { content: JSON.stringify(answer) } }] }
    } } } }
    const visible = candidates.filter(item => !catalog || item.catalog === catalog)
    const result = await createDryrag({
      retrieval: { retrieve: () => ({ candidates: visible, eligibleCount: visible.length }) },
      judge: intentJudge(client, 'fixture'), evidenceTokens: budget, countTokens: str => str.length
    }).search({ scope: 'booking', intent: 'Display my seat', catalog })
    return { result, checks }
  }
  const { result, checks } = await search({ supported: true })
  assert.equal(result.action, 'needs-context')
  assert.equal(result.question, 'Which target should I use, web or kiosk?')
  assert.deepEqual(checks, [
    { request: 'Display my seat', documentation: candidates[0].description },
    { request: 'Display my seat', environment: 'kiosk', documentation: candidates[1].description }
  ])
  assert.equal((await search({ supported: false })).result.match.id, 'card')
  const resolved = await search({ catalog: 'web' })
  assert.equal(resolved.result.match.id, 'card')
  assert.equal(resolved.checks.length, 1)
  const limited = await search({ budget: JSON.stringify(result.candidates).length })
  assert.equal(limited.result.action, 'needs-context')
  assert.equal(limited.result.question, undefined)
  assert.equal(limited.checks.length, 0)
})

test('content indexing reads only declared published spans and reuses unchanged revision bytes', async () => {
  const storage = createStorage()
  const bytes = createStorage()
  let reads = 0
  const library = createDryrag({ storage, blobs: {
    getItem(key) { reads++; return bytes.getItem(key) },
    setItem: bytes.setItem.bind(bytes)
  }, withClaim: (_ref, run) => run(), validate() {}, retrievalOptions: { indexPassageText: true } })
  async function put(id, expected, capability) {
    const text = 'Operation\n' + capability
    return library.cas({ scope, id, expected, artifact: { kind: 'skill', description: 'Package guide',
      files: { [file]: text + '\nundisclosed' }, passages: [{ file, label: 'Operation', span: [0, text.length] }] } })
  }
  const first = (await put('first', null, 'waterfall')).artifact
  const find = intent => library.search({ scope, intent })
  assert.equal((await find('waterfall')).candidates[0].id, 'first')
  assert.deepEqual((await find('undisclosed')).candidates, [])
  await put('second', null, 'templates')
  reads = 0
  assert.equal((await find('templates')).candidates[0].id, 'second')
  assert.equal(reads, 1)
  await put('first', first.revision, 'broadcasting')
  assert.deepEqual((await find('waterfall')).candidates, [])
  assert.equal((await find('broadcasting')).candidates[0].id, 'first')
})

test('a named API in prose leaves evidence space for its source in a crowded scope', async () => {
  const library = createDryrag({ storage: createStorage(), withClaim: (_ref, run) => run(), validate() {},
    retrievalOptions: { indexPassageText: true }, judge: async ({ candidates, inspect }) => {
      assert.equal(candidates[0].id, 'messenger')
      assert.ok(candidates.length <= 3)
      const source = await inspect({ id: candidates[0].id, ...candidates[0].passages[0] })
      assert.match(source, /export function makeMessenger/)
      return { action: 'select', id: candidates[0].id }
    } })
  for (const id of ['messenger', ...Array.from({ length: 15 }, (_, i) => 'module-' + i)]) {
    const code = id === 'messenger' ? '// Transport\nexport function makeMessenger() {}' : 'Generic package documentation'
    await library.cas({ scope, id, expected: null, artifact: { kind: 'skill',
      description: id === 'messenger' ? 'Transport adapter' : 'Which API does this package expose?',
      files: { 'api.js': code }, searchableFiles: ['api.js'] } })
  }
  const found = await library.search({ scope, intent: 'Which package exposes makeMessenger?' })
  assert.equal(found.match.id, 'messenger')
  assert.ok(found.omitted > 0)
})
