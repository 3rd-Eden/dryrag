import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { simpleGit } from 'simple-git'
import { createStorage } from 'unstorage'
import fsDriver from 'unstorage/drivers/fs-lite'
import { z } from 'zod'
import { digest, headKey, headPrefix, revisionKey } from './keys.js'
import { artifactSummary } from './summary.js'
import { definePlugin } from './plugins.js'

const name = z.string().trim().min(1)
const identity = z.object({ scope: name, id: name, revision: z.uuid().optional() })
const observed = z.object({ id: name, revision: z.uuid() })
const toPath = key => key.replaceAll(':', '/')

export function createGitPublisher({ remote, branch = 'main', mode = 'direct', octokit, owner, repo }) {
  name.parse(remote)
  name.parse(branch)
  z.enum(['direct', 'pull-request']).parse(mode)
  if (mode === 'pull-request' && !(octokit?.rest?.pulls && owner && repo)) {
    throw new Error('Pull request publication requires an Octokit client, owner, and repo')
  }

  // Each operation sees one commit. Concurrent callers can use the same publisher.
  async function snapshot(work) {
    const directory = await mkdtemp(join(tmpdir(), 'dryrag-git-'))
    try {
      const git = simpleGit(directory, { allowConfig: ['core.symlinks'] })
      await git.clone(remote, '.', ['--depth=1', '--single-branch', '--branch', branch, '--no-tags', '--config', 'core.symlinks=false'])
      const storage = createStorage({ driver: fsDriver({ base: directory }) })
      try {
        return await work(git, storage)
      } finally {
        await storage.dispose()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  async function read(input) {
    const { scope, id, revision } = identity.parse(input)
    return snapshot(async (_git, storage) => {
      if (revision) return storage.getItem(revisionKey(scope, id, revision))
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
    return snapshot(async (git, storage) => {
      const prefix = toPath(headPrefix(name.parse(scope)))
      const paths = await git.raw(['ls-files', '-z', '--', prefix])
      const keys = paths.split('\0').filter(Boolean).map(path => path.replaceAll('/', ':'))
      return (await storage.getItems(keys)).map(row => row.value)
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
      const result = await snapshot(async (git, storage) => {
        const { done, changes, previousRevision } = await plan(storage)
        if (done) return done
        if (mode === 'pull-request' && (await git.listRemote(['--heads', 'origin', ref])).trim()) {
          await git.fetch('origin', ref)
          for (const [key, value] of changes) {
            const existing = JSON.parse(await git.show(['FETCH_HEAD:' + toPath(key)]))
            if (!isDeepStrictEqual(existing, value)) throw new Error('Proposal branch contains a different revision')
          }
          return proposal(destination, revision, previousRevision)
        }
        const base = (await git.revparse('HEAD')).trim()
        for (const [key, value] of changes) await storage.setItem(key, value)
        await git.add(['-f', '--', ...changes.map(([key]) => toPath(key))])
        await git.commit('Publish DRYRAG revision ' + revision)
        try {
          // A regular push cannot replace a competing commit on the target.
          await git.raw(['push', 'origin', 'HEAD:' + ref])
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
    return apply(['publish', scope, id, revision], revision, async storage => {
      const key = headKey(scope, id)
      const bytes = revisionKey(scope, id, revision)
      const current = await storage.getItem(key)
      const stored = await storage.getItem(bytes)
      if (stored && !isDeepStrictEqual(stored, artifact)) throw new Error('Revision already contains a different artifact')
      if (current?.revision === revision && !current.alias && stored) return { done: { status: 'published', revision } }
      if (stored || current?.alias || (current?.revision ?? null) !== expected) {
        return { done: { status: 'conflict', revision: current?.revision ?? null } }
      }
      return { changes: [[bytes, artifact], [key, head]], previousRevision: expected }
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
    return apply(['alias', scope, canonical.id, canonical.revision, duplicate.id, duplicate.revision, revision], revision, async storage => {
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
      const changes = [[loserKey, { ...loser, alias: winner.id }]]
      if (merged) {
        if (winner.kind !== merged.kind || winner.catalog !== merged.catalog) throw new Error('Incompatible merged artifact')
        changes.push([bytes, artifact], [headKey(scope, winner.id), merged])
      } else if (mode === 'pull-request') {
        // Touch both observed heads. A default Git merge then detects edits to either
        // one-line head record while the proposal is under review.
        changes.push([headKey(scope, winner.id), { ...winner, lastAlias: { id: loser.id, revision: loser.revision } }])
      }
      return { changes, previousRevision: winner.revision }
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
  return { publish, reconcile, read, list, ...(octokit?.rest?.pulls?.get && { checkProposal }) }
}

export function gitPlugin(options) {
  return definePlugin({ name: 'git', provides: { publisher: createGitPublisher(options) } })
}
