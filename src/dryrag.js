import { countTokens as countDefaultTokens } from 'gpt-tokenizer'
import { z } from 'zod'
import { artifactSummary, searchFields } from './summary.js'
import { createArtifactLibrary } from './library.js'
import { createRetrieval } from './orama.js'

const text = z.string().trim().min(1)
const searchRequest = searchFields.refine(request => request.intent || request.key, 'Provide an intent or an exact key')

const selection = z.discriminatedUnion('action', [
  z.object({ action: z.literal('select'), id: text, evidence: text.max(300).optional() }),
  z.object({ action: z.literal('missing') }),
  z.object({ action: z.literal('needs-context'), question: text.max(300).optional() })
])

const candidatePool = z.object({
  eligibleCount: z.number().int().nonnegative(),
  exact: z.boolean().optional(),
  candidates: z.array(artifactSummary).max(12)
}).refine(pool => pool.eligibleCount >= pool.candidates.length &&
  new Set(pool.candidates.map(item => item.id)).size === pool.candidates.length,
  'Invalid candidate coverage')

export function createDryrag(options) {
  if (options.plugins !== undefined) return import('./plugins.js').then(({ openPluginLibrary }) => openPluginLibrary(options))
  if (options.storage) return createArtifactLibrary({ createIndex: createRetrieval, ...options }, createSearch)
  return createSearch(options)
}

