/**
 * Compare short capability descriptions with Apple's on-device model.
 * The model proposes a label. The caller owns identity, access to the
 * source revision and the decision to act on a match.
 *
 * @module fm-profile
 * @see [Experiments and limitations](./RESEARCH.md)
 * @see [Prompts and examples](./profile.json)
 * @see {@link https://developer.apple.com/documentation/foundationmodels/prompting-an-on-device-foundation-model|Apple's prompting guide}
 */

import { createEvaluator, generateJson } from 'fm-decisions'
import defaults from './profile.json' with { type: 'json' }

/**
 * @typedef {object} Profile
 * @property {string} [$schema] Optional editor metadata. It is never sent to the model.
 * @property {Object.<string, string>} instructions Complete set of stage prompts from profile.json.
 * @property {string[][]} examples Pairs of general and specific requests, in that order.
 * @property {string[][]} purpose Pairs that distinguish opening a tool from using it for a task.
 * @property {boolean} clauses Check independent actions in an operation separately.
 * @see [Field descriptions](./profile.schema.json)
 */

/**
 * @typedef {object} Source
 * @property {string} id Stable identity of the source at the revision under review.
 * @property {string} text Original text available to the verifier, including any qualifiers.
 */

/**
 * @typedef {object} Candidate
 * @property {string} id Unique identifier in this list. The prompt uses a temporary letter.
 * @property {string} content Short description for ranking. Also the evidence if no source is supplied.
 * @property {string} [description] Verbatim part of content to check without catalog metadata.
 * @property {'operation'|'display'|'other'} [role='operation'] Use display for interfaces.
 *   Other records skip the operation-specific checks for separate sentences.
 * @property {Source[]} [sources] One source at the same revision. Mutually exclusive with read.
 * @property {function(): (Source[]|null|Promise<Source[]|null>)} [read] Load that source on demand.
 *   Return null if unavailable. The evaluator may read even after rejecting a summary.
 */

/**
 * @typedef {object} DecisionRequest
 * @property {string} question One nonempty request in the user's own words.
 * @property {Candidate[]} candidates Up to 26 options in retrieval order, strongest match first.
 * @property {AbortSignal} [signal] Cancel model calls and stop between checks.
 * @property {object} [session] Reuse this object only across pages of one search. The cache
 *   holds the last question and its intent classification. Each page supplies its own evidence.
 * @property {string} [reference] Content of a previous choice. Check only for competing
 *   alternatives. This mode returns none or inconclusive and cannot select a new target.
 * @property {string[]} [requirements] If supplied, must contain only the original question.
 *   Use fm-decisions for separate requirements.
 */

/**
 * @typedef {object} Evidence
 * @property {string} source Source ID, or "content" for a self-contained option.
 * @property {string} quote Full checked source text copied by the host.
 * @property {'supported'} verdict The model judged this source sufficient.
 */

/**
 * @typedef {object} Score
 * @property {string} id Original candidate ID.
 * @property {Array<{requirement: string, status: 'supported', evidence: Evidence[]}>} findings
 *   One finding for the original question. The score records the source of the decision.
 */

/**
 * Only a selected result carries a choice and one score. Both other results
 * have empty scores. Only the caller knows whether the list was exhaustive.
 * @typedef {({status: 'selected', choice: string, scores: Score[]}|{status: 'none'|'inconclusive', scores: never[]})} Decision
 */

/**
 * @typedef {'vague'|'examples'|'task'|'binary'|'wideQ'|'pick'|'presentation'|'direct'|'mismatch'|'support'|'compete'|'xmlpair'|'grammar'|'scoreJSON'|'scoreXML'|'channel'} Stage
 */

/**
 * @typedef {object} Field
 * @property {string} type JSON primitive type, either string or boolean.
 * @property {Array<string|boolean>} [enum] Allowed field values. The profile constrains string labels.
 */

