// The evaluator only knows caller-supplied choices. Keep artifact identity,
// source access and the distinction between an uncertain result and a miss here.
export function fmJudge(evaluator) {
  if (typeof evaluator?.decide !== 'function') throw new TypeError('Expected an FM evaluator')
  return async function judge({ request, candidates, inspect, signal }) {
    const clarify = { action: 'needs-context', question: 'Which capability or target do you need?' }
    const sourcesById = new Map()
    const offered = candidates.map(item => {
      const content = [item.kind, item.catalog, item.description, ...(item.entries ?? []),
        ...(item.passages?.map(p => p.label) ?? [])].filter(Boolean).join('\n')
      // The profile checks a display differently from an operation. Keep
      // catalog text for selection and the original description for scoring.
      const role = ['view', 'ui'].includes(item.kind) ? 'display' : item.kind === 'skill' ? 'operation' : 'other'
      const option = { id: item.id, content, description: item.description, role }
      if (item.kind === 'skill' && item.state !== 'pending' && item.passages?.length) {
        // A passage label can guide ranking but cannot prove the command's behavior.
        option.read = async () => {
          if (!inspect) return null
          const sources = []
          for (const pointer of item.passages) {
            const excerpt = await inspect({ ...pointer, id: item.id })
            if (!excerpt?.trim()) return null
            sources.push({ id: JSON.stringify([item.revision, pointer.file, pointer.span]),
              text: item.description + '\n' + excerpt })
          }
          sourcesById.set(item.id, sources)
          return sources
        }
      } else {
        sourcesById.set(item.id, [{ id: 'content', text: content }])
      }
      return option
    })
    const input = { question: request.intent, session: request, signal }
    const result = await evaluator.decide({ ...input, candidates: offered })
    if (result.status === 'inconclusive') return clarify
    if (result.status === 'none') return { action: 'missing' }
    const chosen = candidates.find(c => c.id === result.choice)
    if (result.status !== 'selected' || !chosen) throw new Error('Invalid FM selection')
    const score = result.scores.find(s => s.id === chosen.id)
    const sources = sourcesById.get(chosen.id)
    // An injected evaluator cannot cite another revision or skip required reads.
    if (!sources || !score?.findings.length || score.findings.some(f =>
      f.status !== 'supported' || f.incomplete || !f.evidence.length ||
      f.evidence.some(e => e.verdict !== 'supported' || !e.quote?.trim() ||
        !sources.some(s => s.id === e.source && s.text.includes(e.quote))))) return clarify

    // A single preferred target does not resolve a choice between catalogs.
    if (!request.catalog && chosen.catalog) {
      const alternatives = offered.filter((_, i) => candidates[i].kind === chosen.kind &&
        candidates[i].catalog && candidates[i].catalog !== chosen.catalog)
      if (alternatives.length) {
        const reference = offered.find(option => option.id === chosen.id).content
        const other = await evaluator.decide({ ...input, candidates: alternatives, reference })
        if (other.status !== 'none') return { action: 'needs-context', question: 'Which catalog should I use?' }
      }
    }
    const evidence = score.findings.flatMap(f => f.evidence.map(e => e.quote)).join(' ').slice(0, 300)
    return { action: 'select', id: chosen.id, evidence }
  }
}

export async function fmPlugin(host, { evaluator }) {
  host.dryragOptions.judge = fmJudge(evaluator)
}
