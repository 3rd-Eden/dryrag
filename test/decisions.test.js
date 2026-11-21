import assert from 'node:assert/strict'
import test from 'node:test'
import { TypeSafeClient } from '@typesafe-ai/sdk'
import OpenAI from 'openai'
import { jevJudge } from '../examples/decisions/jev.mjs'
import { openaiJudge } from '../examples/decisions/openai.mjs'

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
  assert.deepEqual(await jevJudge(client)(input), { action: 'select', id: 'missing' })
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
  const { intentJudge } = await import('../examples/decisions/intent.mjs')
  const requests = []
  const question = 'What do you want to do with the booking?'
  const decisions = [
    { statedOutcome: 'Cancel a reservation', needsGoal: false, question: '' },
    { decision: 'use/missing' }, { decision: 'none' },
    { statedOutcome: '', needsGoal: true, question }
  ]
  const client = { chat: { completions: { async create(body) {
    requests.push(JSON.parse(body.messages[1].content))
    return { choices: [{ message: { content: JSON.stringify(decisions.shift()) } }] }
  } } } }
  const judge = intentJudge(client, 'local-test')
  assert.deepEqual(await judge(input), { action: 'select', id: 'missing' })
  assert.deepEqual(await judge(input), { action: 'missing' })
  assert.deepEqual(await judge({ ...input, request: { scope: 'booking', intent: 'Help me' } }), { action: 'needs-context', question })
  assert.equal(requests.length, 4)
  assert.equal(requests[0].available, undefined)
  assert.doesNotMatch(JSON.stringify(requests), /private caller context|full artifact/)
})