/**
 * @typedef {object} ReplySchema
 * @property {string} title Name supplied to the model client.
 * @property {'object'} type The model must reply with a JSON object.
 * @property {Object.<string, Field>} properties Fields for this stage.
 * @property {string[]} required All keys of properties.
 * @property {false} additionalProperties Reject unexpected keys.
 */

/**
 * @typedef {object} Generation
 * @property {Stage} stage Check being performed. The two score stages use the fm-decisions prompt.
 * @property {string} system Trusted instructions for this call.
 * @property {string} prompt Serialized JSON or escaped XML containing the data to compare.
 * @property {ReplySchema} schema Constraints for this call, including any temporary labels.
 * @property {AbortSignal} [signal] Cancellation signal from the decision request.
 */

/**
 * Run one independent model call. Do not retain earlier options in chat history.
 * @callback Generate
 * @param {Generation} request Instructions, data and output constraints for one check.
 * @returns {Object.<string, string|boolean>|Promise<Object.<string, string|boolean>>} Parsed JSON with exactly the requested fields.
 * @throws {Error} Reject on a provider failure. Never invent a negative match on failure.
 */

/**
 * @callback OnUsage
 * @param {object} event Model call. A context check that stops before generation does not count.
 * @param {Stage} event.stage Check that invoked the model.
 * @param {boolean} [event.refused] True for a recognized model refusal.
 * @returns {void}
 */

const text = { type: 'string' }
const flag = { type: 'boolean' }
const support = { supported: flag }

/**
 * Fixed response fields for each check. Only pick depends on the current
 * list. The scorer supplies its own schema. Keep these constraints outside
 * the editable prompts so a prompt change cannot widen the set of replies.
 * @type {Object.<string, Object.<string, Field>>}
 * @see [Schema comparisons](./RESEARCH.md#intent)
 */
const fields = {
  vague: { vague: flag }, examples: { group: { ...text, enum: ['A', 'B'] } },
  task: { action: text, target: text, specific: flag },
  binary: { specific: flag }, wideQ: { general: flag },
  direct: support, presentation: support, support, xmlpair: support,
  compete: { overlap: flag }, mismatch: { mismatch: flag },
  grammar: { kind: { ...text, enum: ['heading', 'action'] } },
  channel: { channel: { ...text, enum: ['unspecified', 'email', 'sms', 'push', 'chat', 'post', 'multiple'] } }
}

/**
 * English terms that can corroborate an explicit delivery channel. A phone
 * alone does not establish SMS. Multiple and unspecified have no anchors.
 * @see [Delivery channels](./RESEARCH.md#delivery)
 */
const channels = {
  sms: /\b(?:sms|text(?:s|ed|ing)?)\b/i,
  email: /\be-?mail(?:s|ed|ing)?\b/i,
  push: /\bpush\b/i,
  chat: /\b(?:chats?|slack)\b/i,
  post: /\b(?:post(?:al)?|paper|physical|mail(?:ed|ing)?)\b/i
}

/**
 * Escape text nodes so user input cannot close an option or add a new one.
 * Attribute values come only from the temporary alphabet in nominate.
 * @param {string} value Untrusted request, example or record.
 * @returns {string} Text for an XML element.
 */
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/**
 * Count distinct terms of at least four characters for the first-result review.
 * @param {string} s Request or top-ranked summary.
 * @returns {Set<string>} Lowercase words used only to trigger a second check.
 */
const words = s => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu))

/**
 * Reject empty identifiers, source text and spans before using them as evidence.
 * @param {unknown} s Candidate field or model span to check.
 * @returns {boolean} Whether the value is a string with a non-whitespace character.
 */
const nonempty = s => typeof s === 'string' && s.trim().length > 0

/**
 * Private exit for insufficient evidence. Only decide translates this
 * sentinel to inconclusive. Unrelated provider and read errors propagate.
 */
const stop = Symbol('inconclusive')

