import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const scenario = process.argv[2]
if (!['ui', 'skill'].includes(scenario)) throw new Error('Choose the ui or skill example')
const output = resolve('.cache', 'benchmarks')
await mkdir(output, { recursive: true })
const directory = await mkdtemp(join(output, scenario + '-'))
const options = { directory }
const model = process.env.DRYRAG_GENERATION_MODEL
let modelCalls = 0
if (model) {
  const { createLiveGenerator, createLiveSkill } = await import('./live.mjs')
  const { generateJson } = createLiveGenerator({
    model, baseURL: process.env.DRYRAG_GENERATION_BASE_URL,
    apiKey: process.env.DRYRAG_GENERATION_API_KEY, onUsage: () => { modelCalls++ }
  })
  if (scenario === 'ui') options.generateSpec = generateJson
  else options.createSkill = createLiveSkill(generateJson)
}
const judge = process.env.DRYRAG_EXAMPLE_JUDGE
if (judge === 'openai') {
  const { default: OpenAI } = await import('openai')
  const { openaiJudge } = await import('dryrag/decisions/openai')
  options.judge = openaiJudge(new OpenAI(), process.env.DRYRAG_MODEL)
} else if (judge === 'jev') {
  const { TypeSafeClient } = await import('@typesafe-ai/sdk')
  const { jevJudge } = await import('dryrag/decisions/jev')
  options.judge = jevJudge(new TypeSafeClient(), process.env.DRYRAG_MODEL)
} else if (judge === 'local-intent') {
  const { default: OpenAI } = await import('openai')
  const { intentJudge } = await import('dryrag/decisions/intent')
  const endpoint = new URL(process.env.DRYRAG_LOCAL_URL)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Expected a loopback judge URL')
  options.judge = intentJudge(new OpenAI({ baseURL: endpoint.href, apiKey: 'local', maxRetries: 0 }), process.env.DRYRAG_LOCAL_MODEL)
} else if (judge) {
  throw new Error('Choose openai, jev or local-intent, or leave DRYRAG_EXAMPLE_JUDGE unset')
}

const report = scenario === 'ui'
  ? await (await import('./ui.mjs')).runUiBenchmark(options)
  : await (await import('./skill.mjs')).runSkillBenchmark(options)
console.log(JSON.stringify({ scenario, generator: model ?? 'deterministic', modelCalls,
  judge: judge ?? 'domain fixture', ...report }, null, 2))
