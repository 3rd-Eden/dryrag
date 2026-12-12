import { createEvaluator, generateJson } from 'fm-decisions'
import defaults from './profile.json' with { type: 'json' }

const text = { type: 'string' }
const flag = { type: 'boolean' }
const support = { supported: flag }
const fields = {
  vague: { vague: flag }, examples: { group: { ...text, enum: ['A', 'B'] } },
  task: { action: text, target: text, specific: flag },
  binary: { specific: flag }, wideQ: { general: flag },
  direct: support, presentation: support, support, xmlpair: support,
  compete: { overlap: flag }, mismatch: { mismatch: flag },
  grammar: { kind: { ...text, enum: ['heading', 'action'] } },
  channel: { channel: { ...text, enum: ['unspecified', 'email', 'sms', 'push', 'chat', 'post', 'multiple'] } }
}
const channels = {
  sms: /\b(?:sms|text(?:s|ed|ing)?)\b/i,
  email: /\be-?mail(?:s|ed|ing)?\b/i,
  push: /\bpush\b/i,
  chat: /\b(?:chats?|slack)\b/i,
  post: /\b(?:post(?:al)?|paper|physical|mail(?:ed|ing)?)\b/i
}
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const words = s => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu))
const nonempty = s => typeof s === 'string' && s.trim().length > 0
const stop = Symbol('inconclusive')

// Examples form two groups. Their order must not turn a vague request into a positive example.
function groups(pairs) {
  if (!Array.isArray(pairs) || !pairs.length ||
      pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 || !pair.every(nonempty))) {
    throw new TypeError('Expected pairs of general and specific examples')
  }
  return '<A>\n' + pairs.map(([left]) => xml(left)).join('\n') +
    '\n</A>\n<B>\n' + pairs.map(([, right]) => xml(right)).join('\n') + '\n</B>\n'
}

