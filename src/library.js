import { randomUUID } from 'node:crypto'
import { digest, headKey, headPrefix, revisionKey } from './keys.js'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { countTokens } from 'gpt-tokenizer'
import { artifactSummary, passageList, searchFields } from './summary.js'

const name = z.string().trim().min(1)
const ref = z.object({ scope: name, id: name, revision: z.uuid().optional() })
const pinned = z.object({ id: name, revision: z.uuid() })
const draft = z.object({
  description: name, files: z.record(name, z.string()).refine(files => Object.keys(files).length > 0),
  entries: z.array(name).optional(), passages: passageList.optional(), searchableFiles: z.array(name).optional(), source: z.json().optional()
})
const assessment = z.object({
  state: z.enum(['fresh', 'stale', 'repair', 'unknown']), reason: name.optional()
})

function address({ scope, id }, revision) {
  return revision ? revisionKey(scope, id, revision) : headKey(scope, id)
}

// A host with one exclusive local lock can replace a single record atomically.
// Distributed authorities must fence both the comparison and the write in commit().
async function commit(storage, guard, changes) {
  if (guard) return guard.commit(changes)
  const writes = changes.filter(change => Object.hasOwn(change, 'value'))
  if (writes.length !== 1) throw new Error('Atomic multi-record commit required')
  for (const { key, expected } of changes) {
    if (!isDeepStrictEqual(await storage.getItem(key), expected)) return false
  }
  await storage.setItem(writes[0].key, writes[0].value)
  return true
}

