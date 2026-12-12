import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { artifactSummary } from '../../src/summary.js'
import { intentJudge } from '../../examples/decisions/intent.mjs'
import { chatJudge } from './evidence.mjs'
import { openaiJudge } from '../../examples/decisions/openai.mjs'
import { createDryrag } from 'dryrag'
import { createRetrieval } from 'dryrag/orama'
import { embed, rankHits } from './models.mjs'

const deployment = process.env.DRYRAG_FIXTURE
const suite = process.env.DRYRAG_SUITE ?? (deployment ? 'deployment' : 'heldout')
if (!['heldout', 'transfer', 'clarification', 'workflows', 'deployment'].includes(suite)) throw new Error('Unknown DRYRAG_SUITE')
if (Boolean(deployment) !== (suite === 'deployment')) throw new Error('Use DRYRAG_FIXTURE with the deployment suite')
const root = new URL('./', import.meta.url)
const corpusPath = deployment || new URL(suite === 'workflows' ? 'workflows-v1.json' : 'heldout-v1.json', root)
const input = JSON.parse(await readFile(corpusPath, 'utf8'))
if (suite === 'transfer' || suite === 'clarification') {
  input.cases = JSON.parse(await readFile(new URL(suite + '-v1.json', root), 'utf8'))
} else if (suite === 'workflows') {
  input.cases.push(...JSON.parse(await readFile(new URL('workflow-followup-v1.json', root), 'utf8')))
}
const fixture = z.object({
  artifacts: z.array(artifactSummary.extend({ files: z.record(z.string(), z.string()).optional() })),
  cases: z.array(z.strictObject({
    scope: z.string().min(1), intent: z.string().min(1).optional(), key: z.string().min(1).optional(),
    kind: z.string().optional(), catalog: z.string().optional(),
    expected: z.string().min(1).nullable(), action: z.enum(['reuse', 'join', 'needs-context', 'missing']),
    requiresPassage: z.string().min(1).optional()
  }).refine(row => Boolean(row.intent || row.key) &&
    (['reuse', 'join'].includes(row.action) === Boolean(row.expected)) &&
    (!row.requiresPassage || Boolean(row.expected)), 'Invalid labeled request')).min(1)
}).parse(input)
for (const record of fixture.artifacts) {
  for (const pointer of record.passages ?? []) {
    const file = record.files?.[pointer.file]
    if (typeof file !== 'string' || pointer.span[1] > file.length ||
        !file.slice(...pointer.span).includes(pointer.label)) throw new Error('Invalid fixture passage in ' + record.id)
  }
}
const retrieval = await createRetrieval(fixture.artifacts, { embed })
const provider = process.env.DRYRAG_JUDGE ?? 'none'
let judge
let calls = 0
let refusals = 0
let inputTokens = 0
let outputTokens = 0
const hosted = provider === 'openai' || provider === 'jev'
const apple = provider === 'fm' || provider === 'fm-profile'
function recordUsage(usage) {
  calls++
  if (usage?.refused) refusals++
  inputTokens = inputTokens === null || usage?.input_tokens == null ? null : inputTokens + usage.input_tokens
  outputTokens = outputTokens === null || usage?.output_tokens == null ? null : outputTokens + usage.output_tokens
}

if (apple) {
  const { fmJudge } = await import('dryrag/decisions/fm')
  const create = provider === 'fm-profile'
    ? (await import('fm-profile')).createProfile
    : (await import('fm-decisions')).createEvaluator
  judge = fmJudge(create({ onUsage: recordUsage }))
} else if (provider === 'openai') {
  const { default: OpenAI } = await import('openai')
  judge = openaiJudge(new OpenAI({ maxRetries: 0 }), process.env.DRYRAG_MODEL, recordUsage)
} else if (provider === 'jev') {
  const [{ TypeSafeClient }, { jevJudge }] = await Promise.all([
    import('@typesafe-ai/sdk'), import('../../examples/decisions/jev.mjs')
  ])
  judge = jevJudge(new TypeSafeClient(), process.env.DRYRAG_MODEL, recordUsage)
} else if (['local', 'local-evidence', 'local-intent'].includes(provider)) {
  const endpoint = new URL(process.env.DRYRAG_LOCAL_URL)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Expected a loopback judge URL')
  const { default: OpenAI } = await import('openai')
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
    recordUsage({ input_tokens: response.usage?.prompt_tokens, output_tokens: response.usage?.completion_tokens })
    const { choice } = JSON.parse(response.choices[0].message.content)
    if (!choices.includes(choice)) throw new Error('Unexpected judge choice')
    if (options.includes(choice)) return { action: 'select', id: candidates[options.indexOf(choice)].id }
    return { action: choice }
  }
} else if (provider !== 'none') {
  throw new Error('Unknown DRYRAG_JUDGE profile')
}

