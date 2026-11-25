import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { simpleGit } from 'simple-git'
import { createStorage } from 'unstorage'
import fsDriver from 'unstorage/drivers/fs-lite'
import { z } from 'zod'
import { digest, headKey, headPrefix, revisionKey } from './keys.js'
import { artifactSummary } from './summary.js'

const name = z.string().trim().min(1)
const identity = z.object({ scope: name, id: name, revision: z.uuid().optional() })
const observed = z.object({ id: name, revision: z.uuid() })
const toPath = key => key.replaceAll(':', '/')
const projectionKey = path => 'dryrag:projections:' + digest(path.toLowerCase())
const readCacheMarker = join('.git', 'dryrag-read-cache.json')

function validateProjectedPath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.endsWith('/') || path.startsWith(':') || /[\0\r\n\\]/.test(path)) {
    throw new Error('Invalid projected repository path: ' + path)
  }
  const segments = path.split('/')
  if (segments[0].toLowerCase() === 'dryrag') {
    throw new Error('Projected path cannot use reserved dryrag directory: ' + path)
  }
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git') {
      throw new Error('Invalid projected repository path: ' + path)
    }
  }
  return path
}

export function createGitPublisher({ remote, branch = 'main', mode = 'direct', directory, project, octokit, owner, repo }) {
  name.parse(remote)
  name.parse(branch)
  if (directory !== undefined) name.parse(directory)
  if (project !== undefined && typeof project !== 'function') throw new TypeError('Expected project to be a function')
  z.enum(['direct', 'pull-request']).parse(mode)
  if (mode === 'pull-request' && !(octokit?.rest?.pulls && owner && repo)) {
    throw new Error('Pull request publication requires an Octokit client, owner, and repo')
  }

  async function resolveProjection(artifact) {
    if (!project) return new Map()
    const mapped = await project(structuredClone(artifact))
    if (mapped == null) return new Map()
    let entries
    if (typeof mapped === 'string') {
      const prefix = name.parse(mapped).replace(/\/+$/, '')
      if (!prefix) throw new Error('Invalid projected repository path: ' + mapped)
      entries = Object.entries(artifact.files).map(([file, content]) => [prefix + '/' + file, content])
    } else if (typeof mapped === 'object' && !Array.isArray(mapped)) {
      entries = Object.entries(mapped)
    } else {
      throw new TypeError('Projected files must be a directory path, file map, or null')
    }
    const result = new Map()
    const seenLower = new Set()
    for (const [rawPath, content] of entries) {
      const path = validateProjectedPath(rawPath)
      if (typeof content !== 'string') throw new TypeError('Projected file content must be a string: ' + path)
      const lower = path.toLowerCase()
      if (seenLower.has(lower)) throw new Error('Duplicate projected path: ' + path)
      seenLower.add(lower)
      result.set(path, content)
    }
    return new Map([...result.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  }

  async function resolveOwnedPaths(storage, allowedOwners, candidatePaths) {
    const verified = new Set()
    for (const path of candidatePaths) {
      const claim = await storage.getItem(projectionKey(path))
      if (!claim || allowedOwners.has(JSON.stringify([claim.scope, claim.id]))) verified.add(path)
    }
    return verified
  }

  async function checkProjectedPaths(git, storage, scope, ownerId, nextFiles, allowedOwners, candidateOwnedPaths) {
    const owned = await resolveOwnedPaths(storage, allowedOwners, candidateOwnedPaths)
    if (nextFiles.size) {
      const tracked = (await git.raw(['ls-files', '-z'])).split('\0').filter(Boolean)
      const occupied = new Set(tracked.filter(path => !path.startsWith('dryrag/') && !owned.has(path)).map(path => path.toLowerCase()))
      for (const path of nextFiles.keys()) {
        const existingClaim = await storage.getItem(projectionKey(path))
        if (existingClaim && !allowedOwners.has(JSON.stringify([existingClaim.scope, existingClaim.id]))) {
          throw new Error('Projected path conflicts with an existing path on the target branch: ' + path)
        }
        const lower = path.toLowerCase()
        const parts = lower.split('/')
        const parentConflict = parts.slice(0, -1).some((_, i) => occupied.has(parts.slice(0, i + 1).join('/')))
        let childConflict = false
        for (const existing of occupied) {
          if (existing.startsWith(lower + '/')) {
            childConflict = true
            break
          }
        }
        if (occupied.has(lower) || parentConflict || childConflict) {
          throw new Error('Projected path conflicts with an existing path on the target branch: ' + path)
        }
        occupied.add(lower)
      }
    }
    const nextLower = new Set([...nextFiles.keys()].map(path => path.toLowerCase()))
    const claims = [...nextFiles.keys()].map(path => [projectionKey(path), { scope, id: ownerId, path }])
    const obsolete = [...owned].filter(path => !nextFiles.has(path)).sort()
    const remove = obsolete.flatMap(path => nextLower.has(path.toLowerCase())
      ? [path]
      : [path, toPath(projectionKey(path))])
    return { files: [...nextFiles.entries()], claims, remove, projected: [...nextFiles.keys()] }
  }
  const targetRef = 'refs/heads/' + branch
  let replica = null
  let syncing = null
  let readers = 0
  let idle = null
  let closed = false

  async function waitReadersIdle() {
    while (readers > 0) {
      idle ??= Promise.withResolvers()
      await idle.promise
    }
  }

  function releaseReader() {
    readers--
    if (readers === 0 && idle) {
      const pending = idle
      idle = null
      pending.resolve()
    }
  }

  // Keep one read checkout synchronized with the remote branch tip instead of
  // cloning the repository on every search, head lookup, and passage read.
  function syncReplica() {
    if (closed) return Promise.reject(new Error('Git publisher is closed'))
    return syncing ??= (async () => {
      if (!replica) {
        const temporary = directory === undefined
        const dir = temporary ? await mkdtemp(join(tmpdir(), 'dryrag-git-read-')) : directory
        let onExit
        let releaseCache
        if (temporary) {
          onExit = () => rmSync(dir, { recursive: true, force: true })
          process.once('exit', onExit)
        }
        try {
          let initialized = false
          if (!temporary) {
            const { default: lockfile } = await import('proper-lockfile')
            await mkdir(dir, { recursive: true })
            releaseCache = await lockfile.lock(dir)
            if ((await readdir(dir)).length) {
              let marker
              try {
                marker = JSON.parse(await readFile(join(dir, readCacheMarker), 'utf8'))
              } catch { /* missing or unreadable cache marker */ }
              if (marker?.version !== 1 || marker.remote !== remote || marker.branch !== branch) {
                throw new Error('Refusing to use unrecognized Git read cache directory: ' + dir)
              }
              initialized = true
            }
          }
          const git = simpleGit(dir, { allowConfig: ['core.symlinks'] })
          if (!initialized) {
            await git.clone(remote, '.', ['--depth=1', '--single-branch', '--branch', branch, '--no-tags', '--config', 'core.symlinks=false'])
            if (!temporary) {
              await writeFile(join(dir, readCacheMarker), JSON.stringify({ version: 1, remote, branch }))
            }
          } else {
            await git.revparse(['--verify', 'HEAD'])
            await git.raw(['-c', 'core.symlinks=false', 'reset', '--hard', 'HEAD'])
            await git.clean('fdx')
          }
          const storage = createStorage({ driver: fsDriver({ base: dir }) })
          const oid = (await git.revparse(['HEAD'])).trim()
          replica = { dir, temporary, onExit, releaseCache, git, storage, oid, verified: !initialized, scopes: new Map() }
          if (!initialized) return replica
        } catch (error) {
          if (temporary) {
            process.off('exit', onExit)
            await rm(dir, { recursive: true, force: true })
          }
          await releaseCache?.()
          throw error
        }
      }
      const remoteTip = (await replica.git.listRemote(['--heads', remote, targetRef])).trim().split(/\s+/)[0]
      if (!remoteTip) throw new Error('Target branch is absent from remote: ' + branch)
      if (remoteTip !== replica.oid) {
        await replica.git.raw(['fetch', '--depth=1', '--no-tags', remote, '+' + targetRef + ':refs/dryrag/target'])
        await waitReadersIdle()
        replica.verified = false
        replica.oid = null
        replica.scopes.clear()
        await replica.git.raw(['-c', 'core.symlinks=false', 'reset', '--hard', 'refs/dryrag/target'])
        await replica.git.clean('fdx')
        replica.oid = (await replica.git.revparse(['HEAD'])).trim()
      }
      replica.verified = true
      return replica
    })().finally(() => { syncing = null })
  }

  async function withSynced(work) {
    for (;;) {
      const state = await syncReplica()
      if (closed) throw new Error('Git publisher is closed')
      if (syncing) continue
      readers++
      try {
        return await work(state)
      } finally {
        releaseReader()
      }
    }
  }

  // Each write sees one isolated commit. Concurrent writers can use the same publisher.
  async function snapshot(work) {
    const directory = await mkdtemp(join(tmpdir(), 'dryrag-git-'))
    try {
      const git = simpleGit(directory, { allowConfig: ['core.symlinks'] })
      await git.clone(remote, '.', ['--depth=1', '--single-branch', '--branch', branch, '--no-tags', '--config', 'core.symlinks=false'])
      const storage = createStorage({ driver: fsDriver({ base: directory }) })
      try {
        return await work(git, storage, directory)
      } finally {
        await storage.dispose()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  async function read(input) {
    const { scope, id, revision } = identity.parse(input)
    if (revision) {
      // Published revisions on the target branch are immutable. Serve a revision
      // already present in the synced checkout without another remote check.
      if (replica?.verified && !syncing && !closed) {
        readers++
        let cached
        try {
          cached = await replica.storage.getItem(revisionKey(scope, id, revision))
        } finally {
          releaseReader()
        }
        if (cached) return cached
      }
      return withSynced(({ storage }) => storage.getItem(revisionKey(scope, id, revision)))
    }
    return withSynced(async ({ storage }) => {
      let head = await storage.getItem(headKey(scope, id))
      if (!head) return null
      const visited = new Set()
      while (head.alias) {
        if (visited.has(head.id)) throw new Error('Alias cycle in the target branch')
        visited.add(head.id)
        head = await storage.getItem(headKey(scope, head.alias))
        if (!head) throw new Error('Alias target is absent from the target branch')
      }
      const artifact = await storage.getItem(revisionKey(scope, head.id, z.uuid().parse(head.revision)))
      if (!artifact) throw new Error('Published revision unavailable on the target branch')
      return artifact
    })
  }

  async function list({ scope }) {
    const parsed = name.parse(scope)
    return withSynced(async ({ git, storage, scopes }) => {
      let pending = scopes.get(parsed)
      if (!pending) {
        pending = (async () => {
          const prefix = toPath(headPrefix(parsed))
          const paths = await git.raw(['ls-files', '-z', '--', prefix])
          const keys = paths.split('\0').filter(Boolean).map(path => path.replaceAll('/', ':'))
          return (await storage.getItems(keys)).map(({ value }) => ({
            ...artifactSummary.parse(value), ...(value.alias && { alias: value.alias })
          }))
        })()
        scopes.set(parsed, pending)
        pending.catch(() => { if (scopes.get(parsed) === pending) scopes.delete(parsed) })
      }
      return structuredClone(await pending)
    })
  }

  async function proposal(head, revision, previousRevision) {
    const pulls = octokit.rest.pulls
    const query = { owner, repo, base: branch, head: owner + ':' + head, state: 'all' }
    let [pr] = (await pulls.list(query)).data
    if (!pr) {
      try {
        pr = (await pulls.create({ owner, repo, base: branch, head, title: 'Publish DRYRAG revision ' + revision })).data
      } catch (error) {
        // Another worker or a lost response may have already created the request.
        pr = (await pulls.list(query)).data[0]
        if (!pr) throw error
      }
    }
    if (pr.state === 'closed') {
      // Only a fresh read of the target branch can confirm publication.
      return { status: 'conflict', revision: previousRevision, reason: 'proposal-closed', pullRequest: pr.number }
    }
    return { status: 'proposed', revision, pullRequest: pr.number, url: pr.html_url }
  }

  async function apply(operation, revision, plan) {
    const destination = mode === 'direct' ? branch : 'dryrag/' + digest(JSON.stringify([branch, ...operation]))
    const ref = 'refs/heads/' + destination
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await snapshot(async (git, storage, workDir) => {
        const { done, changes, files = [], remove = [], previousRevision } = await plan(git, storage)
        if (done) return done
        const base = (await git.revparse('HEAD')).trim()
        if (remove.length) await git.raw(['--literal-pathspecs', 'rm', '-f', '--ignore-unmatch', '--', ...remove])
        for (const [key, value] of changes) await storage.setItem(key, value)
        for (const [path, content] of files) {
          const target = join(workDir, ...path.split('/'))
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, content)
        }
        const written = [...changes.map(([key]) => toPath(key)), ...files.map(([path]) => path)]
        await git.raw(['--literal-pathspecs', 'add', '-f', '--', ...written])
        if (mode === 'pull-request' && (await git.listRemote(['--heads', 'origin', ref])).trim()) {
          await git.fetch('origin', ref)
          // Compare the same index entries that a fresh proposal would commit. A
          // removed file may now be a directory containing new projected files.
          for (const [key, value] of changes) {
            const stored = JSON.parse(await git.show(['FETCH_HEAD:' + toPath(key)]))
            if (!isDeepStrictEqual(stored, value)) throw new Error('Proposal branch contains a different revision')
          }
          const paths = new Set([...files.map(([path]) => path), ...remove])
          if (paths.size) {
            const diff = await git.raw(['--literal-pathspecs', 'diff', '--cached', '--name-only', '--no-renames', '-z', 'FETCH_HEAD', '--', ...paths])
            if (diff.split('\0').some(path => paths.has(path))) throw new Error('Proposal branch contains different projected files')
          }
          return proposal(destination, revision, previousRevision)
        }
        await git.commit('Publish DRYRAG revision ' + revision)
        const push = ['push']
        if (mode === 'direct') {
          // Reject any move of the observed target, including a rewind that a
          // normal fast-forward push would accept. Keep the update fast-forward.
          if ((await git.revparse(['HEAD^'])).trim() !== base) throw new Error('Publication commit changed its observed base')
          push.push('--force-with-lease=' + ref + ':' + base)
        }
        try {
          await git.raw([...push, 'origin', 'HEAD:' + ref])
        } catch (error) {
          const remoteTip = (await git.listRemote(['--heads', 'origin', ref])).trim().split(/\s+/)[0]
          if (attempt === 3 || !remoteTip || (mode === 'direct' && remoteTip === base)) throw error
          return null
        }
        return mode === 'direct' ? { status: 'published', revision } : proposal(destination, revision, previousRevision)
      })
      if (result) return result
    }
  }

  async function publish({ artifact, expected }) {
    artifact = structuredClone(artifact)
    const head = artifactSummary.parse(artifact)
    const { scope, id, revision } = head
    z.uuid().parse(revision)
    z.uuid().nullable().parse(expected)
    if (head.state !== 'published') throw new Error('Publication requires a validated artifact')
    const nextFiles = await resolveProjection(artifact)
    return apply(['publish', scope, id, revision], revision, async (git, storage) => {
      const key = headKey(scope, id)
      const bytes = revisionKey(scope, id, revision)
      const current = await storage.getItem(key)
      const stored = await storage.getItem(bytes)
      if (stored && !isDeepStrictEqual(stored, artifact)) throw new Error('Revision already contains a different artifact')
      if (current?.revision === revision && !current.alias && stored) return { done: { status: 'published', revision } }
      if (stored || current?.alias || (current?.revision ?? null) !== expected) {
        return { done: { status: 'conflict', revision: current?.revision ?? null } }
      }
      const allowedOwners = new Set([JSON.stringify([scope, id])])
      const { files, claims, remove, projected } = await checkProjectedPaths(
        git, storage, scope, id, nextFiles, allowedOwners, current?.projected ?? []
      )
      const nextHead = projected.length ? { ...head, projected } : head
      return { changes: [[bytes, artifact], [key, nextHead], ...claims], files, remove, previousRevision: expected }
    })
  }

  async function reconcile({ scope, canonical, duplicate, artifact }) {
    name.parse(scope)
    observed.parse(canonical)
    observed.parse(duplicate)
    if (canonical.id === duplicate.id) throw new Error('Select two different artifacts')
    const merged = artifact && artifactSummary.parse(artifact)
    const revision = merged ? z.uuid().parse(merged.revision) : canonical.revision
    if (merged && (merged.id !== canonical.id || merged.scope !== scope || artifact.parentRevision !== canonical.revision ||
        revision === canonical.revision || merged.state !== 'published')) throw new Error('Invalid merge revision')
    const nextFiles = merged ? await resolveProjection(artifact) : new Map()
    return apply(['alias', scope, canonical.id, canonical.revision, duplicate.id, duplicate.revision, revision], revision, async (git, storage) => {
      const loserKey = headKey(scope, duplicate.id)
      const winner = await storage.getItem(headKey(scope, canonical.id))
      const loser = await storage.getItem(loserKey)
      const bytes = merged && revisionKey(scope, canonical.id, revision)
      const stored = merged && await storage.getItem(bytes)
      if (stored && !isDeepStrictEqual(stored, artifact)) throw new Error('Merge revision contains different bytes')
      if (merged && stored && winner?.revision === revision && loser?.alias === canonical.id && loser.revision === duplicate.revision) {
        return { done: { status: 'published', revision } }
      }
      if (stored || winner?.revision !== canonical.revision || loser?.revision !== duplicate.revision ||
          winner.alias || (loser.alias && loser.alias !== winner.id) ||
          winner.kind !== loser.kind || winner.catalog !== loser.catalog) {
        return { done: { status: 'conflict', revision: winner?.revision ?? null } }
      }
      if (loser.alias && !merged) return { done: { status: 'published', revision: winner.revision } }
      const { projected: loserProjected = [], ...loserBase } = loser
      const changes = [[loserKey, { ...loserBase, alias: winner.id }]]
      const allowedOwners = new Set([
        JSON.stringify([scope, canonical.id]),
        JSON.stringify([scope, duplicate.id])
      ])
      if (merged) {
        if (winner.kind !== merged.kind || winner.catalog !== merged.catalog) throw new Error('Incompatible merged artifact')
        const owned = [...(winner.projected ?? []), ...loserProjected]
        const { files, claims, remove, projected } = await checkProjectedPaths(
          git, storage, scope, canonical.id, nextFiles, allowedOwners, owned
        )
        const nextWinner = projected.length ? { ...merged, projected } : merged
        changes.push([bytes, artifact], [headKey(scope, winner.id), nextWinner], ...claims)
        return { changes, files, remove, previousRevision: winner.revision }
      }
      if (mode === 'pull-request') {
        // Touch both observed heads. A default Git merge then detects edits to either
        // one-line head record while the proposal is under review.
        changes.push([headKey(scope, winner.id), { ...winner, lastAlias: { id: loser.id, revision: loser.revision } }])
      }
      const winnerOwned = new Set(winner.projected ?? [])
      const winnerOwnedLower = new Set((winner.projected ?? []).map(path => path.toLowerCase()))
      const verifiedLoser = await resolveOwnedPaths(storage, new Set([JSON.stringify([scope, duplicate.id])]), loserProjected)
      const obsolete = [...verifiedLoser].filter(path => !winnerOwned.has(path)).sort()
      const remove = obsolete.flatMap(path => winnerOwnedLower.has(path.toLowerCase())
        ? [path]
        : [path, toPath(projectionKey(path))])
      return { changes, remove, previousRevision: winner.revision }
    })
  }
  async function checkProposal(identity, proposed) {
    const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: proposed.pullRequest })
    if (data.state === 'open') return proposed
    const published = await read({ ...identity, revision: proposed.revision })
    if (published) return { status: 'published', revision: published.revision }
    return { status: 'conflict', revision: (await read(identity))?.revision ?? null,
      reason: 'proposal-closed', pullRequest: proposed.pullRequest }
  }
  async function close() {
    closed = true
    try { await syncing } catch {}
    await waitReadersIdle()
    if (!replica) return
    const current = replica
    replica = null
    if (current.onExit) process.off('exit', current.onExit)
    try {
      await current.storage.dispose()
    } finally {
      if (current.temporary) await rm(current.dir, { recursive: true, force: true })
      await current.releaseCache?.()
    }
  }

  return { publish, reconcile, read, list, close, ...(octokit?.rest?.pulls?.get && { checkProposal }) }
}

export async function gitPlugin(host, options) {
  const publisher = createGitPublisher(options)
  host.onClose(() => publisher.close())
  host.dryragOptions.publisher = publisher
}