export function createArtifactLibrary(options, createSearch) {
  const { storage, blobs = storage, generate, assess = options.freshness, validate, publisher } = options
  const withClaim = options.withClaim ?? options.coordinator?.withClaim?.bind(options.coordinator)
  const snapshots = new Map()
  const getHead = identity => storage.getItem(address(identity))
  const getBytes = (identity, revision) => blobs.getItem(address(identity, revision))

  function claim(identity, run) {
    if (!withClaim) throw new Error('A shared generation claim is required')
    return withClaim(identity, run)
  }

  async function localHead(identity) {
    const head = await getHead(identity)
    return head?.state === 'pending' ? head.base : head
  }

  async function lookup(input) {
    let identity = ref.parse(input)
    let item
    if (publisher) item = await publisher.read(identity)
    else {
      if (identity.revision) {
        const head = await localHead(identity)
        item = await getBytes(identity, identity.revision)
        if (item && item.revision !== head?.revision && Object.hasOwn(item, 'parentRevision')) {
          let ancestor = head?.revision
          while (ancestor && ancestor !== identity.revision) ancestor = (await getBytes(identity, ancestor))?.parentRevision
          if (!ancestor) return null
        }
      } else {
        const seen = new Set()
        let head = await localHead(identity)
        while (head?.alias) {
          if (seen.has(head.id)) throw new Error('Artifact alias cycle')
          seen.add(head.id)
          identity = { scope: identity.scope, id: head.alias }
          head = await localHead(identity)
        }
        if (!head) return null
        item = await getBytes(identity, head.revision)
        if (!item) throw new Error('Published revision unavailable')
      }
    }
    return item ?? null
  }

  async function excerptText(input, excerpt) {
    const item = await lookup(input)
    if (!item) return null
    const { file, span } = z.object({
      file: name, span: z.tuple([z.int().nonnegative(), z.int().positive()]).optional()
    }).parse(excerpt)
    if (!Object.hasOwn(item.files, file)) return null
    const content = item.files[file]
    const [start, end] = span ?? [0, content.length]
    if (end < start) throw new RangeError('Invalid excerpt span')
    return content.slice(start, end)
  }

  async function read(input, excerpt) {
    if (!excerpt) return lookup(input)
    const selected = await excerptText(input, excerpt)
    if (selected !== null && (options.countTokens ?? countTokens)(JSON.stringify(selected)) > (options.evidenceTokens ?? 2000)) {
      throw new RangeError('Excerpt exceeds evidence budget. Request a smaller span.')
    }
    return selected
  }

  async function discover(request, resolving = false) {
    const { scope } = request
    const heads = storage.listHeads ? await storage.listHeads(scope) :
      (await storage.getItems(await storage.getKeys(headPrefix(scope)))).map(row => row.value).filter(Boolean)
    const published = publisher ? await publisher.list({ scope }) : heads
    const candidates = new Map(published.map(head => [head.id, head]))
    for (const head of heads) {
      const current = candidates.get(head.id)
      if (head.state !== 'pending' || current?.revision === head.revision) continue
      // A receipt can outlive both a proposal's merge and a later publication.
      // In that case its old pending revision must not hide the target head.
      if (publisher && !head.generating && (current?.revision ?? null) !== (head.base?.revision ?? null) &&
          await publisherHasRevision({ scope, id: head.id }, head.revision)) continue
      candidates.set(head.id, head)
    }
    let key = request.key
    const seen = new Set()
    while (key && candidates.get(key)?.alias) {
      if (seen.has(key)) throw new Error('Artifact alias cycle')
      seen.add(key)
      key = candidates.get(key).alias
    }
    const visible = [...candidates.values()].filter(head => !head.alias)
    const readExcerpt = options.readExcerpt ?? excerptText
    // A delayed external index may rank old revisions. Only the authority can
    // establish absence, eligibility, and the revision visible to a caller.
    let retrieval
    if (options.retrieval || key) {
      const eligible = visible.filter(row => (!key || row.id === key) &&
        (!request.kind || row.kind === request.kind) && (!request.catalog || row.catalog === request.catalog))
      const current = new Map(eligible.map(row => [row.id, row]))
      function currentCandidates(rows) {
        return rows.filter(row => row.scope === scope && current.has(row.id) &&
          current.get(row.id).revision === row.revision).map(row => {
          const head = current.get(row.id)
          if (!row.passages) return head
          return { ...head, passages: row.passages.filter(pointer => head.passages?.some(p => isDeepStrictEqual(p, pointer))) }
        })
      }
      retrieval = {
        async retrieve(query) {
          if (key || !eligible.length) return { candidates: eligible, exact: Boolean(key), eligibleCount: eligible.length }
          const page = await options.retrieval.retrieve(query)
          return { eligibleCount: eligible.length, candidates: currentCandidates(page.candidates) }
        },
        async remaining(query) {
          if (options.retrieval?.remaining) return currentCandidates(await options.retrieval.remaining(query))
          const seen = new Set(query.exclude)
          return eligible.filter(item => !seen.has(item.id)).slice(0, query.limit)
        }
      }
    } else {
      // A generating head and its accepted draft can share revision and state.
      const version = JSON.stringify(visible.map(head => [head.id, head.revision, head.state, !!head.generating]))
      let snapshot = snapshots.get(scope)
      if (!snapshot || snapshot.version !== version) {
        const vectors = new Map()
        // Only published, declared spans enter the content index. Reuse them until
        // their immutable revision leaves this scope's current snapshot.
        const bodies = new Map()
        const previousBodies = snapshot?.bodies
        const index = Promise.resolve(options.createIndex(visible, {
          ...options.retrievalOptions, vectors, previousVectors: snapshot?.vectors,
          async readPassages(item) {
            const key = JSON.stringify([item.id, item.revision])
            let texts = previousBodies?.get(key)
            if (!texts) {
              const artifact = await lookup(item)
              if (!artifact) throw new Error('Published passage revision unavailable')
              texts = item.passages.map(({ file, span }) => artifact.files[file].slice(...span))
            }
            bodies.set(key, texts)
            return texts
          }
        }))
        snapshot = { version, vectors, bodies, retrieval: index }
        snapshots.set(scope, snapshot)
        index.catch(() => { if (snapshots.get(scope) === snapshot) snapshots.delete(scope) })
      }
      retrieval = await snapshot.retrieval
    }
    const result = await createSearch({ ...options, readExcerpt, retrieval }, resolving).search({ ...request, key })
    return { result, heads: candidates }
  }

  async function search(request) {
    return (await discover(searchFields.parse(request))).result
  }

  async function check(request) {
    const artifact = await read(request)
    if (!artifact) return { state: 'missing', revision: null }
    const result = assess ? assessment.parse(await assess({ artifact, request })) : { state: 'unknown' }
    return { ...result, revision: artifact.revision }
  }

  async function conflict(identity) {
    return { status: 'conflict', revision: (await read(identity))?.revision ?? null }
  }

  async function publisherHasRevision(identity, revision) {
    return (await publisher?.read({ ...identity, revision }))?.revision === revision
  }

  async function build(request, identity, previous, content, revision = randomUUID()) {
    if (typeof validate !== 'function') throw new Error('A validator is required before publication')
    const artifact = { ...draft.parse(content), ...identity, kind: name.parse(request.kind),
      ...(request.catalog && { catalog: name.parse(request.catalog) }), revision,
      parentRevision: previous?.revision ?? null }
    if (artifact.searchableFiles) {
      const selected = new Set(artifact.searchableFiles)
      artifact.passages = (artifact.passages ?? []).filter(p => !selected.has(p.file))
      for (const file of selected) {
        if (!Object.hasOwn(artifact.files, file)) throw new Error('Searchable file is missing: ' + file)
        for (const match of artifact.files[file].matchAll(/[\s\S]{1,650}(?:\n|[ \t]|$)|[\s\S]{1,650}/g)) {
          const label = match[0].trim().split(/\r?\n/, 1)[0].slice(0, 64).trim()
          if (label) artifact.passages.push({ file, label, span: [match.index, match.index + match[0].length] })
        }
      }
    }
    for (const { label, file, span: [start, end] } of artifact.passages ?? []) {
      if (!Object.hasOwn(artifact.files, file) || end > artifact.files[file].length ||
          !artifact.files[file].slice(start, end).includes(label)) {
        throw new Error('Passage must contain its label within the referenced file span')
      }
    }
    await validate({ request, artifact: structuredClone(artifact) })
    return artifact
  }

  // An accepted pending head identifies immutable bytes. A successor can finish
  // this publication even when the original process exits after delivery.
  async function publish(identity, pending, guard) {
    const artifact = await getBytes(identity, pending.revision)
    if (!artifact) throw new Error('Accepted revision unavailable')
    let result
    try {
      result = publisher ? await publisher.publish({ artifact, expected: pending.base?.revision ?? null }) :
        { status: 'published', revision: artifact.revision }
    } catch (error) {
      await commit(storage, guard, [{ key: address(identity), expected: pending, value: { ...pending, retry: true } }])
      throw error
    }
    if (result.status === 'proposed') {
      if ((pending.retry || !isDeepStrictEqual(result, pending.proposal)) &&
          !await commit(storage, guard, [{ key: address(identity), expected: pending, value: { ...pending, proposal: result, retry: false } }])) return conflict(identity)
      return { ...result, work: { ...identity, revision: pending.revision } }
    }
    if (result.status !== 'published' && result.status !== 'conflict') throw new Error('Invalid publication outcome')
    const current = result.status === 'published' ? artifact : await read(identity)
    if (result.status === 'conflict') {
      if (await publisherHasRevision(identity, artifact.revision)) {
        result = { status: 'published', revision: artifact.revision }
      } else {
        const receipt = 'dryrag:work:' + address(identity, artifact.revision)
        await commit(storage, guard, [{ key: receipt, expected: null, value: result }])
      }
    }
    const value = current ? artifactSummary.parse(current) : null
    if (!await commit(storage, guard, [{ key: address(identity), expected: pending, value }])) return conflict(identity)
    return result
  }

  function submit(request, operation) {
    if (request.persist !== undefined) z.enum(['background', 'await']).parse(request.persist)
    const delivery = Promise.withResolvers()
    const completion = Promise.resolve().then(() => operation((artifact, action) => {
      if (request.persist === 'background') {
        const work = { scope: artifact.scope, id: artifact.id, revision: artifact.revision }
        delivery.resolve({ status: 'pending', artifact: structuredClone(artifact), action, work, persistence: completion })
      }
    }))
    completion.then(delivery.resolve, delivery.reject)
    return delivery.promise
  }

  async function stage(request, identity, before, previous, artifact, guard, deliver) {
    await blobs.setItem(address(identity, artifact.revision), artifact)
    const base = previous ? artifactSummary.parse(previous) : null
    const pending = { ...artifactSummary.parse(artifact), state: 'pending', base }
    if (!await commit(storage, guard, [{ key: address(identity), expected: before, value: pending }])) return conflict(identity)
    const action = previous ? 'revised' : 'created'
    deliver(artifact, action)
    const result = await publish(identity, pending, guard)
    if (request.persist === 'background' || result.status !== 'published') return result
    return { status: 'ready', action, artifact }
  }

  async function resolve(request) {
    request = { ...request, ...searchFields.parse(request) }
    const selected = request.selected && pinned.extend({ reason: name }).parse(request.selected)
    if (selected && request.key && request.key !== selected.id) return { status: 'needs-context', reason: 'selection-key-mismatch' }
    const { result: found, heads } = await discover(selected ? { ...request, key: selected.id } : request, true)
    if (selected && (found.match?.id !== selected.id || found.match.revision !== selected.revision)) {
      return { status: 'needs-context', reason: 'selection-changed' }
    }
    if (!['join', 'reuse', 'missing'].includes(found.action)) {
      return { status: found.action, search: found, ...(found.question && { question: found.question }) }
    }
    const kind = request.kind ?? found.match?.kind
    if (!kind) return { status: 'needs-context', reason: 'artifact kind required' }
    const { scope } = request
    const requestedId = found.match?.id ?? request.key ?? await options.identify?.({ request }) ?? request.createId
    if (found.action === 'missing' && !options.judge && requestedId == null) {
      return { status: 'needs-context', question: 'Which artifact should I create?', reason: 'unconfirmed-intent' }
    }
    const id = name.parse(requestedId ?? digest(JSON.stringify([kind, request.catalog, name.parse(request.intent).normalize('NFKC').toLowerCase()])))
    const identity = { scope, id }
    return submit(request, deliver => claim(identity, async guard => {
      let before = await getHead(identity)
      if (before?.generating) {
        // This claim is exclusive. Its previous owner exited before acceptance.
        if (!await commit(storage, guard, [{ key: address(identity), expected: before, value: before.base }])) return conflict(identity)
        before = before.base
      }
      if (before && (before.kind !== kind || (request.catalog && before.catalog !== request.catalog))) return conflict(identity)
      if (before?.state === 'pending' && !before.generating) {
        const recovered = await publish(identity, before, guard)
        if (recovered.status !== 'published') return recovered
        before = await getHead(identity)
      }
      const previous = await read(identity)
      if (previous && (previous.id !== identity.id || (found.reason === 'rejected-all' && heads.has(id)) ||
          previous.kind !== kind || (request.catalog && previous.catalog !== request.catalog))) return conflict(identity)
      // A selected revision can change between search and claim acquisition.
      if (found.match && previous?.revision !== found.match.revision &&
          (selected || (!request.key && found.action !== 'join'))) {
        return { status: 'needs-context', reason: 'selection-changed' }
      }
      let reason = 'missing'
      if (previous) {
        const checked = assess ? assessment.parse(await assess({ request, artifact: structuredClone(previous) })) : { state: 'unknown' }
        if (checked.state === 'fresh') return { status: 'ready', action: 'reused', artifact: previous }
        if (checked.state === 'unknown') return { status: 'needs-context', reason: checked.reason ?? 'unknown freshness' }
        reason = checked.reason ?? checked.state
      }
      if (typeof validate !== 'function') throw new Error('A validator is required before generation')
      if (typeof blobs.setItem !== 'function') throw new Error('Artifact storage is read-only')
      const catalog = previous?.catalog ?? request.catalog
      const active = { ...identity, kind, ...(catalog && { catalog }), revision: randomUUID(),
        state: 'pending', generating: true, description: request.intent ?? previous?.description ?? identity.id,
        base: previous ? artifactSummary.parse(previous) : null }
      if (!await commit(storage, guard, [{ key: address(identity), expected: before, value: active }])) return conflict(identity)
      try {
        const content = await generate({ request, previous: structuredClone(previous), reason })
        const artifact = await build({ ...request, kind, catalog }, identity, previous, content, active.revision)
        return await stage(request, identity, active, previous, artifact, guard, deliver)
      } catch (error) {
        await commit(storage, guard, [{ key: address(identity), expected: active, value: active.base }])
        throw error
      }
    }))
  }

  async function cas(request) {
    const { scope, id } = ref.parse(request)
    const identity = { scope, id }
    const expected = z.uuid().nullable().parse(request.expected)
    return submit(request, deliver => claim(identity, async guard => {
      const before = await getHead(identity)
      const previous = await read(identity)
      const unresolved = before?.state === 'pending' && !before.generating && before.revision !== previous?.revision
      if ((previous?.revision ?? null) !== expected ||
          (previous && previous.id !== id) ||
          (unresolved && !await publisherHasRevision(identity, before.revision))) return conflict(identity)
      const kind = name.parse(request.artifact.kind)
      const catalog = name.optional().parse(request.artifact.catalog)
      if (previous && (previous.kind !== kind || previous.catalog !== catalog)) return conflict(identity)
      const artifact = await build({ ...request, kind, catalog }, identity, previous, request.artifact)
      return stage(request, identity, before, previous, artifact, guard, deliver)
    }))
  }

  async function work(input) {
    const { scope, id, revision } = ref.extend({ revision: z.uuid() }).parse(input)
    const identity = { scope, id }
    const head = await getHead(identity)
    if (head?.state === 'pending' && head.revision === revision) {
      if (await publisherHasRevision(identity, revision)) return { status: 'published', revision }
      if (head.retry) return { status: 'failed', retryable: true, revision }
      if (head.proposal && publisher?.checkProposal) return publisher.checkProposal(identity, head.proposal)
      return head.proposal ?? { status: 'pending', revision }
    }
    const historical = await read({ ...identity, revision })
    if (historical) return { status: 'published', revision }
    return await storage.getItem('dryrag:work:' + address(identity, revision)) ?? { status: 'unknown', revision }
  }

  async function resume(input) {
    const { scope, id, revision } = ref.extend({ revision: z.uuid() }).parse(input)
    return claim({ scope, id }, async guard => {
      const head = await getHead({ scope, id })
      if (head?.state !== 'pending' || head.revision !== revision) return work(input)
      if (head.generating) {
        if (!await commit(storage, guard, [{ key: address({ scope, id }), expected: head, value: head.base }])) return conflict({ scope, id })
        return { status: 'interrupted', revision }
      }
      return publish({ scope, id }, head, guard)
    })
  }

  async function reconcile(input) {
    const scope = name.parse(input.scope)
    const canonical = pinned.parse(input.canonical)
    const duplicate = pinned.parse(input.duplicate)
    const content = input.artifact === undefined ? undefined : draft.parse(input.artifact)
    if (canonical.id === duplicate.id) throw new Error('Choose distinct identities')
    const identity = { scope, id: canonical.id }
    return claim({ ...identity, ids: [canonical.id, duplicate.id] }, async guard => {
      if (content && !guard && !publisher) throw new Error('An atomic multi-record commit is required to merge content')
      const keys = [canonical, duplicate].map(item => headKey(scope, item.id))
      const heads = await Promise.all(keys.map(key => storage.getItem(key)))
      const observed = { scope, canonical, duplicate }
      const receiptKey = 'dryrag:work:alias:' + digest(JSON.stringify([observed, content]))
      const accepted = publisher ? await storage.getItem(receiptKey) : null
      let [winner, loser] = heads
      if (publisher) {
        if (!publisher.reconcile) throw new Error('Publisher does not support aliases')
        const target = new Map((await publisher.list({ scope })).map(head => [head.id, head]))
        winner = target.get(canonical.id)
        loser = target.get(duplicate.id)
      }
      if (accepted?.revision && winner?.revision === accepted.revision && loser?.alias === canonical.id &&
          loser.revision === duplicate.revision) {
        return { status: 'published', revision: accepted.revision }
      }
      if (!winner || !loser || winner.revision !== canonical.revision || loser.revision !== duplicate.revision ||
          winner.alias || (loser.alias && loser.alias !== winner.id) || winner.kind !== loser.kind ||
          winner.catalog !== loser.catalog) return { status: 'conflict' }
      for (const [i, head] of heads.entries()) {
        if (head?.state !== 'pending') continue
        if (!publisher || head.generating) return { status: 'conflict' }
        // A merged proposal can still have a pending receipt locally. Check the
        // immutable revision if a later publication has already advanced the target.
        const current = i === 0 ? winner : loser
        if (current.revision !== head.revision && !await publisherHasRevision({ scope, id: head.id }, head.revision)) {
          return { status: 'conflict' }
        }
        if (!await commit(storage, guard, [{ key: keys[i], expected: head, value: current }])) return { status: 'conflict' }
        heads[i] = current
      }
      let merged
      if (content) {
        if (accepted?.revision) {
          merged = await getBytes(identity, accepted.revision)
          if (!merged) throw new Error('Accepted merge revision unavailable')
        } else {
          merged = await build({ ...input, kind: winner.kind, catalog: winner.catalog }, identity, winner, content)
          await blobs.setItem(address(identity, merged.revision), merged)
        }
      }
      if (publisher) {
        // Accept the operation under both claims. Git commits the two target
        // heads together and detects changes made outside this authority.
        const value = { ...observed, ...(merged && { revision: merged.revision }) }
        if (!await commit(storage, guard, [
          ...keys.map((key, i) => ({ key, expected: heads[i] })), { key: receiptKey, expected: accepted, value }
        ])) return { status: 'conflict' }
        return publisher.reconcile({ ...observed, artifact: merged })
      }
      const applied = await commit(storage, guard, [
        { key: keys[0], expected: winner, ...(merged && { value: artifactSummary.parse(merged) }) },
        { key: keys[1], expected: loser, value: { ...loser, alias: winner.id } }
      ])
      if (!applied) return { status: 'conflict' }
      return { status: merged ? 'merged' : 'aliased', canonical: merged ? { id: winner.id, revision: merged.revision } : canonical, duplicate }
    })
  }

  return { read, search, check, resolve, cas, work, resume, reconcile }
}