export function createProfile({ profile = defaults, generate = generateJson, confirmChannel = false, onUsage } = {}) {
  const { instructions, examples, purpose, clauses } = structuredClone(profile)
  if (typeof generate !== 'function' || typeof confirmChannel !== 'boolean' || typeof clauses !== 'boolean' ||
      (onUsage !== undefined && typeof onUsage !== 'function') ||
      Object.keys(defaults.instructions).some(key => !nonempty(instructions?.[key]))) {
    throw new TypeError('Expected a complete decision profile and a generation function')
  }
  const general = groups(examples)
  const invocation = groups(purpose)
  const goals = new WeakMap()

  // All source access and comparison state is local to this decision. Only the
  // request-only classification can be shared across pages of the same search.
  async function decide({ question, candidates, signal, session, reference, requirements }) {
    if (!nonempty(question) || !Array.isArray(candidates) || candidates.some(c =>
      !nonempty(c?.id) || !nonempty(c.content) ||
      (c.description !== undefined && (!nonempty(c.description) || !c.content.includes(c.description))) ||
      (c.role !== undefined && !['display', 'operation', 'other'].includes(c.role)) ||
      (c.read !== undefined && typeof c.read !== 'function') || (c.sources !== undefined && c.read)) ||
      new Set(candidates.map(c => c.id)).size !== candidates.length ||
      (reference !== undefined && !nonempty(reference)) || (session !== undefined && (!session || typeof session !== 'object'))) {
      throw new TypeError('Expected a question and unique candidates with content')
    }
    if (requirements !== undefined && (!Array.isArray(requirements) || requirements.length !== 1 || requirements[0] !== question)) {
      throw new TypeError('Use fm-decisions for multiple or separate requirements')
    }
    const uncertain = { status: 'inconclusive', scores: [] }
    const absent = { status: 'none', scores: [] }

    // Only the declared labels and field types can authorize a decision. A
    // provider failure propagates. A refusal or context limit ends the search.
    async function ask(stage, input, properties = fields[stage], external) {
      signal?.throwIfAborted()
      const system = external?.instructions ?? instructions[stage]
      const required = Object.keys(properties)
      const schema = external?.schema ?? { title: 'Result', type: 'object', additionalProperties: false, required, properties }
      const prompt = typeof input === 'string' ? input : JSON.stringify(input)
      let reply
      try {
        reply = await generate({ stage, system, prompt, schema: structuredClone(schema), signal })
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof RangeError && error.message === 'Artifact request exceeds the reserved context') throw stop
        const refused = error?.message === 'Apple Foundation Models declined generation'
        onUsage?.({ stage, refused })
        if (refused) throw stop
        throw error
      }
      onUsage?.({ stage })
      signal?.throwIfAborted()
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) ||
          Object.keys(reply).length !== required.length || required.some(k =>
            !Object.hasOwn(reply, k) || typeof reply[k] !== properties[k].type ||
            (properties[k].enum && !properties[k].enum.includes(reply[k])))) throw Error('Invalid profile reply at ' + stage)
      return reply
    }

    // Classify before the model can borrow an action from a candidate.
    async function hasGoal() {
      const input = { request: question }
      if ((await ask('vague', input)).vague) {
        const query = '<text>' + xml(question) + '</text>'
        if ((await ask('examples', general + query)).group === 'B') {
          if (/^\s*(?:please\s+)?(?:use|open|launch|start|run)\b/i.test(question)) {
            return (await ask('examples', invocation + query)).group === 'B'
          }
          return true
        }
        const { specific, action, target } = await ask('task', input)
        return specific && [action, target].every(span => nonempty(span) && question.includes(span))
      }
      if (/^\s*(what|which|can|could|does|do|is|are)\b/i.test(question) &&
          !(await ask('binary', input)).specific) return !(await ask('wideQ', { question })).general
      return true
    }

    // Bind each temporary letter to exactly one supplied option. An input
    // containing closing tags must not introduce another option or request.
    async function nominate(contents) {
      if (contents.length > 26) throw stop
      const keys = contents.map((_, i) => String.fromCharCode(65 + i))
      const input = '<options>\n' + contents.map((content, i) =>
        '<option id="' + keys[i] + '">' + xml(content) + '</option>').join('\n') +
        '\n</options>\n<request>' + xml(question) + '</request>'
      const { pick } = await ask('pick', input, { pick: { ...text, enum: [...keys, 'absent', 'unclear'] } })
      if (pick === 'unclear') throw stop
      return pick === 'absent' ? -1 : keys.indexOf(pick)
    }

    // A summary cannot prove or rule out a separately supplied source.
    // The short profile cannot resolve conflicts across multiple passages.
    async function sourceOf(option) {
      if (!option.read && option.sources === undefined) return { id: 'content', text: option.content }
      const sources = option.read ? await option.read() : option.sources
      signal?.throwIfAborted()
      if (!Array.isArray(sources) || sources.length !== 1 ||
          !nonempty(sources[0]?.id) || !nonempty(sources[0].text)) throw stop
      return sources[0]
    }

    // A negative score can remove a candidate only if the scorer verifies
    // an exact contradiction in both renderings of the original source.
    async function contradicted(id, content) {
      for (const useXML of [false, true]) {
        const evaluator = createEvaluator({
          client({ instructions, input, schema }) {
            const prompt = useXML
              ? '<input>\n<requirement>' + xml(input.requirement) + '</requirement>\n<passage>' +
                xml(input.passage) + '</passage>\n</input>'
              : input
            return ask(useXML ? 'scoreXML' : 'scoreJSON', prompt, schema.properties, { instructions, schema })
          }
        })
        const { findings: [finding] } = await evaluator.score({ candidate: { id, content }, requirements: [question], signal })
        if (finding.incomplete) throw stop
        if (finding.status !== 'contradicted') return false
      }
      return true
    }

    // Recheck target and delivery when ranking or support disagrees. Keep
    // headings with their explanation, but do not merge separate operations.
    async function supports(option, content, recovered) {
      const display = option.role === 'display'
      const separate = option.read || option.sources !== undefined
      const pair = { request: question, documentation: content }
      const check = display && !recovered
        ? await ask('presentation', { request: question, component: content })
        : await ask('direct', pair)
      if (!check.supported) {
        if (recovered) return false
        if (display) {
          if (!(await ask('direct', pair)).supported) return false
        } else if ((await ask('mismatch', { capability: content, request: question })).mismatch) return false
      }
      if (!display && (candidates[0].id !== option.id || (!check.supported && !separate))) {
        const input = '<capability>' + xml(content) + '</capability>\n<request>' + xml(question) + '</request>'
        if (!(await ask('xmlpair', input)).supported) return false
      }
      if (display || option.role === 'other' || separate) return true
      const description = option.description ?? content
      const sentences = description.split(/(?<=[.!?])\s+/u)
      if ((!check.supported || sentences.length > 1) && await contradicted(option.id, description)) return false
      if (clauses && sentences.length > 1 &&
          (await ask('grammar', { sentence: sentences[0] })).kind === 'action') {
        const index = await nominate(sentences)
        if (index < 0) return false
        const input = '<capability>' + xml(sentences[index]) + '</capability>\n<request>' + xml(question) + '</request>'
        if (!(await ask('xmlpair', input)).supported) return false
      }
      return true
    }

    try {
      signal?.throwIfAborted()
      const cached = session && goals.get(session)
      const clear = cached?.question === question ? cached.clear : await hasGoal()
      if (session) goals.set(session, { question, clear })
      if (!clear) return uncertain
      const pool = [...candidates]
      while (pool.length) {
        const contents = pool.map(o => o.content)
        let index = await nominate(contents)
        if (reference !== undefined) {
          // A second plausible target prevents selection of the first one.
          if (pool.some(o => o.read || o.sources !== undefined)) return uncertain
          if (index < 0) return absent
          const same = await ask('compete', { request: question, chosen: reference, alternatives: [contents[index]] })
          if (same.overlap) return uncertain
          const other = await ask('direct', { request: question, documentation: contents[index] })
          return other.supported ? uncertain : absent
        }

        let recovered = false
        if (index < 0) {
          for (const option of pool) {
            if (!option.read && option.sources === undefined) continue
            const source = await sourceOf(option)
            if (await nominate([source.text]) >= 0 && await supports(option, source.text, false)) return uncertain
          }
          // Shared words can trigger review, never selection by themselves.
          if (pool.length !== candidates.length || pool[0].read || pool[0].sources !== undefined ||
              words(question).intersection(words(contents[0])).size < 3) return absent
          if (!(await ask('support', { request: question, record: contents[0] })).supported) return absent
          index = 0
          recovered = true
        }
        const [option] = pool.splice(index, 1)
        const source = await sourceOf(option)
        if ((option.read || option.sources !== undefined) && await nominate([source.text]) < 0) continue
        if (!await supports(option, source.text, recovered)) {
          if (recovered) return absent
          continue
        }

        // A phone does not imply SMS. Both channel labels need literal
        // support. A conflict can only request clarification.
        if (confirmChannel && Object.values(channels).some(term => term.test(question))) {
          const requested = (await ask('channel', { text: question })).channel
          const offered = (await ask('channel', { text: source.text })).channel
          if (requested !== offered && channels[requested]?.test(question) && channels[offered]?.test(source.text)) {
            return uncertain
          }
        }
        const evidence = [{ source: source.id, quote: source.text, verdict: 'supported' }]
        return { status: 'selected', choice: option.id,
          scores: [{ id: option.id, findings: [{ requirement: question, status: 'supported', evidence }] }] }
      }
      return absent
    } catch (error) {
      if (error === stop) return uncertain
      throw error
    }
  }

  return { decide }
}

export const { decide } = createProfile()
