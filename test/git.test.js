import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, chmod, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { simpleGit } from 'simple-git'
import { createDryrag } from 'dryrag'
import { createGitPublisher } from 'dryrag/git'
import { openDiskStore } from 'dryrag/disk'
import { headKey } from '../src/keys.js'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-git-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const remote = join(directory, 'remote.git')
  const checkout = join(directory, 'checkout')
  await mkdir(checkout)
  const git = simpleGit(checkout)
  await git.raw(['init', '--initial-branch=main', '--bare', remote])
  await git.init(['--initial-branch=main'])
  await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Start fixture'])
  await git.addRemote('origin', remote)
  await git.push('origin', 'main')
  // Set an identity for temporary publisher checkouts in this test process.
  for (const role of ['AUTHOR', 'COMMITTER']) {
    for (const [field, value] of [['NAME', 'Fixture'], ['EMAIL', 'fixture@example.invalid']]) {
      const variable = 'GIT_' + role + '_' + field
      const original = process.env[variable]
      process.env[variable] = value
      t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original })
    }
  }
  return { remote, checkout, git, publisher: createGitPublisher({ remote }) }
}

function artifact(id, description = 'Render aircraft gates') {
  return { scope: 'a/b', kind: 'view', id, description, revision: randomUUID(), files: { 'view.json': '{}' } }
}

test('direct Git publication retries, resolves racing creates, and retains disk-compatible history', async t => {
  const { remote, checkout, git, publisher } = await fixture(t)
  const first = artifact('a')
  const hook = join(remote, 'hooks', 'pre-receive')
  await writeFile(hook, '#!/bin/sh\nexit 1\n')
  await chmod(hook, 0o755)
  await assert.rejects(publisher.publish({ artifact: first, expected: null }))
  assert.equal(await publisher.read(first), null)
  await rm(hook)
  const other = artifact('a', 'Competing revision')
  const race = await Promise.all([first, other].map(item => publisher.publish({ artifact: item, expected: null })))
  assert.deepEqual(race.map(r => r.status).sort(), ['conflict', 'published'])
  const winner = first.revision === race.find(r => r.status === 'published').revision ? first : other
  assert.deepEqual(await publisher.publish({ artifact: winner, expected: null }), { status: 'published', revision: winner.revision })
  const newer = artifact('a', 'Show updated gates')
  assert.equal((await publisher.publish({ artifact: newer, expected: winner.revision })).status, 'published')
  assert.deepEqual(await publisher.read(winner), winner)
  assert.deepEqual(await publisher.read({ scope: 'a/b', id: 'a' }), newer)
  assert.deepEqual((await publisher.list({ scope: 'a/b' })).map(h => h.revision), [newer.revision])
  await git.pull('origin', 'main', ['--ff-only'])
  assert.equal(JSON.parse(await readFile(join(checkout, ...headKey('a/b', 'a').split(':')))).revision, newer.revision)
  await assert.rejects(publisher.publish({ artifact: { ...newer, files: {} }, expected: newer.revision }), /different artifact/)
})

test('PR publication recovers a lost response, returns one proposal and reads only merged content', async t => {
  const { remote, git, publisher } = await fixture(t)
  const original = artifact('ui')
  await publisher.publish({ artifact: original, expected: null })
  let pr
  let fail = true
  const pulls = {
    async get() { return { data: pr } },
    async list({ base, head }) {
      assert.equal(base, 'main')
      assert.match(head, /^org:dryrag\/[a-f0-9]{64}$/)
      if (pr && fail) throw new Error('Interrupted response')
      return { data: pr ? [pr] : [] }
    },
    async create({ head }) {
      assert.equal(pr, undefined, 'A retry must find the existing request')
      pr = { state: 'open', number: 41, head, html_url: 'https://example.invalid/pr/41' }
      throw new Error('Interrupted response')
    }
  }
  const review = createGitPublisher({ remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'org', repo: 'demo' })
  const next = artifact('ui', 'Fix gate label')
  const submission = { artifact: next, expected: original.revision }
  await assert.rejects(review.publish(submission), /Interrupted response/)
  fail = false
  assert.equal((await review.publish(submission)).pullRequest, 41)
  const proposed = await review.publish(submission)
  assert.equal(proposed.status, 'proposed')
  pr.state = 'closed'
  assert.deepEqual(await review.checkProposal({ scope: next.scope, id: next.id }, proposed),
    { status: 'conflict', revision: original.revision, reason: 'proposal-closed', pullRequest: 41 })
  assert.equal((await review.publish(submission)).revision, original.revision)
  pr.state = 'open'
  assert.equal(await review.read(next), null)
  assert.deepEqual(await review.read({ scope: next.scope, id: next.id }), original)
  await git.fetch('origin', 'refs/heads/' + pr.head)
  await git.push('origin', 'FETCH_HEAD:refs/heads/main')
  assert.deepEqual(await review.read(next), next)
  assert.equal((await review.publish(submission)).status, 'published')
})

