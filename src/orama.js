import { create, insertMultiple, search } from '@orama/orama'
import { digest } from './keys.js'
import { artifactSummary } from './summary.js'

// Build one immutable snapshot. A new published revision replaces the snapshot.
export async function createRetrieval(artifacts, { embed, dimensions = 384, vectors = new Map(), previousVectors, cache, embeddingModel, indexPassageText = false, readPassages } = {}) {
  if (cache && !embeddingModel) throw new Error('Specify the embedding model and version for the vector cache')
  if (indexPassageText && !readPassages) throw new Error('Passage text indexing requires a revision reader')
  const summaries = new Map()
  const namedEntries = new Map()
  const schema = { scope: 'enum', kind: 'enum', catalog: 'enum', text: 'string' }
  if (indexPassageText) schema.body = 'string'
  if (embed) schema.vector = `vector[${dimensions}]`
  const index = create({ schema })
  const passageIndex = artifacts.some(item => item.passages?.length)
    ? create({ schema: { parent: 'enum', text: 'string', position: 'number' } }) : null
  for (let start = 0; start < artifacts.length; start += 32) {
    const batch = artifacts.slice(start, start + 32).map(item => artifactSummary.parse(item))
    const texts = batch.map(item => [item.id, item.description, ...(item.entries ?? []), ...(item.passages ?? []).map(p => p.label)].join('\n'))
    const bodies = await Promise.all(batch.map(item => indexPassageText && item.state === 'published' && item.passages?.length
      ? readPassages(item) : []))
    const versions = batch.map((item, i) => JSON.stringify([item.scope, item.id, item.revision, item.state, texts[i]]))
    if (embed) {
      const missing = []
      for (const [i, version] of versions.entries()) {
        if (previousVectors?.has(version)) vectors.set(version, previousVectors.get(version))
        else missing.push(i)
      }
      const cacheKeys = cache && texts.map(text => 'dryrag:vectors:' + digest(JSON.stringify([embeddingModel, dimensions, text])))
      if (cache && missing.length) {
        const cached = new Map((await cache.getItems(missing.map(i => cacheKeys[i]))).map(row => [row.key, row.value]))
        for (const i of missing) {
          if (cached.get(cacheKeys[i])) vectors.set(versions[i], cached.get(cacheKeys[i]))
        }
      }
      const needed = missing.filter(i => !vectors.has(versions[i]))
      if (needed.length) {
        const encoded = await embed(needed.map(i => texts[i]))
        if (encoded?.length !== needed.length) throw new Error('Expected an embedding for each artifact')
        for (const [j, i] of needed.entries()) vectors.set(versions[i], encoded[j])
        if (cache) await cache.setItems(needed.map((i, j) => ({ key: cacheKeys[i], value: encoded[j] })))
      }
    }
    if (passageIndex) {
      const rows = batch.flatMap((item, i) => (item.passages ?? []).map(({ label }, position) => ({
        parent: JSON.stringify([item.scope, item.id]), position, text: bodies[i][position] ?? label
      })))
      if (rows.length) await insertMultiple(passageIndex, rows)
    }
    await insertMultiple(index, batch.map((item, i) => {
      const id = JSON.stringify([item.scope, item.id])
      if (summaries.has(id)) throw new Error('Duplicate artifact ID in scope: ' + id)
      summaries.set(id, item)
      if (indexPassageText) {
        for (const entry of item.entries ?? []) {
          const key = JSON.stringify([item.scope, entry])
          if (!namedEntries.has(key)) namedEntries.set(key, [])
          namedEntries.get(key).push(id)
        }
      }
      return {
        id, text: texts[i], ...(indexPassageText && {
          text: [item.id, item.description, ...(item.entries ?? [])].join('\n'),
          body: (bodies[i].length ? bodies[i] : (item.passages ?? []).map(p => p.label)).join('\n')
        }), scope: item.scope, kind: item.kind, catalog: item.catalog ?? '',
        ...(embed && { vector: vectors.get(versions[i]) })
      }
    }))
  }

  return {
    remaining({ scope, kind, catalog, key, exclude, limit }) {
      const seen = new Set(exclude)
      return [...summaries.values()].filter(item => item.scope === scope && !seen.has(item.id) &&
        (!kind || item.kind === kind) && (!catalog || item.catalog === catalog) && (!key || item.id === key)
      ).slice(0, limit).map(item => structuredClone(item))
    },
    async retrieve({ scope, intent, key, kind, catalog }) {
      if (key) {
        const item = summaries.get(JSON.stringify([scope, key]))
        const compatible = item && (!kind || item.kind === kind) && (!catalog || item.catalog === catalog)
        const candidates = compatible ? [structuredClone(item)] : []
        return { candidates, eligibleCount: candidates.length, exact: true }
      }
      const where = { scope: { eq: scope } }
      if (kind) where.kind = { eq: kind }
      if (catalog) where.catalog = { eq: catalog }
      const { count: eligibleCount } = await search(index, { where, limit: 0 })
      if (eligibleCount === 0) return { candidates: [], eligibleCount }
      const params = { term: intent, properties: indexPassageText ? ['text', 'body'] : ['text'], where, limit: 12, ...(indexPassageText && { boost: { text: 3 } }) }
      if (embed) {
        const [value] = await embed([intent])
        Object.assign(params, { mode: 'hybrid', similarity: 0, vector: { property: 'vector', value } })
      }
      const { hits } = await search(index, params)
      const ids = new Set()
      let symbolHit
      let symbol
      if (indexPassageText) {
        // A reference can mention another package many times. Prefer an exact
        // artifact ID or declared entry point when it is the whole query.
        const literal = JSON.stringify([scope, intent])
        for (const id of [literal, ...(namedEntries.get(literal) ?? [])]) {
          const item = summaries.get(id)
          if (item && (!kind || item.kind === kind) && (!catalog || item.catalog === catalog)) ids.add(id)
        }
        // In prose, common words can bury the one file that names an API.
        // Prefer the literal lookup only when exactly one eligible parent matches.
        const quoted = [...intent.matchAll(/`([\w.$/@:#-]{1,160})`/g)].map(match => match[1])
        const names = new Set(quoted.length ? quoted : intent.match(/\b[a-z][a-z0-9]*(?:[A-Z][a-zA-Z0-9]*|_[a-zA-Z0-9_]+)\b/g))
        if (names.size === 1) {
          symbol = names.values().next().value
          const lookup = await search(index, { term: symbol, properties: ['text', 'body'], where, exact: true, limit: 1 })
          if (lookup.count === 1) {
            symbolHit = lookup.hits[0].id
            ids.add(symbolHit)
          }
        }
      }
      for (const hit of hits) ids.add(hit.id)
      // Leave evidence space to inspect the unique symbol and its nearest alternatives.
      const candidates = await Promise.all([...ids].slice(0, symbolHit ? 3 : 12).map(async id => {
        const item = structuredClone(summaries.get(id))
        // Other parents have no indexed occurrence of this symbol. Keep their
        // summaries available without spending inspections on unrelated spans.
        if (symbolHit && id !== symbolHit) delete item.passages
        if (item.passages?.length) {
          const matches = await search(passageIndex, { term: id === symbolHit ? symbol : intent, properties: ['text'],
            where: { parent: { eq: id } }, limit: 2 })
          // A paraphrase can match the parent without sharing words with a command name.
          item.passages = matches.hits.length ? matches.hits.map(match => item.passages[match.document.position]) :
            item.passages.slice(0, 2)
        }
        return item
      }))
      return { candidates, eligibleCount }
    }
  }
}

export async function oramaPlugin(host, retrievalOptions) {
  Object.assign(host.dryragOptions, { createIndex: createRetrieval, retrievalOptions })
}
