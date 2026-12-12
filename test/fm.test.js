import test from 'node:test'
import assert from 'node:assert/strict'
import { createDryrag } from 'dryrag'
import { fmJudge, fmPlugin } from 'dryrag/decisions/fm'
import { createEvaluator } from 'fm-decisions'
import { createProfile } from 'fm-profile'

const request = { scope: 'team', intent: 'Compare saved UI images.' }
const pointer = { label: 'npm run visuals', file: 'tasks.md', span: [0, 15] }
const skill = { id: 'testing', scope: 'team', kind: 'skill', revision: 'r1',
  description: 'Repository tests', passages: [pointer] }
const retrieval = { retrieve: () => ({ candidates: [skill], eligibleCount: 1 }) }
const excerpt = 'npm run visuals'
const evaluator = createEvaluator({ client({ stage, input }) {
  if (stage === 'goal') return { goal: 'specific' }
  if (stage === 'screen') return { pick: 'option0' }
  assert.equal(input.passage, skill.description + '\n' + excerpt)
  return { verdict: 'supported', quote: excerpt }
} })

test('FM inspects the pinned source through both direct and Avvio entry points', async t => {
  for (const options of [{ judge: fmJudge(evaluator) }, { plugins: async host => { host.use(fmPlugin, { evaluator }) } }]) {
    const library = await createDryrag({ retrieval, ...options, readExcerpt(candidate, location) {
      assert.equal(candidate.revision, 'r1')
      assert.deepEqual(location, { file: pointer.file, span: pointer.span })
      return excerpt
    } })
    if (library.close) t.after(() => library.close())
    const result = await library.search(request)
    assert.equal(result.action, 'reuse')
    assert.equal(result.evidence, excerpt)
  }
})

test('an inaccessible passage or exhausted budget cannot turn into generation', async () => {
  for (const options of [{}, { readExcerpt: () => null }, { readExcerpt: () => 'x'.repeat(500), evidenceTokens: 110 }]) {
    const library = createDryrag({ retrieval, judge: fmJudge(evaluator), ...options })
    assert.equal((await library.search(request)).action, 'needs-context')
  }
})

test('a rejected batch with incomplete catalog coverage needs context', async () => {
  const judge = fmJudge({ decide: async () => ({ status: 'none' }) })
  for (const eligibleCount of [1, 2]) {
    const library = createDryrag({ judge, retrieval: { retrieve: () => ({ candidates: [skill], eligibleCount }) } })
    assert.equal((await library.search(request)).action, eligibleCount === 1 ? 'missing' : 'needs-context')
  }
})

test('a pending match may join work without reading a published passage', async () => {
  const pending = { ...skill, state: 'pending' }
  const judge = fmJudge(createEvaluator({ client({ stage, input }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: 'option0' }
    return { verdict: 'supported', quote: input.passage }
  } }))
  const library = createDryrag({ judge, readExcerpt: assert.fail,
    retrieval: { retrieve: () => ({ candidates: [pending], eligibleCount: 1 }) } })
  assert.equal((await library.search(request)).action, 'join')
})

test('exact keys bypass FM and unknown choices cannot escape the shortlist', async () => {
  const judge = fmJudge({ decide: async () => ({ status: 'selected', choice: 'other' }) })
  const exact = createDryrag({ judge, retrieval: { retrieve: () => ({ ...retrieval.retrieve(), exact: true }) } })
  assert.equal((await exact.search({ scope: 'team', key: skill.id })).action, 'reuse')
  await assert.rejects(createDryrag({ retrieval, judge }).search(request), /Invalid FM selection/)
  assert.throws(() => fmJudge({}), /evaluator/)
})

test('a stale passage reference cannot carry support over to the next revision', async () => {
  let pinned
  const library = createDryrag({ retrieval, judge: fmJudge(evaluator),
    readExcerpt(candidate) {
      pinned = candidate.revision
      return candidate.revision === 'r2' ? excerpt : null
    }
  })
  assert.equal((await library.search(request)).action, 'needs-context')
  assert.equal(pinned, 'r1')
})

test('an unresolved catalog conflict does not select a target', async () => {
  const ui = { ...skill, kind: 'ui', catalog: 'web' }
  const alternatives = [ui, { ...ui, id: 'kiosk-tests', catalog: 'kiosk' }]
  const library = createDryrag({
    retrieval: { retrieve: () => ({ candidates: alternatives, eligibleCount: 2 }) },
    judge: fmJudge(createEvaluator({ client({ stage, input }) {
      if (stage === 'goal') return { goal: 'specific' }
      if (stage === 'screen') return { pick: input.options.option1 ? 'multiple' : 'option0' }
      return { verdict: 'supported', quote: ui.description }
    } }))
  })
  const result = await library.search(request)
  assert.equal(result.action, 'needs-context')
  assert.ok(result.question)
})

