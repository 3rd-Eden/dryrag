import test from 'node:test'
import assert from 'node:assert/strict'
import { createEvaluator, generateJson } from 'fm-decisions'

const question = 'Send SMS after delivery'
const alpha = { id: 'alpha', content: 'Alpha only sends SMS before delivery and email after delivery.' }
const beta = { id: 'beta', content: 'Beta sends SMS after delivery.' }

test('a provider cannot transfer Beta timing to Alpha or count a requirement twice', async () => {
  const { score } = createEvaluator({ client({ input }) {
    assert.equal(input.passage, alpha.content)
    return { quote: beta.content, verdict: 'supported' }
  } })
  const { findings } = await score({ candidate: alpha, requirements: [question, question] })
  assert.deepEqual(findings, [{ requirement: question, status: 'unknown', incomplete: true, evidence: [] }])
})

test('the last batch and the first batch have equal weight', async () => {
  for (const limit of [1, 2]) {
    const { decide } = createEvaluator({ client({ stage, input, schema }) {
      if (stage === 'goal') return { goal: 'specific' }
      if (stage === 'screen') {
        if (Object.keys(input.options).length > limit) return null
        return { pick: schema.properties.pick.enum[0] }
      }
      return { verdict: input.passage === beta.content ? 'supported' : 'contradicted', quote: input.passage }
    } })
    for (const candidates of [[alpha, beta], [beta, alpha]]) {
      const result = await decide({ question, candidates })
      assert.equal(result.choice, 'beta')
      assert.equal(result.scores.find(s => s.id === 'beta').findings[0].evidence[0].quote, beta.content)
    }
  }
})

test('two plausible choices across batches require clarification', async () => {
  const { decide } = createEvaluator({ client({ stage, input }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: input.options.option1 ? 'multiple' : 'option0' }
    return { verdict: 'supported', quote: input.passage }
  } })
  const result = await decide({ question, candidates: [beta, { ...beta, id: 'gamma' }] })
  assert.equal(result.scores.length, 2)
  assert.equal(result.status, 'inconclusive')
})

test('partial and conflicting evidence cannot authorize a choice or a miss', async () => {
  const { decide } = createEvaluator({ client({ stage, input }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return null
    if (input.passage === 'Too long' || input.passage.includes('\n')) return null
    return { verdict: input.passage.startsWith('Except') ? 'contradicted' : 'supported', quote: input.passage.trim() }
  } })
  for (const content of ['SMS after delivery\nExcept for this plan', 'SMS after delivery\nToo long']) {
    const result = await decide({ question, candidates: [{ id: 'x', content }] })
    assert.equal(result.status, 'inconclusive')
    assert.equal(result.scores[0].findings[0].status, 'unknown')
  }
})

test('independent matches require joint verification for the same operation', async () => {
  const { decide } = createEvaluator({ client({ stage, input }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: 'option0' }
    if (stage === 'verify') {
      assert.deepEqual(input.quotes, ['SMS before delivery', 'email after delivery'])
      return { verdict: 'contradicted', quote: 'SMS before delivery' }
    }
    return { verdict: 'supported', quote: input.requirement === 'SMS' ? 'SMS before delivery' : 'email after delivery' }
  } })
  const result = await decide({ question, candidates: [alpha], requirements: ['SMS', 'after delivery'] })
  assert.equal(result.status, 'inconclusive')
})

test('a vague goal, unknown facts or an unavailable passage leave the question open', async () => {
  const { decide } = createEvaluator({ client({ stage, input }) {
    if (stage === 'goal') return { goal: input.question === 'Help' ? 'clarify' : 'specific' }
    if (stage === 'screen') return { pick: 'option0' }
    return { quote: '', verdict: 'unknown' }
  } })
  assert.equal((await decide({ question, candidates: [] })).status, 'none')
  assert.equal((await decide({ question: 'Help', candidates: [] })).status, 'inconclusive')
  for (const candidate of [alpha, { ...beta, read: async () => null }]) {
    assert.equal((await decide({ question, candidates: [candidate] })).status, 'inconclusive')
  }
})

test('invalid inputs and provider failures cannot become decisions', async () => {
  assert.throws(() => createEvaluator({ contextTokens: 0 }), RangeError)
  for (const client of [() => ({}), () => ({ goal: 'fake' }), () => { throw new Error('timeout') }]) {
    const { decide } = createEvaluator({ client })
    await assert.rejects(decide({ question, candidates: [alpha] }), /Invalid fm|timeout/)
    await assert.rejects(decide({ question, candidates: [alpha, alpha] }), /unique candidates/)
  }
})

test('two supported requirements yield one choice after an isolated check of their evidence', async () => {
  const calls = []
  const { decide } = createEvaluator({ client({ stage, input }) {
    calls.push(stage)
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: 'option0' }
    if (stage === 'verify') {
      assert.deepEqual(input.quotes, ['SMS', 'after delivery'])
      return { verdict: 'supported', quote: 'after delivery' }
    }
    return { verdict: 'supported', quote: input.requirement }
  } })
  const result = await decide({ question, requirements: ['SMS', 'after delivery'], candidates: [beta] })
  assert.equal(result.choice, beta.id)
  assert.deepEqual(calls, ['goal', 'screen', 'score', 'score', 'verify'])
})

test('a later passage can supply missing evidence within the same source', async () => {
  const { score } = createEvaluator({ client({ input }) {
    if (input.passage.length > 50) return null
    if (input.passage.includes(beta.content)) return { quote: beta.content, verdict: 'supported' }
    return { quote: '', verdict: 'unknown' }
  } })
  const candidate = { id: beta.id, sources: [{ id: 'terms', text: 'Beta has several message options. ' + beta.content }] }
  const { findings } = await score({ candidate, requirements: [question] })
  assert.equal(findings[0].status, 'supported')
  assert.deepEqual(findings[0].evidence, [{ source: 'terms', quote: beta.content, verdict: 'supported' }])
})

test('generation reserves output space and rejects partial objects and overflow', async () => {
  const request = { system: 'Return a view.', prompt: 'Flight details.',
    schema: { type: 'object', required: ['view', 'fields'] } }
  for (const result of [null, [], {}, { view: 'flight' }]) {
    await assert.rejects(generateJson({ ...request, client: () => result }), /Incomplete|exceeds/)
  }
  const expected = { view: 'flight', fields: ['gate'] }
  assert.deepEqual(await generateJson({ ...request, client({ reserve, schema, input }) {
    assert.equal(reserve, 2048)
    assert.equal(input, request.prompt)
    assert.deepEqual(schema.required, request.schema.required)
    return expected
  } }), expected)
})
