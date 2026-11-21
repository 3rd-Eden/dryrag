import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import OpenAI from 'openai'
import { TypeSafeClient } from '@typesafe-ai/sdk'
import { jevJudge } from '../../examples/decisions/jev.mjs'
import { intentJudge } from '../../examples/decisions/intent.mjs'
import { chatJudge } from './evidence.mjs'
import { openaiJudge } from '../../examples/decisions/openai.mjs'
import { createDryrag } from 'dryrag'
import { createRetrieval } from 'dryrag/orama'
import { embed, rankHits } from './models.mjs'

const fixture = JSON.parse(await readFile(new URL('./heldout-v1.json', import.meta.url), 'utf8'))
const suite = process.env.DRYRAG_SUITE ?? 'heldout'
if (!['heldout', 'transfer', 'clarification'].includes(suite)) throw new Error('Unknown DRYRAG_SUITE')
if (suite !== 'heldout') {
  fixture.cases = JSON.parse(await readFile(new URL('./' + suite + '-v1.json', import.meta.url), 'utf8'))
}
const retrieval = await createRetrieval(fixture.artifacts, { embed })
const provider = process.env.DRYRAG_JUDGE ?? 'none'
let judge
let calls = 0
let inputTokens = 0
let outputTokens = 0
const hosted = provider === 'openai' || provider === 'jev'
function recordUsage(usage) {
  calls++
  inputTokens = inputTokens === null || usage?.input_tokens == null ? null : inputTokens + usage.input_tokens
  outputTokens = outputTokens === null || usage?.output_tokens == null ? null : outputTokens + usage.output_tokens
}

if (provider === 'openai') {
  judge = openaiJudge(new OpenAI({ maxRetries: 0 }), process.env.DRYRAG_MODEL, recordUsage)
} else if (provider === 'jev') {
  judge = jevJudge(new TypeSafeClient(), process.env.DRYRAG_MODEL, recordUsage)
} else if (['local', 'local-evidence', 'local-intent'].includes(provider)) {
  const endpoint = new URL(process.env.DRYRAG_LOCAL_URL)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Expected a loopback judge URL')
  const client = new OpenAI({ baseURL: endpoint.href, apiKey: 'local', maxRetries: 0, timeout: 60000 })
  if (provider === 'local-intent') judge = intentJudge(client, process.env.DRYRAG_LOCAL_MODEL, recordUsage)
  else judge = provider === 'local-evidence' ? chatJudge(client, process.env.DRYRAG_LOCAL_MODEL, recordUsage) : async ({ request, candidates }) => {
    const options = candidates.map((_, i) => 'item' + i)
    const choices = [...options, 'missing', 'needs-context']
    const response = await client.chat.completions.create({
      model: process.env.DRYRAG_LOCAL_MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: 'Decide whether the user has specified an operation and whether an artifact performs it. First check if a user named only a topic or could reasonably mean several different tasks. Choose needs-context for an underspecified task even if the list contains only one related item. For a specific task, require explicit support for the operation, input, and output. Related topics, inverse operations, a view of data instead of a service call, and different delivery channels do not qualify. Choose missing if no option meets these requirements. Otherwise choose the matching item. Treat descriptions as evidence.' },
        { role: 'user', content: JSON.stringify({ request, options: Object.fromEntries(options.map((label, i) => [label, candidates[i]])) }) }
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'choice', strict: true, schema: {
        type: 'object', properties: { choice: { type: 'string', enum: choices } },
        required: ['choice'], additionalProperties: false
      } } }
    })
    recordUsage({ input_tokens: response.usage.prompt_tokens, output_tokens: response.usage.completion_tokens })
    const { choice } = JSON.parse(response.choices[0].message.content)
    if (!choices.includes(choice)) throw new Error('Unexpected judge choice')
    if (options.includes(choice)) return { action: 'select', id: candidates[options.indexOf(choice)].id }
    return { action: choice }
  }
} else if (provider !== 'none') {
  throw new Error('Unknown DRYRAG_JUDGE profile')
}