/** Select a published artifact or pending work from a single retrieval snapshot. */
function createSearch({
  retrieval, judge, rerank, readExcerpt, verifyMisses = false, evidenceTokens = 2000, countTokens = countDefaultTokens
}, resolving = false) {
  z.number().int().positive().parse(evidenceTokens)
  return {
    async search(input) {
      const request = searchRequest.parse(input)
      const pool = candidatePool.parse(await retrieval.retrieve({ ...request }))
      const offered = new Map()
      let used = 0
      let rewrites = 0
      let inspections = 0
      let exhausted = false

      function fits(value) {
        const size = countTokens(JSON.stringify(value))
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid evidence token count')
        return used + size <= evidenceTokens
      }

      async function shortlist(candidates, intent, limit) {
        for (const item of candidates) {
          if (item.scope !== request.scope || (request.kind && request.kind !== item.kind) ||
              (request.catalog && request.catalog !== item.catalog) || (request.key && request.key !== item.id)) {
            throw new Error('Retrieval returned an ineligible artifact')
          }
        }
        // The host can request complete files separately. Offer at most the
        // number of passage references that one resolution can inspect.
        candidates = candidates.map(item => item.passages ? { ...item, passages: item.passages.slice(0, 2) } : item)
        if (rerank && candidates.length > 1) {
          const ids = await rerank({ intent, candidates: structuredClone(candidates) })
          const originals = new Map(candidates.map(item => [item.id, item]))
          if (ids.length !== candidates.length || new Set(ids).size !== ids.length || ids.some(id => !originals.has(id))) {
            throw new Error('Reranker must return a permutation of candidate IDs')
          }
          candidates = ids.map(id => originals.get(id))
        }
        const visible = []
        for (let candidate of candidates.slice(0, limit)) {
          while (candidate.passages?.length && !fits([...visible, candidate])) {
            const { passages, ...summary } = candidate
            candidate = passages.length > 1 ? { ...summary, passages: passages.slice(0, -1) } : summary
          }
          if (request.key && pool.exact && !fits([candidate])) {
            const { id, scope, revision, state, kind, catalog } = candidate
            candidate = { id, scope, revision, state, kind, ...(catalog && { catalog }) }
          }
          if (!fits([...visible, candidate])) continue
          visible.push(candidate)
          const previous = offered.get(candidate.id)
          if (previous && previous.revision !== candidate.revision) throw new Error('Artifact revision changed during selection')
          offered.set(candidate.id, candidate)
        }
        if (visible.length) used += countTokens(JSON.stringify(visible))
        return structuredClone(visible)
      }

      const limit = judge && !rerank ? 12 : 3
      let first = pool.candidates
      if (!first.length && pool.eligibleCount && judge && verifyMisses && retrieval.remaining) {
        first = z.array(artifactSummary).max(12).parse(await retrieval.remaining({ ...request, exclude: [], limit: 12 }))
        if (first.length > pool.eligibleCount) throw new Error('Invalid remaining coverage')
      }
      const candidates = await shortlist(first, request.intent, limit)
      const result = (action, reason, match) => ({
        action, reason, ...(match && { match: structuredClone(match) }), candidates,
        evidenceTokens: used, omitted: pool.eligibleCount - offered.size
      })
      if (!pool.eligibleCount && (request.key || !judge)) return result('missing', 'empty-scope-or-key')
      if (resolving && request.key && pool.exact && !candidates.length && pool.candidates.length === 1) {
        // The key and constraints are already verified. No evidence goes to a model.
        const [match] = pool.candidates
        return result(match.state === 'pending' ? 'join' : 'reuse', 'exact-key', match)
      }
      if (pool.eligibleCount && !candidates.length) return result('needs-context', 'no-visible-evidence')

      let chosen
      let evidence
      if (request.key && pool.exact) {
        chosen = candidates[0]
      } else {
        if (!judge) return result('needs-context', 'inspect-candidates')
        const context = {
          request: { ...request }, candidates: structuredClone(candidates), omitted: pool.eligibleCount - offered.size,
          inspectTarget(id) {
            const item = offered.get(id)
            if (!item) throw new Error('Target outside the shortlist')
            const target = { catalog: item.catalog, description: item.description, ...(item.entries && { entries: item.entries }) }
            if (!fits(target)) {
              exhausted = true
              return null
            }
            used += countTokens(JSON.stringify(target))
            return target
          },
          async refine(intent) {
            if (rewrites++ >= 1) {
              exhausted = true
              return []
            }
            const refined = candidatePool.parse(await retrieval.retrieve({ ...request, intent: text.parse(intent) }))
            if (refined.eligibleCount !== pool.eligibleCount) throw new Error('Retrieval snapshot changed during selection')
            return shortlist(refined.candidates, intent, limit)
          },
          inspect: readExcerpt && (async ({ id, file, span }) => {
            if (!offered.has(id)) throw new Error('Excerpt unavailable')
            if (inspections++ >= 2) {
              exhausted = true
              return null
            }
            const excerpt = await readExcerpt(structuredClone(offered.get(id)), { file, span })
            if (excerpt === null) {
              exhausted = true
              return null
            }
            if (typeof excerpt !== 'string') throw new TypeError('Expected a text excerpt')
            if (!fits(excerpt)) {
              exhausted = true
              return null
            }
            used += countTokens(JSON.stringify(excerpt))
            return excerpt
          })
        }
        let decision = selection.parse(await judge(context))
        // A rejected shortlist can miss a suitable artifact. An authoritative
        // snapshot can offer the remaining summaries within the same token cap.
        if (decision.action === 'missing' && verifyMisses && !exhausted && retrieval.remaining) {
          while (offered.size < pool.eligibleCount) {
            const remaining = await retrieval.remaining({ ...request, exclude: [...offered.keys()], limit: 12 })
            if (remaining.some(item => offered.has(item.id))) throw new Error('Coverage returned a repeated item')
            const next = await shortlist(z.array(artifactSummary).max(12).parse(remaining), request.intent, 12)
            if (offered.size > pool.eligibleCount) throw new Error('Invalid remaining coverage')
            if (!next.length) break
            decision = selection.parse(await judge({ ...context, candidates: next, omitted: pool.eligibleCount - offered.size }))
            if (decision.action !== 'missing') break
          }
        }
        if (decision.action === 'needs-context') return {
          ...result('needs-context', 'insufficient-evidence'), ...(decision.question && { question: decision.question })
        }
        if (decision.action === 'missing') {
          if (exhausted || offered.size < pool.eligibleCount) return result('needs-context', 'incomplete-coverage')
          return result('missing', 'rejected-all')
        }
        if (exhausted) return result('needs-context', 'evidence-exhausted')
        evidence = decision.evidence
        chosen = offered.get(decision.id)
        if (!chosen) throw new Error('Judge selected an artifact outside the evidence')
      }
      const outcome = result(chosen.state === 'pending' ? 'join' : 'reuse', pool.exact ? 'exact-key' : 'selected', chosen)
      if (evidence) outcome.evidence = evidence
      return outcome
    }
  }
}
