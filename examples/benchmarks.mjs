import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const scenario = process.argv[2]
if (!['ui', 'skill'].includes(scenario)) throw new Error('Choose the ui or skill example')
const projectMode = scenario === 'skill' && process.argv.length > 3
const options = {}
const model = process.env.DRYRAG_GENERATION_MODEL
let modelCalls = 0
if (model === 'fm') {
  if (projectMode) throw new Error('FM generation is experimental and limited to the UI and repository test examples')
  const { generateJson } = await import('fm-decisions')
  if (scenario === 'ui') {
    options.generateSpec = ({ system, prompt, schema, request }) => {
      // A structurally valid view can still leave every detail unreachable.
      const children = Object.keys(request.fields)
      const list = schema.properties.elements.properties.view.properties.children
      Object.assign(list, { minItems: children.length, maxItems: children.length, items: { type: 'string', enum: children } })
      modelCalls++
      return generateJson({ system, prompt: prompt + '\nSet elements.view.children to exactly ' + JSON.stringify(children), schema })
    }
  } else {
    const { createLiveSkill } = await import('./live.mjs')
    options.createSkill = createLiveSkill(input => {
      modelCalls++
      return generateJson(input)
    })
  }
} else if (model) {
  const { createLiveGenerator, createLiveSkill } = await import('./live.mjs')
  const { generateJson } = createLiveGenerator({
    model, baseURL: process.env.DRYRAG_GENERATION_BASE_URL,
    apiKey: process.env.DRYRAG_GENERATION_API_KEY, onUsage: () => { modelCalls++ }
  })
  if (projectMode) options.generateJson = generateJson
  else if (scenario === 'ui') options.generateSpec = generateJson
  else options.createSkill = createLiveSkill(generateJson)
}
const judge = process.env.DRYRAG_EXAMPLE_JUDGE
if (judge === 'fm' || judge === 'fm-profile') {
  const { fmJudge } = await import('dryrag/decisions/fm')
  const evaluator = judge === 'fm-profile' ? await import('fm-profile') : await import('fm-decisions')
  options.judge = fmJudge(evaluator)
} else if (judge === 'openai') {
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
  throw new Error('Choose fm, fm-profile, openai, jev or local-intent, or leave DRYRAG_EXAMPLE_JUDGE unset')
}

if (projectMode) {
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: {
    store: { type: 'string', default: '.cache/package-skills' }, scope: { type: 'string', default: 'my-packages' },
    search: { type: 'string' }
  } })
  const { openProjectSkills } = await import('./project-skills.mjs')
  const { library, packages, catalog } = await openProjectSkills({ ...options, repositories: positionals, storeDir: resolve(values.store) })
  const request = { scope: values.scope, kind: 'skill', catalog }
  try {
    const changes = []
    for (const key of packages) {
      const result = await library.resolve({ ...request, key })
      changes.push({ key, status: result.status, action: result.action, reason: result.reason, revision: result.artifact?.revision })
      if (result.status !== 'ready') process.exitCode = 1
    }
    let search
    if (values.search) {
      const found = await library.search({ ...request, intent: values.search })
      const first = found.match ?? found.candidates[0]
      const passage = first?.passages?.[0]
      search = { action: found.action, selected: found.match?.id, question: found.question,
        candidates: found.candidates.map(({ id, revision, description, passages }) => ({ id, revision, description, passages })),
        evidence: passage && { id: first.id, ...passage, text: await library.read(first, passage) } }
    }
    console.log(JSON.stringify({ changes, modelCalls, search }, null, 2))
  } finally { await library.close() }
} else {
  const output = resolve('.cache', 'benchmarks')
  await mkdir(output, { recursive: true })
  options.directory = await mkdtemp(join(output, scenario + '-'))
  const report = scenario === 'ui'
    ? await (await import('./ui.mjs')).runUiBenchmark(options)
    : await (await import('./skill.mjs')).runSkillBenchmark(options)
  console.log(JSON.stringify({ scenario, generator: model ?? 'deterministic', modelCalls,
    judge: judge ?? 'domain fixture', ...report }, null, 2))
}
