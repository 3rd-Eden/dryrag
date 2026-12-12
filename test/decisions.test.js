import assert from 'node:assert/strict'
import test from 'node:test'
import { TypeSafeClient } from '@typesafe-ai/sdk'
import OpenAI from 'openai'
import { jevJudge } from 'dryrag/decisions/jev'
import { openaiJudge } from 'dryrag/decisions/openai'

const request = { intent: 'Cancel a booking', scope: 'booking' }
const candidate = {
  id: 'missing', revision: 'r2', scope: 'booking', kind: 'skill',
  description: 'Withdraw a reservation', entries: ['DELETE /reservations/:id']
}
const input = {
  request: { ...request, history: ['private caller context'] },
  candidates: [{ ...candidate, files: { internal: 'full artifact' } }]
}

test('Jev sends a bounded choice through the configured client and restores the artifact ID', async () => {
  const client = new TypeSafeClient({
    apiKey: 'offline', defaultModel: 'fixture-model', compression: false,
    fetch: async (url, init) => {
      assert.equal(new URL(url).pathname, '/v1/systemone')
      const body = await new Response(init.body).json()
      assert.equal(body.model, 'fixture-model')
      assert.deepEqual(body.state, { request, candidates: [candidate] })
      assert.equal(body.questions.artifact.type, 'choice')
      assert.deepEqual(Object.keys(body.questions.artifact.criteria), ['candidate_1', 'missing', 'needs-context'])
      return Response.json({ answers: { artifact: { type: 'choice', choice: 'candidate_1' } } })
    }
  })
  assert.deepEqual(await jevJudge(client)(input), { action: 'select', id: 'missing', evidence: candidate.description })
})

test('OpenAI sends a JSON evidence part and preserves a supported miss', async () => {
  const client = new OpenAI({
    apiKey: 'offline', maxRetries: 0,
    fetch: async (url, init) => {
      assert.equal(new URL(url).pathname, '/v1/decisions')
      const body = await new Response(init.body).json()
      assert.equal(body.model, 'gpt-6-luna')
      assert.deepEqual(body.input, [{
        role: 'user', content: [{ type: 'input_json', data: { request, candidates: [candidate] } }]
      }])
      assert.equal(body.questions[0].type, 'choice')
      assert.deepEqual(body.questions[0].choices.map(choice => choice.value), ['candidate_1', 'missing', 'needs-context'])
      return Response.json({ answers: [{ type: 'choice', name: 'artifact', choice: 'missing' }] })
    }
  })
  assert.deepEqual(await openaiJudge(client)(input), { action: 'missing' })
})

test('refusal abstains, and unknown choices and service errors surface as failures', async () => {
  const answers = [
    Response.json({ answers: [{ type: 'refusal', name: 'artifact' }] }),
    Response.json({ answers: [{ type: 'choice', name: 'artifact', choice: 'unknown' }] }),
    Response.json({ error: { message: 'offline fixture' } }, { status: 503 })
  ]
  const client = new OpenAI({ apiKey: 'offline', maxRetries: 0, fetch: async () => answers.shift() })
  const judge = openaiJudge(client)
  assert.deepEqual(await judge(input), { action: 'needs-context' })
  await assert.rejects(judge(input), /did not return a listed choice/)
  await assert.rejects(judge(input), { status: 503 })
})

test('intent judging asks about the goal before sending scoped candidate evidence', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const requests = []
  const question = 'What do you want to do with the booking?'
  const decisions = [
    { statedOutcome: 'Cancel a reservation', needsGoal: false, question: '' },
    { decision: 'use/missing' }, { documentedCapability: 'Withdraw a reservation', supported: true }, { decision: 'none' },
    { statedOutcome: '', needsGoal: true, question }
  ]
  const client = { chat: { completions: { async create(body) {
    requests.push(JSON.parse(body.messages[1].content))
    return { choices: [{ message: { content: JSON.stringify(decisions.shift()) } }] }
  } } } }
  const judge = intentJudge(client, 'local-test')
  assert.deepEqual(await judge(input), { action: 'select', id: 'missing', evidence: 'Withdraw a reservation DELETE /reservations/:id' })
  assert.deepEqual(await judge(input), { action: 'missing' })
  assert.deepEqual(await judge({ ...input, request: { scope: 'booking', intent: 'Help me' } }), { action: 'needs-context', question })
  assert.equal(requests.length, 5)
  assert.equal(requests[0].available, undefined)
  assert.doesNotMatch(JSON.stringify(requests), /private caller context|full artifact/)
})

test('decision clients check the full request and reserve reply space before sending', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const budget = { contextTokens: 512, framingTokens: 128, countTokens: text => text.length }
  const deny = () => assert.fail('Oversized request reached the model')
  for (const judge of [
    intentJudge({ chat: { completions: { create: deny } } }, 'fixture', undefined, budget),
    jevJudge({ systemOne: deny }, 'fixture', undefined, budget),
    openaiJudge({ decisions: { create: deny } }, 'fixture', undefined, budget)
  ]) {
    assert.deepEqual(await judge({ ...input, request: { ...request, intent: 'A'.repeat(1000) } }), { action: 'needs-context' })
  }
})

test('hosted selectors can ask the caller to choose a supported catalog', async () => {
  const context = { request, candidates: [{ ...candidate, catalog: 'console' }, { ...candidate, id: 'phone', catalog: 'mobile' }] }
  const answer = { type: 'choice', name: 'artifact', choice: 'needs-target' }
  for (const judge of [
    jevJudge({ systemOne: async () => ({ answers: { artifact: answer } }) }),
    openaiJudge({ decisions: { create: async () => ({ answers: [answer] }) } })
  ]) {
    const result = await judge(context)
    assert.equal(result.action, 'needs-context')
    assert.match(result.question, /console.*mobile/)
  }
})