/**
 * Keep the example order consistent with the A/B labels in the output schema.
 * A names a general need and B supplies a concrete outcome.
 * @param {string[][]} pairs Nonempty list of [general, specific] examples.
 * @returns {string} Two escaped XML groups, ready for the request to follow.
 * @throws {TypeError} If any example is empty or lacks its counterpart.
 * @see [Intent classification](./RESEARCH.md#intent)
 */
function groups(pairs) {
  if (!Array.isArray(pairs) || !pairs.length ||
      pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 || !pair.every(nonempty))) {
    throw new TypeError('Expected pairs of general and specific examples')
  }
  return '<A>\n' + pairs.map(([left]) => xml(left)).join('\n') +
    '\n</A>\n<B>\n' + pairs.map(([, right]) => xml(right)).join('\n') + '\n</B>\n'
}

/**
 * Create an evaluator with a private copy of the prompts and examples.
 * The default client runs the local system model once per check. Hosts can
 * supply their own structured generator without changing the decision rules.
 *
 * @param {object} [options] Settings for this evaluator.
 * @param {Profile} [options.profile] Complete trusted profile. Defaults to profile.json.
 * @param {Generate} [options.generate] Defaults to generateJson from fm-decisions.
 * @param {boolean} [options.confirmChannel=false] Spend two more calls on a possible
 *   delivery channel. A grounded conflict can only change a choice to inconclusive.
 * @param {OnUsage} [options.onUsage] Synchronous observer for each model call.
 * @returns {{decide: function(DecisionRequest): Promise<Decision>}} A reusable evaluator.
 * @throws {TypeError} If required prompts, example pairs or options are invalid.
 * @example
 * import { createProfile } from 'fm-profile'
 * const { decide } = createProfile({ confirmChannel: true })
 * const result = await decide({
 *   question: 'Email a copy of the receipt to the customer.',
 *   candidates: [{ id: 'send', content: 'Email the customer a copy of the receipt.' }]
 * })
 * if (result.status === 'selected') console.log(result.choice)
 * @see [Delivery channel experiment](./RESEARCH.md#delivery)
 */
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

  /**
   * Check intent before exposing any candidate text. Keep reads, nominations
   * and source comparisons local to this list, even when the session is shared.
   *
   * @param {DecisionRequest} request One question and its ranked options.
   * @returns {Promise<Decision>} A source-backed selection, a rejection of the
   *   supplied list or a request for clarification.
   * @throws {TypeError} If the question, candidates or requirements are invalid.
   * @throws {Error} If a read, generation or reply check fails, or the caller cancels.
   */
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
    /** @type {Decision} */
    const uncertain = { status: 'inconclusive', scores: [] }
    /** @type {Decision} */
    const absent = { status: 'none', scores: [] }

    /**
     * Run one check and enforce its exact keys, primitive types and label set.
     * Map the client's refusal and context errors to the private stop sentinel.
     * An unavailable model or a malformed reply must never count as a miss.
     *
     * @param {Stage} stage Selects the prompt, response fields and usage label.
     * @param {string|object} input Preformatted XML or data to serialize as JSON.
     * @param {Object.<string, Field>} [properties] Override the fixed fields for a
     *   dynamic shortlist or the external scorer.
     * @param {{instructions: string, schema: ReplySchema}} [external] Scorer contract.
     * @returns {Promise<Object.<string, *>>} Validated fields for this stage.
     * @throws {Error} On cancellation, unexpected client failure or invalid output.
     * @see [Format experiment](./RESEARCH.md#formats)
     * @see {@link https://arxiv.org/abs/2411.10541|He et al. on prompt formatting}
     */
    async function ask(stage, input, properties = fields[stage], external) {
      signal?.throwIfAborted()
      const system = external?.instructions ?? instructions[stage]
      const required = Object.keys(properties)
      /** @type {ReplySchema} */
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

    /**
     * Determine whether the question states a task. Examples can recover a
     * specific request. Otherwise a proposed action and target must both occur
     * in the original text. This prevents a catalog entry from supplying the goal.
     * @returns {Promise<boolean>} True if selection may see the candidates.
     * @see [Request contamination and examples](./RESEARCH.md#intent)
     * @see {@link https://aclanthology.org/2025.naacl-findings.306.pdf|Zhang and Choi on clarification}
     */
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

    /**
     * Assign letters for this call only. A refusal, an unclear choice or an
     * oversized list stops the decision. A nomination still requires verification.
     * @param {string[]} contents Candidate summaries, one inspected source or sentences.
     * @returns {Promise<number>} Zero-based index, or -1 for an explicit absence.
     * @see [Choice and verification](./RESEARCH.md#selection)
     */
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

    /**
     * Resolve evidence at the caller's revision. An unreadable source or several
     * passages require clarification because this profile cannot reconcile them.
     * @param {Candidate} option Option under review, including a rejected summary.
     * @returns {Promise<Source>} One authoritative source or the option content.
     * @throws {Error} If the host read fails or the caller cancels.
     */
    async function sourceOf(option) {
      if (!option.read && option.sources === undefined) return { id: 'content', text: option.content }
      const sources = option.read ? await option.read() : option.sources
      signal?.throwIfAborted()
      if (!Array.isArray(sources) || sources.length !== 1 ||
          !nonempty(sources[0]?.id) || !nonempty(sources[0].text)) throw stop
      return sources[0]
    }

    /**
     * Ask the scorer for a verbatim contradiction in JSON first. Only a verified
     * negative triggers the XML reading. An incomplete quote stops the decision.
     * With the default client, both calls use the same model and can share errors.
     * @param {string} id Caller identity used to bind the finding.
     * @param {string} content Original operation description, without catalog labels.
     * @returns {Promise<boolean>} True if both renderings yield verified contradictions.
     * @see [Contradiction checks](./RESEARCH.md#evidence)
     */
    async function contradicted(id, content) {
      for (const useXML of [false, true]) {
        const evaluator = createEvaluator({
          /**
           * Change only the representation of the scorer's input.
           * @param {object} call Request from fm-decisions.
           * @param {string} call.instructions Evidence and quotation rules.
           * @param {{requirement: string, passage: string}} call.input One source and goal.
           * @param {ReplySchema} call.schema Required quote and verdict fields.
           * @returns {Promise<object>} Reply for the scorer to verify against the source.
           */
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

    /**
     * Verify the requested outcome. A screen can present a choice without
     * performing the operation. For operations, a heading stays attached to its
     * description, but independent actions must not lend each other features.
     * @param {Candidate} option Nominee to check against the original ranking and its role.
     * @param {string} content Text of the resolved source.
     * @param {boolean} recovered Whether a rejected top result earned another review.
     * @returns {Promise<boolean>} Whether this option passed the applicable checks.
     * @see [Ranking and roles](./RESEARCH.md#selection)
     * @see [Heading and sentence experiments](./RESEARCH.md#evidence)
     */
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
        /** @type {Evidence[]} */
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

/**
 * Compare ranked candidates with the bundled profile and the local system model.
 * Use createProfile for custom examples, a different client or channel checks.
 *
 * @function decide
 * @static
 * @param {DecisionRequest} request One question and its ranked options.
 * @returns {Promise<Decision>} Selected with evidence, none for a rejected list,
 *   or inconclusive for ambiguity, refusal or insufficient context.
 * @throws {TypeError} If the decision request is invalid.
 * @throws {Error} On cancellation, failed reads, provider errors or malformed replies.
 * @example
 * import { decide } from 'fm-profile'
 * const result = await decide({
 *   question: 'Show available rooms',
 *   candidates: [{ id: 'rooms', content: 'List free rooms.', role: 'display' }]
 * })
 * if (result.status === 'selected') console.log(result.choice)
 */
export const { decide } = createProfile()