test('a summary miss still checks the pinned skill documentation', async () => {
  const judge = fmJudge(createEvaluator({ client({ stage }) {
    if (stage === 'goal') return { goal: 'specific' }
    if (stage === 'screen') return { pick: 'none' }
    return { verdict: 'supported', quote: excerpt }
  } }))
  const library = createDryrag({ retrieval, judge, readExcerpt: () => excerpt })
  assert.equal((await library.search(request)).action, 'reuse')
})

test('an injected evaluator cannot bypass revision checks with a fabricated citation', async () => {
  const judge = fmJudge({ async decide({ candidates }) {
    await candidates[0].read()
    return { status: 'selected', choice: skill.id, scores: [{ id: skill.id, findings: [{
      status: 'supported', evidence: [{ source: 'other revision', quote: excerpt, verdict: 'supported' }]
    }] }] }
  } })
  const library = createDryrag({ retrieval, judge, readExcerpt: () => excerpt })
  assert.equal((await library.search(request)).action, 'needs-context')
})

test('a preferred target does not hide a second compatible catalog', async () => {
  const ui = { ...skill, kind: 'ui', catalog: 'web' }
  const alternatives = [ui, { ...ui, id: 'terminal', catalog: 'kiosk' }]
  const library = createDryrag({
    retrieval: { retrieve: () => ({ candidates: alternatives, eligibleCount: 2 }) },
    judge: fmJudge(createEvaluator({ client({ stage }) {
      if (stage === 'goal') return { goal: 'specific' }
      if (stage === 'screen') return { pick: 'option0' }
      return { verdict: 'supported', quote: ui.description }
    } }))
  })
  const result = await library.search(request)
  assert.equal(result.action, 'needs-context')
  assert.match(result.question, /catalog/)
})

test('the profile requires current source evidence after nominating a skill', async () => {
  const judge = fmJudge(createProfile({ generate({ stage, prompt }) {
    if (stage === 'vague') return { vague: false }
    if (stage === 'pick') return { pick: 'A' }
    assert.equal(stage, 'direct')
    assert.equal(JSON.parse(prompt).documentation, skill.description + '\n' + excerpt)
    return { supported: true }
  } }))
  const options = { retrieval, judge, readExcerpt: item => item.revision === 'r1' ? excerpt : null }
  const reuse = await createDryrag(options).search(request)
  assert.equal(reuse.action, 'reuse')
  assert.equal(reuse.evidence, skill.description + '\n' + excerpt)
  for (const readExcerpt of [undefined, () => null]) {
    const result = await createDryrag({ ...options, readExcerpt }).search(request)
    assert.equal(result.action, 'needs-context')
  }
})

test('the profile checks other catalogs separately and reuses only the request classification', async () => {
  const view = { ...skill, kind: 'ui', catalog: 'web' }
  const candidates = [view, { ...view, id: 'terminal', catalog: 'kiosk' }]
  for (const overlap of [true, false]) {
    const calls = []
    const judge = fmJudge(createProfile({ generate({ stage, prompt }) {
      calls.push(stage)
      if (stage === 'compete') {
        const { chosen, alternatives } = JSON.parse(prompt)
        assert.match(chosen, /web/)
        assert.match(alternatives[0], /kiosk/)
        return { overlap }
      }
      return { vague: { vague: false }, pick: { pick: 'A' },
        presentation: { supported: true }, direct: { supported: false } }[stage]
    } }))
    const library = createDryrag({ retrieval: { retrieve: () => ({ candidates, eligibleCount: 2 }) }, judge })
    const result = await library.search(request)
    assert.equal(result.action, overlap ? 'needs-context' : 'reuse')
    assert.deepEqual(calls, ['vague', 'pick', 'presentation', 'pick', 'compete', ...(overlap ? [] : ['direct'])])
  }
})

test('the profile keeps a refusal on the last page from starting generation', async () => {
  const calls = []
  const judge = fmJudge(createProfile({ generate({ stage, prompt }) {
    calls.push(stage)
    if (stage === 'vague') return { vague: false }
    if (prompt.includes('second guide')) throw new Error('Apple Foundation Models declined generation')
    return { pick: 'absent' }
  } }))
  const first = { ...skill, passages: undefined }
  const library = createDryrag({ judge, verifyMisses: true, retrieval: {
    retrieve: () => ({ candidates: [first], eligibleCount: 2 }),
    remaining: () => [{ ...first, id: 'later', description: 'second guide' }]
  } })
  assert.equal((await library.search(request)).action, 'needs-context')
  assert.deepEqual(calls, ['vague', 'pick', 'pick'])
})