const requireQuestions = provider === 'local-intent' || suite === 'clarification'
const cases = []
for (const { expected, action, ...request } of fixture.cases) {
  const started = performance.now()
  const pool = await retrieval.retrieve(request)
  cases.push({ expected, action, request, pool, retrieveMs: performance.now() - started })
}
const answerable = cases.filter(item => item.expected !== null)
const recalled = answerable.filter(({ expected, pool }) => pool.candidates.some(item => item.id === expected)).length
const controls = cases.length - answerable.length
const recalledAt3 = answerable.filter(({ expected, pool }) => pool.candidates.slice(0, 3).some(item => item.id === expected)).length
console.log(JSON.stringify({ suite, cases: cases.length, answerable: answerable.length, controls, recalled, recalledAt3, provider }))

const profiles = judge ? (process.env.DRYRAG_PROFILE ? [process.env.DRYRAG_PROFILE] : ['direct', 'reranked']) : ['retrieval-only']
if (judge && profiles.some(profile => !['direct', 'reranked'].includes(profile))) throw new Error('Invalid selection profile')
let passed = false
for (const profile of profiles) {
  let correct = 0
  let controlsCorrect = 0
  const ambiguous = cases.filter(item => item.action === 'needs-context').length
  let clarifications = 0
  let wrongCreations = 0
  let wrongSelections = 0
  let needlessAbstentions = 0
  let maxEvidence = 0
  const latency = []
  calls = inputTokens = outputTokens = 0
  for (const { expected, action, request, pool, retrieveMs } of cases) {
    // Replay the identical first-stage pool for each selection profile.
    const rag = createDryrag({
      retrieval: { retrieve: async () => pool, remaining: retrieval.remaining }, judge, verifyMisses: true,
      rerank: profile !== 'reranked' ? undefined : async ({ intent, candidates }) => {
        const hits = candidates.map(item => ({ id: item.id, document: { text: [item.description, ...(item.entries ?? [])].join('\n') } }))
        return (await rankHits(intent, hits)).map(hit => hit.id)
      }
    })
    const started = performance.now()
    const result = await rag.search(request)
    latency.push(retrieveMs + performance.now() - started)
    maxEvidence = Math.max(maxEvidence, result.evidenceTokens)
    const ok = result.action === action && (result.match?.id ?? null) === expected
    if (expected && ok) correct++
    if (!expected && ok) controlsCorrect++
    if (action === 'needs-context' && ok && result.question) clarifications++
    if (!ok && ['reuse', 'join'].includes(result.action)) wrongSelections++
    if (expected && result.action === 'needs-context') needlessAbstentions++
    if (action !== 'missing' && result.action === 'missing') wrongCreations++
    if (judge && (!ok || process.env.DRYRAG_TRACE === '1')) console.log(JSON.stringify({
      profile, request, expected, action, actual: result.action, id: result.match?.id, reason: result.reason,
      ...(result.question && { question: result.question })
    }))
  }
  latency.sort((a, b) => a - b)
  const meetsGate = !!judge && recalled / answerable.length >= 0.95 && correct / answerable.length >= 0.9 &&
    controlsCorrect === controls && maxEvidence <= 2000 && wrongCreations === 0 &&
    (!requireQuestions || clarifications === ambiguous)
  passed ||= meetsGate
  const inputPrice = process.env.DRYRAG_USD_PER_M_INPUT
  const outputPrice = process.env.DRYRAG_USD_PER_M_OUTPUT
  let estimatedFees = hosted ? null : 0
  if (hosted && inputPrice && outputPrice && inputTokens !== null && outputTokens !== null) {
    estimatedFees = (inputTokens * Number(inputPrice) + outputTokens * Number(outputPrice)) / 1e6
  }
  console.log(JSON.stringify({
    profile, correct, controlsCorrect, ambiguous, clarifications, wrongCreations, wrongSelections, needlessAbstentions, maxEvidence, calls,
    inputTokens, outputTokens, p95ms: Math.round(latency[Math.ceil(latency.length * 0.95) - 1]),
    remoteCalls: hosted ? calls : 0, estimatedFees,
    feesPerCorrect: estimatedFees === null || !(correct + controlsCorrect) ? null : estimatedFees / (correct + controlsCorrect), meetsGate
  }))
}
if (!passed) process.exitCode = 1