test('alias publication checks both revisions, keeps pinned reads, and converges on retry', async t => {
  const { publisher } = await fixture(t)
  const canonical = artifact('canonical')
  const duplicate = artifact('duplicate')
  await Promise.all([canonical, duplicate].map(artifact => publisher.publish({ artifact, expected: null })))
  const observed = { scope: canonical.scope, canonical, duplicate }
  assert.equal((await publisher.reconcile({ ...observed, duplicate: { ...duplicate, revision: randomUUID() } })).status, 'conflict')
  assert.equal((await publisher.reconcile(observed)).status, 'published')
  assert.equal((await publisher.reconcile(observed)).status, 'published')
  assert.deepEqual(await publisher.read({ scope: duplicate.scope, id: duplicate.id }), canonical)
  assert.deepEqual(await publisher.read(duplicate), duplicate)
  assert.equal((await publisher.publish({ artifact: artifact('duplicate'), expected: duplicate.revision })).status, 'conflict')
})

test('an alias proposal conflicts on merge when the observed canonical revision changes', async t => {
  const { remote, git, publisher } = await fixture(t)
  const canonical = artifact('a')
  const duplicate = artifact('b')
  await Promise.all([canonical, duplicate].map(artifact => publisher.publish({ artifact, expected: null })))
  let proposalHead
  const pulls = {
    async list() { return { data: [] } },
    async create({ head }) { proposalHead = head; return { data: { number: 1, state: 'open' } } }
  }
  const review = createGitPublisher({ remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'acme', repo: 'test' })
  assert.equal((await review.reconcile({ scope: canonical.scope, canonical, duplicate })).status, 'proposed')
  const change = artifact('a', 'New contract')
  await publisher.publish({ artifact: change, expected: canonical.revision })
  await git.pull('origin', 'main', ['--ff-only'])
  await git.fetch('origin', 'refs/heads/' + proposalHead)
  await assert.rejects(git.merge(['--no-edit', 'FETCH_HEAD']), /conflict/i)
  assert.deepEqual(await review.read({ scope: duplicate.scope, id: duplicate.id }), duplicate)
})

test('two library clients join one Git proposal and discover its merge', async t => {
  const { remote, git } = await fixture(t)
  let pr
  let calls = 0
  const pulls = {
    async list() { return { data: pr ? [pr] : [] } },
    async create({ head }) { pr = { number: 7, state: 'open', head }; return { data: pr } }
  }
  const publisher = createGitPublisher({ remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'org', repo: 'test' })
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-proposal-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = await openDiskStore(directory)
  t.after(() => store.close())
  const agent = () => createDryrag({ ...store, publisher, assess: () => ({ state: 'fresh' }), validate() {},
    generate() { calls++; return { description: 'Render a reservation', files: { 'view.json': '{}' } } } })
  const request = { scope: 'library', kind: 'view', key: 'reservation', intent: 'Show my reservation' }
  const first = await agent().resolve({ ...request, persist: 'background' })
  assert.equal(first.status, 'pending')
  assert.equal((await first.persistence).status, 'proposed')
  const second = agent()
  const next = await second.resolve(request)
  assert.equal(next.status, 'proposed')
  assert.equal(next.pullRequest, 7)
  assert.equal((await second.work(first.work)).status, 'proposed')
  assert.equal(await second.read(first.work), null)
  await git.fetch('origin', 'refs/heads/' + pr.head)
  await git.push('origin', 'FETCH_HEAD:refs/heads/main')
  assert.equal((await second.work(first.work)).status, 'published')
  assert.equal((await second.resolve(request)).action, 'reused')
  assert.equal((await second.read(first.work)).revision, first.work.revision)
  assert.equal(calls, 1)
})

test('a validated merge publishes both heads and one immutable revision in the same Git commit', async t => {
  const { publisher } = await fixture(t)
  const { createDryrag } = await import('dryrag')
  const { openDiskStore } = await import('dryrag/disk')
  const dir = await mkdtemp(join(tmpdir(), 'dryrag-merge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = await openDiskStore(dir)
  t.after(store.close)
  const library = createDryrag({ ...store, publisher, validate({ artifact }) {
    if (!artifact.files['ui.json']) throw new Error('Missing UI spec')
  } })
  const scope = 'travel'
  const draft = { kind: 'ui', description: 'Render flight info', files: { 'ui.json': '{}' } }
  const first = await library.cas({ scope, id: 'flight', expected: null, artifact: draft })
  const second = await library.cas({ scope, id: 'gate', expected: null, artifact: draft })
  const request = { scope, canonical: first.artifact, duplicate: second.artifact }
  await assert.rejects(library.reconcile({ ...request, artifact: { ...draft, files: { text: 'invalid' } } }), /Missing UI/)
  const files = { ...draft.files, 'gate-format.txt': 'Terminal and gate' }
  const proposal = { ...request, artifact: { ...draft, files } }
  const result = await library.reconcile(proposal)
  assert.equal(result.status, 'published')
  assert.deepEqual(await library.reconcile(proposal), result)
  assert.deepEqual((await library.read({ scope, id: 'gate' })).files, files)
  assert.equal((await library.read({ scope, id: 'flight' })).revision, result.revision)
  assert.deepEqual(await library.read(second.artifact), second.artifact)
})