const requireQuestions = apple || provider === 'openai' || provider === 'local-intent' || suite === 'clarification'
const cases = []
for (const { expected, action, requiresPassage, ...request } of fixture.cases) {
  if (expected) {
    const record = fixture.artifacts.find(item => item.id === expected && item.scope === request.scope)
    if (!record || (requiresPassage && !record.passages?.some(pointer => pointer.label === requiresPassage))) {
      throw new Error('Unknown expected artifact or passage: ' + expected)
    }
  }
  const started = performance.now()
  const pool = await retrieval.retrieve(request)
  cases.push({ expected, action, requiresPassage, request, pool, retrieveMs: performance.now() - started })
}
const answerable = cases.filter(item => item.expected !== null)
const protectedMatches = new Set()
if (process.env.DRYRAG_PRESERVE_MATCHES === '1' && ['heldout', 'transfer', 'clarification'].includes(suite)) {
  const baseline = await readFile(new URL('clarification-results.tsv', root), 'utf8')
  const rows = baseline.trimEnd().split('\n').slice(1).map(line => line.split('\t')).filter(row => row[0] === suite)
  if (rows.length !== cases.length) throw new Error('The baseline and fixture case counts differ')
  for (const [index, [, number, action, id, , , actual, selected]] of rows.entries()) {
    const item = cases[index]
    if (Number(number) !== index + 1 || action !== item.action || id !== (item.expected ?? '-')) {
      throw new Error('Baseline differs from fixture at case ' + number)
    }
    if (item.expected && actual === action && selected === id) protectedMatches.add(item)
  }
}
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
  let providerErrors = 0
  let wrongCreations = 0
  let wrongSelections = 0
  let needlessAbstentions = 0
  let maxEvidence = 0
  const latency = []
  calls = refusals = inputTokens = outputTokens = 0
  let verifiedPassages = 0
  let lostMatches = 0
  const requiredPassages = cases.filter(item => item.requiresPassage).length
  for (const item of cases) {
    const { expected, action, requiresPassage, request, pool, retrieveMs } = item
    const priorRefusals = refusals
    let inspected = false
    const expectedRecord = requiresPassage && fixture.artifacts.find(item => item.scope === request.scope && item.id === expected)
    const requiredPointers = expectedRecord?.passages?.filter(pointer => pointer.label === requiresPassage)
    // Replay the identical first-stage pool for each selection profile.
    const rag = createDryrag({
      retrieval: {
        retrieve: query => query.intent === request.intent ? pool : retrieval.retrieve(query),
        remaining: retrieval.remaining
      },
      judge: !judge || !requiresPassage ? judge : context => judge({ ...context, async inspect(pointer) {
        const excerpt = await context.inspect(pointer)
        if (excerpt !== null && pointer.id === expected && requiredPointers.some(p =>
          p.file === pointer.file && p.span[0] === pointer.span[0] && p.span[1] === pointer.span[1])) inspected = true
        return excerpt
      } }),
      verifyMisses: true,
      readExcerpt(candidate, { file, span }) {
        const item = fixture.artifacts.find(record => record.scope === candidate.scope &&
          record.id === candidate.id && record.revision === candidate.revision)
        const pointer = item?.passages?.find(p => p.file === file && p.span[0] === span[0] && p.span[1] === span[1])
        if (!pointer) return null
        return item.files[file].slice(...span)
      },
      rerank: profile !== 'reranked' ? undefined : async ({ intent, candidates }) => {
        const hits = candidates.map(item => ({ id: item.id, document: { text: [item.description, ...(item.entries ?? [])].join('\n') } }))
        return (await rankHits(intent, hits)).map(hit => hit.id)
      }
    })
    const started = performance.now()
    let result
    try {
      result = await rag.search(request)
    } catch (error) {
      if (!apple) throw error
      // Count this case as a failure. Never turn a failed inference into a miss.
      providerErrors++
      result = { action: 'error', reason: error.stderr?.trim().split('\n')[0].slice(0, 180) ||
        error.code || error.name, evidenceTokens: 0 }
    }
    latency.push(retrieveMs + performance.now() - started)
    maxEvidence = Math.max(maxEvidence, result.evidenceTokens)
    const ok = result.action === action && (result.match?.id ?? null) === expected
    if (!ok && protectedMatches.has(item)) lostMatches++
    if (requiresPassage && ok && inspected) verifiedPassages++
    if (expected && ok) correct++
    if (!expected && ok) controlsCorrect++
    if (action === 'needs-context' && ok && result.question) clarifications++
    if (!ok && ['reuse', 'join'].includes(result.action)) wrongSelections++
    if (expected && result.action === 'needs-context') needlessAbstentions++
    if (action !== 'missing' && result.action === 'missing') wrongCreations++
    if (judge && (!ok || (requiresPassage && !inspected) || process.env.DRYRAG_TRACE === '1')) console.log(JSON.stringify({
      suite, profile, request, expected, action, ...(requiresPassage && { requiresPassage, inspected }), actual: result.action, id: result.match?.id, reason: result.reason,
      ...(refusals > priorRefusals && { refused: true }), ...(result.question && { question: result.question })
    }))
  }
  latency.sort((a, b) => a - b)
  const meetsGate = !!judge && !providerErrors && recalled >= answerable.length * 0.95 && correct >= answerable.length * 0.9 &&
    lostMatches === 0 && verifiedPassages === requiredPassages &&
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
    suite, profile, ...(apple && { providerErrors, refusals }), correct, controlsCorrect, ambiguous, clarifications, requiredPassages, verifiedPassages,
    protectedMatches: protectedMatches.size, lostMatches, wrongCreations, wrongSelections, needlessAbstentions, maxEvidence, calls,
    inputTokens, outputTokens, p95ms: Math.round(latency[Math.ceil(latency.length * 0.95) - 1]),
    remoteCalls: hosted ? calls : 0, estimatedFees,
    feesPerCorrect: estimatedFees === null || !(correct + controlsCorrect) ? null : estimatedFees / (correct + controlsCorrect), meetsGate
  }))
}
if (!passed) process.exitCode = 1