test('a rejected sparse shortlist can retry with a different description of the goal', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const calls = []
  const client = { chat: { completions: { async create({ messages }) {
    const data = JSON.parse(messages[1].content)
    calls.push(data)
    const response = data.documentation ? { documentedCapability: data.documentation, supported: true } :
      data.available ? { decision: data.available[0].choice === 'use/refund' ? 'use/refund' : 'none' } :
      { statedOutcome: 'Reverse a settled charge', needsGoal: false, question: '' }
    return { choices: [{ message: { content: JSON.stringify(response) } }] }
  } } } }
  const context = { request: { scope: 'booking', intent: 'Pay the diner back' }, candidates: [candidate],
    async refine(rewrite) {
      assert.equal(rewrite, 'Reverse a settled charge')
      return [{ ...candidate, id: 'refund', entries: [], description: 'Reverse a settled charge' }]
    } }
  const result = await intentJudge(client, 'fixture')(context)
  assert.deepEqual(result, { action: 'select', id: 'refund', evidence: 'Reverse a settled charge' })
  assert.equal(calls.filter(item => item.available).length, 2)
})

test('a complete API shortlist requires a quote from the reference to overturn a rejection', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const checks = [
    [candidate.description, { action: 'select', id: candidate.id, evidence: candidate.description }],
    ['', { action: 'missing' }],
    ['An undocumented capability', { action: 'needs-context' }]
  ]
  for (const [quote, expected] of checks) {
    const answers = [{ needsGoal: false, statedOutcome: 'Cancel a booking', question: '' }, { decision: 'none' }, { quote }]
    const judge = intentJudge({ chat: { completions: { async create() {
      return { choices: [{ message: { content: JSON.stringify(answers.shift()) } }] }
    } } } }, 'fixture')
    let reads = 0
    const result = await judge({
      ...input, omitted: 0,
      inspectTarget(id) { assert.equal(id, candidate.id); reads++; return candidate },
      refine() { assert.fail('The judge already saw all eligible artifacts') }
    })
    assert.deepEqual(result, expected)
    assert.equal(reads, 1)
  }
})

test('an unsupported passage on one hit leaves the other hits available', async () => {
  const { intentJudge } = await import('dryrag/decisions/intent')
  const pointer = { label: 'API', file: 'guide.md', span: [0, 16] }
  const responses = [
    { documentedCapability: 'List restaurants', supported: false },
    { statedOutcome: 'Cancel my booking', needsGoal: false, question: '' },
    { decision: 'use/missing' },
    { documentedCapability: candidate.description, supported: true }
  ]
  const judge = intentJudge({ chat: { completions: { async create(body) {
    const { available } = JSON.parse(body.messages[1].content)
    if (available) assert.deepEqual(available[0].passages, [])
    return { choices: [{ message: { content: JSON.stringify(responses.shift()) } }] }
  } } } }, 'fixture')
  const result = await judge({ request: { ...request, intent: 'Cancel my booking via the API' },
    candidates: [{ ...candidate, id: 'list', description: 'List restaurants', passages: [pointer] }, candidate],
    inspect: () => 'List restaurants' })
  assert.equal(result.id, candidate.id)
})

test('OpenAI verifies the selected skill against its pinned passage before reuse', async () => {
  const unrelated = { label: 'Setup', file: 'SKILL.md', span: [0, 12] }
  const pointer = { label: 'Reversal', file: 'references/service.md', span: [12, 60] }
  const excerpt = 'Withdraw a booked table with DELETE /reservations/:id.'
  const choices = ['candidate_1', '1', 'supported']
  const calls = []
  const judge = openaiJudge({ decisions: { async create(body) {
    calls.push(body.input[0].content[0].data)
    return { answers: [{ name: 'artifact', type: 'choice', choice: choices.shift() }] }
  } } })
  const result = await judge({
    request, candidates: [{ ...candidate, passages: [unrelated, pointer] }],
    inspect(offered) {
      assert.deepEqual(offered, { ...pointer, id: candidate.id })
      return excerpt
    }
  })
  assert.deepEqual(result, { action: 'select', id: candidate.id, evidence: excerpt })
  assert.equal(calls.at(-1).source, excerpt)
})

test('OpenAI checks other catalogs before accepting the proposed target', async () => {
  const choices = ['candidate_1', 'also_0']
  const judge = openaiJudge({ decisions: { async create() {
    return { answers: [{ name: 'artifact', type: 'choice', choice: choices.shift() }] }
  } } })
  const result = await judge({ request, candidates: [
    { ...candidate, catalog: 'internal' }, { ...candidate, id: 'external-guide', catalog: 'external' }
  ] })
  assert.equal(result.action, 'needs-context')
  assert.match(result.question, /internal.*external/)
})

test('OpenAI distinguishes unavailable skill evidence from a verified miss', async () => {
  const pointer = { label: 'Bookings', file: 'SKILL.md', span: [0, 20] }
  const context = { request, candidates: [{ ...candidate, passages: [pointer] }] }
  const choices = ['candidate_1', 'candidate_1', 'unsupported']
  const judge = openaiJudge({ decisions: { async create() {
    return { answers: [{ name: 'artifact', type: 'choice', choice: choices.shift() }] }
  } } })
  assert.equal((await judge({ ...context, inspect: () => null })).action, 'needs-context')
  assert.deepEqual(await judge({ ...context, inspect: () => 'Only lists bookings.' }), { action: 'missing' })
  assert.deepEqual(choices, [])
})
