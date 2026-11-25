import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readdir, rename, rm, writeFile, chmod, readFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { simpleGit } from 'simple-git'
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'
import { createGitPublisher, gitPlugin } from 'dryrag/git'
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
  const publisher = createGitPublisher({ remote })
  t.after(() => publisher.close())
  return { remote, checkout, git, publisher }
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
  t.after(() => review.close())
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
  t.after(() => review.close())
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
  t.after(() => publisher.close())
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

test('reconciliation settles a merged proposal even after the target advances', async t => {
  const { remote, git, publisher } = await fixture(t)
  const canonical = artifact('canonical')
  const duplicate = artifact('duplicate')
  await publisher.publish({ artifact: duplicate, expected: null })
  const proposals = new Map()
  const pulls = {
    async list({ head }) { const pr = proposals.get(head); return { data: pr ? [pr] : [] } },
    async create({ head }) {
      const pr = { number: proposals.size + 1, state: 'open', head }
      proposals.set('org:' + head, pr)
      return { data: pr }
    }
  }
  const review = createGitPublisher({ remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'org', repo: 'test' })
  t.after(() => review.close())
  const storage = createStorage()
  const library = createDryrag({ storage, publisher: review, withClaim: (_identity, work) => work(), validate() {} })
  const { scope, id } = canonical
  const proposed = await library.cas({ scope, id, expected: null, artifact: canonical })
  const staged = { id, revision: proposed.revision }
  assert.equal(proposed.status, 'proposed')
  assert.deepEqual(await library.reconcile({ scope, canonical: staged, duplicate }), { status: 'conflict' })

  const [create] = proposals.values()
  await git.fetch('origin', 'refs/heads/' + create.head)
  await git.push('origin', 'FETCH_HEAD:refs/heads/main')
  const current = artifact(id, 'Updated contract')
  await publisher.publish({ artifact: current, expected: proposed.revision })

  const found = await library.search({ scope, key: id })
  assert.equal(found.action, 'reuse')
  assert.equal(found.match.revision, current.revision)
  const alias = await library.reconcile({ scope, canonical: current, duplicate })
  assert.equal(alias.status, 'proposed')
  assert.equal((await library.search({ scope, key: id })).match.revision, current.revision)
  assert.deepEqual(await library.work({ scope, ...staged }), { status: 'published', revision: staged.revision })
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

test('a persistent checkout has one active reader and survives failed initialization', async t => {
  const { remote } = await fixture(t)
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-cache-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const wrongBranch = createGitPublisher({ remote, branch: 'missing', directory })
  await assert.rejects(wrongBranch.list({ scope: 'catalog' }))
  await wrongBranch.close()
  assert.deepEqual(await readdir(directory), [])

  const readers = [0, 1].map(() => createGitPublisher({ remote, directory }))
  try {
    const results = await Promise.allSettled(readers.map(reader => reader.list({ scope: 'catalog' })))
    const owner = results.findIndex(result => result.status === 'fulfilled')
    assert.ok(owner >= 0)
    assert.equal(results[1 - owner].reason?.code, 'ELOCKED')
    assert.deepEqual(await readers[owner].list({ scope: 'catalog' }), [])
    await readers[owner].close()
    assert.deepEqual(await readers[1 - owner].list({ scope: 'catalog' }), [])
  } finally {
    await Promise.all(readers.map(reader => reader.close()))
  }
})

test('a reopened cache verifies the target before serving pinned revisions', async t => {
  const { remote, publisher } = await fixture(t)
  const item = artifact('flight')
  await publisher.publish({ artifact: item, expected: null })
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-warm-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = createGitPublisher({ remote, directory })
  try {
    assert.equal((await first.read(item)).revision, item.revision)
  } finally {
    await first.close()
  }

  await rename(remote, remote + '.offline')
  const restarted = createGitPublisher({ remote, directory })
  try {
    await assert.rejects(restarted.read(item))
    await assert.rejects(restarted.read(item))
    await rename(remote + '.offline', remote)
    assert.equal((await restarted.read(item)).revision, item.revision)
    await rename(remote, remote + '.offline')
    assert.equal((await restarted.read(item)).revision, item.revision)
  } finally {
    await restarted.close()
  }
})

test('passage indexing and repeated searches reuse one Git read checkout and fetch only when the branch moves', async t => {
  const { remote, publisher: writer } = await fixture(t)
  const scope = 'catalog'
  const firstSkills = await Promise.all(['alpha', 'beta', 'gamma', 'delta'].map(async id => {
    const line = `export function call_${id}_endpoint() {}`
    const item = {
      scope, kind: 'skill', id, revision: randomUUID(), description: `Use the ${id} service`,
      files: { 'SKILL.md': `# ${id}\n\n${line}\n`, 'references/api.md': line },
      passages: [{ file: 'references/api.md', label: `call_${id}_endpoint`, span: [0, line.length] }]
    }
    assert.equal((await writer.publish({ artifact: item, expected: null })).status, 'published')
    return item
  }))

  const shimDir = await mkdtemp(join(tmpdir(), 'dryrag-git-shim-'))
  t.after(() => rm(shimDir, { recursive: true, force: true }))
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const logFile = join(shimDir, 'git.log')
  const wrapper = join(shimDir, 'git')
  await writeFile(wrapper, `#!/bin/sh\necho "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`)
  await chmod(wrapper, 0o755)
  await writeFile(logFile, '')
  const originalPath = process.env.PATH
  process.env.PATH = shimDir + delimiter + originalPath
  t.after(() => { process.env.PATH = originalPath })

  async function commandCounts() {
    const lines = (await readFile(logFile, 'utf8')).split('\n').filter(Boolean)
    await writeFile(logFile, '')
    const subcommand = line => line.split(/\s+/).find(token => !token.startsWith('-') && token !== 'core.symlinks=false')
    const commands = lines.map(subcommand)
    return {
      clone: commands.filter(cmd => cmd === 'clone').length,
      fetch: commands.filter(cmd => cmd === 'fetch').length,
      lsRemote: commands.filter(cmd => cmd === 'ls-remote').length
    }
  }

  const cacheDir = join(shimDir, 'replica')
  const openReader = () => createDryrag({
    storage: createStorage(),
    retrievalOptions: { indexPassageText: true },
    plugins: async host => { host.use(gitPlugin, { remote, directory: cacheDir }) }
  })

  const firstReader = await openReader()
  try {
    const [alphaSearch, gammaSearch] = await Promise.all([
      firstReader.search({ scope, kind: 'skill', intent: 'call_alpha_endpoint' }),
      firstReader.search({ scope, kind: 'skill', intent: 'call_gamma_endpoint' })
    ])
    assert.equal(alphaSearch.candidates[0].id, 'alpha')
    assert.equal(gammaSearch.candidates[0].id, 'gamma')
    const excerpt = await firstReader.read(alphaSearch.candidates[0], alphaSearch.candidates[0].passages[0])
    assert.equal(excerpt, 'export function call_alpha_endpoint() {}')
    assert.equal((await firstReader.read({ scope, id: 'beta' })).id, 'beta')
    assert.equal((await firstReader.search({ scope, kind: 'skill', intent: 'call_delta_endpoint' })).candidates[0].id, 'delta')
    const initial = await commandCounts()
    assert.equal(initial.clone, 1)
    assert.equal(initial.fetch, 0)
  } finally {
    await firstReader.close()
  }
  await assert.rejects(firstReader.dryragOptions.publisher.read({ scope, id: 'alpha' }), /closed/)

  // A restarted reader pointing at the same directory skips both clone and fetch when HEAD is unchanged.
  const secondReader = await openReader()
  try {
    assert.equal((await secondReader.search({ scope, kind: 'skill', intent: 'call_beta_endpoint' })).candidates[0].id, 'beta')
    const warm = await commandCounts()
    assert.equal(warm.clone, 0)
    assert.equal(warm.fetch, 0)
    assert.equal(warm.lsRemote, 1)

    const alphaOriginal = firstSkills[0]
    const replacementLine = 'export function call_alpha_v2_endpoint() {}'
    const alphaNext = {
      ...alphaOriginal, revision: randomUUID(),
      files: { 'SKILL.md': `# alpha\n\n${replacementLine}\n`, 'references/api.md': replacementLine },
      passages: [{ file: 'references/api.md', label: 'call_alpha_v2_endpoint', span: [0, replacementLine.length] }]
    }
    assert.equal((await writer.publish({ artifact: alphaNext, expected: alphaOriginal.revision })).status, 'published')
    await writeFile(logFile, '')

    const refreshed = await secondReader.search({ scope, kind: 'skill', intent: 'call_alpha_v2_endpoint' })
    assert.equal(refreshed.candidates[0].revision, alphaNext.revision)
    assert.equal((await secondReader.read(alphaOriginal)).revision, alphaOriginal.revision)
    const afterUpdate = await commandCounts()
    assert.equal(afterUpdate.clone, 0)
    assert.equal(afterUpdate.fetch, 1)
  } finally {
    await secondReader.close()
  }
})

test('project maps readable skill directories into commits and PRs, cleans stale and aliased files, and rejects path collisions', async t => {
  const { remote, checkout, git } = await fixture(t)
  await writeFile(join(checkout, 'README.md'), '# Artifact repository\n')
  await git.add(['README.md'])
  await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add README'])
  await git.push('origin', 'main')

  const slug = id => id.replace(/^@/, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase()
  const publisher = createGitPublisher({
    remote,
    project(item) {
      if (item.kind === 'skill') return 'skills/' + slug(item.id)
      if (item.kind === 'summary') return { [`summaries/${item.id}.json`]: item.files['summary.json'] }
      return null
    }
  })
  t.after(() => publisher.close())

  const scope = 'engineering'
  const v1 = {
    scope, kind: 'skill', id: '@tools/rivet', revision: randomUUID(), description: 'Register plugins',
    files: { 'SKILL.md': '# Rivet v1\n', 'references/legacy.md': 'Legacy hook guide\n', examples: 'One example\n' }
  }
  assert.equal((await publisher.publish({ artifact: v1, expected: null })).status, 'published')
  const summaryItem = {
    scope, kind: 'summary', id: 'tools/rivet', revision: randomUUID(), description: 'Rivet repository summary',
    files: { 'summary.json': '{"name":"rivet"}' }
  }
  assert.equal((await publisher.publish({ artifact: summaryItem, expected: null })).status, 'published')

  await git.pull('origin', 'main', ['--ff-only'])
  assert.equal(await readFile(join(checkout, 'skills/tools-rivet/SKILL.md'), 'utf8'), '# Rivet v1\n')
  assert.equal(await readFile(join(checkout, 'skills/tools-rivet/references/legacy.md'), 'utf8'), 'Legacy hook guide\n')
  assert.equal(await readFile(join(checkout, 'summaries/tools/rivet.json'), 'utf8'), '{"name":"rivet"}')
  assert.equal((await publisher.list({ scope })).find(h => h.id === '@tools/rivet').projected, undefined)

  // A second artifact whose projected path collides with an existing skill or repo file fails before commit.
  const collidingSkill = {
    scope, kind: 'skill', id: 'tools-rivet', revision: randomUUID(), description: 'Colliding slug',
    files: { 'SKILL.md': '# Collision\n' }
  }
  await assert.rejects(publisher.publish({ artifact: collidingSkill, expected: null }), /Projected path conflicts/)
  for (const badPath of ['../outside.md', 'dryrag/heads/override', '.git/hooks/pre-commit', '/abs.md']) {
    const invalid = createGitPublisher({ remote, project: () => ({ [badPath]: 'bad' }) })
    t.after(() => invalid.close())
    await assert.rejects(invalid.publish({ artifact: { ...v1, id: 'bad-' + randomUUID(), revision: randomUUID() }, expected: null }), /projected/i)
  }
  const readmeClobber = createGitPublisher({ remote, project: () => ({ 'README.md': 'overwrite' }) })
  t.after(() => readmeClobber.close())
  await assert.rejects(readmeClobber.publish({ artifact: { ...v1, id: 'readme', revision: randomUUID() }, expected: null }), /Projected path conflicts/)

  // Updating through a pull request projects the new tree and removes obsolete files on the PR branch.
  let pr
  const pulls = {
    async list() { return { data: pr ? [pr] : [] } },
    async create({ head }) { pr = { number: 12, state: 'open', head }; return { data: pr } }
  }
  const prPublisher = createGitPublisher({
    remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'org', repo: 'skills',
    project: item => item.kind === 'skill' ? 'skills/' + slug(item.id) : null
  })
  t.after(() => prPublisher.close())
  const v2 = {
    ...v1, revision: randomUUID(),
    files: { 'SKILL.md': '# Rivet v2\n', 'references/current.md': 'Updated hook guide\n', 'examples/hook.md': 'Hook example\n' }
  }
  const proposed = await prPublisher.publish({ artifact: v2, expected: v1.revision })
  assert.equal(proposed.status, 'proposed')
  assert.equal((await prPublisher.publish({ artifact: v2, expected: v1.revision })).pullRequest, 12)
  await git.fetch('origin', 'refs/heads/' + pr.head)
  assert.equal(await git.show(['FETCH_HEAD:skills/tools-rivet/SKILL.md']), '# Rivet v2\n')
  assert.equal(await git.show(['FETCH_HEAD:skills/tools-rivet/references/current.md']), 'Updated hook guide\n')
  assert.equal(await git.raw(['ls-tree', '-z', 'FETCH_HEAD', '--', 'skills/tools-rivet/references/legacy.md']), '')
  await git.push('origin', 'FETCH_HEAD:refs/heads/main')
  await git.pull('origin', 'main', ['--ff-only'])
  await assert.rejects(readFile(join(checkout, 'skills/tools-rivet/references/legacy.md'), 'utf8'), { code: 'ENOENT' })
  assert.deepEqual(await publisher.read(v1), v1)
  assert.deepEqual(await publisher.read({ scope, id: '@tools/rivet' }), v2)

  // Reconciling a duplicate removes the duplicate's projected directory while keeping pinned reads intact.
  const dup = {
    scope, kind: 'skill', id: 'rivet-legacy', revision: randomUUID(), description: 'Old Rivet guide',
    files: { 'SKILL.md': '# Old Rivet\n' }
  }
  assert.equal((await publisher.publish({ artifact: dup, expected: null })).status, 'published')
  await git.pull('origin', 'main', ['--ff-only'])
  assert.equal(await readFile(join(checkout, 'skills/rivet-legacy/SKILL.md'), 'utf8'), '# Old Rivet\n')

  assert.equal((await publisher.reconcile({ scope, canonical: v2, duplicate: dup })).status, 'published')
  await git.pull('origin', 'main', ['--ff-only'])
  await assert.rejects(readFile(join(checkout, 'skills/rivet-legacy/SKILL.md'), 'utf8'), { code: 'ENOENT' })
  assert.equal(await readFile(join(checkout, 'skills/tools-rivet/SKILL.md'), 'utf8'), '# Rivet v2\n')
  assert.deepEqual(await publisher.read(dup), dup)
  assert.deepEqual(await publisher.read({ scope, id: dup.id }), v2)
})

test('read cache preserves unrecognized checkouts, PR merges reject shared projection claims, and cleanup uses literal pathspecs', async t => {
  const { remote, checkout, git } = await fixture(t)

  // 1. Pointing directory at an existing checkout with untracked work refuses without deleting local files.
  const notePath = join(checkout, 'untracked-note.txt')
  await writeFile(notePath, 'do not delete')
  const unsafeReader = createGitPublisher({ remote, directory: checkout })
  t.after(() => unsafeReader.close())
  await assert.rejects(unsafeReader.list({ scope: 'engineering' }), /Refusing to use unrecognized Git read cache directory/)
  assert.equal(await readFile(notePath, 'utf8'), 'do not delete')

  // A cache created for one branch is also rejected when opened for another branch.
  const validCache = await mkdtemp(join(tmpdir(), 'dryrag-owned-cache-'))
  t.after(() => rm(validCache, { recursive: true, force: true }))
  const ownedReader = createGitPublisher({ remote, directory: validCache })
  assert.deepEqual(await ownedReader.list({ scope: 'engineering' }), [])
  await ownedReader.close()
  const mismatchedReader = createGitPublisher({ remote, branch: 'other', directory: validCache })
  t.after(() => mismatchedReader.close())
  await assert.rejects(mismatchedReader.list({ scope: 'engineering' }), /Refusing to use unrecognized Git read cache directory/)

  // 2. Two PR proposals projecting identical bytes to the same file conflict on merge via per-path ownership claims.
  const prs = new Map()
  let nextPr = 1
  const pulls = {
    async list({ head }) {
      const branchName = head.split(':')[1]
      return { data: prs.has(branchName) ? [prs.get(branchName)] : [] }
    },
    async create({ head }) {
      const pr = { number: nextPr++, state: 'open', head }
      prs.set(head, pr)
      return { data: pr }
    }
  }
  const prPublisher = createGitPublisher({
    remote, mode: 'pull-request', octokit: { rest: { pulls } }, owner: 'org', repo: 'skills',
    project: () => ({ 'shared/guide.md': '# Identical bytes\n' })
  })
  t.after(() => prPublisher.close())
  const propA = await prPublisher.publish({
    artifact: { scope: 'engineering', kind: 'skill', id: 'alpha', revision: randomUUID(), description: 'Alpha', files: { 'SKILL.md': 'a' } },
    expected: null
  })
  const propB = await prPublisher.publish({
    artifact: { scope: 'engineering', kind: 'skill', id: 'beta', revision: randomUUID(), description: 'Beta', files: { 'SKILL.md': 'b' } },
    expected: null
  })
  assert.equal(propA.status, 'proposed')
  assert.equal(propB.status, 'proposed')
  const [branchA, branchB] = [...prs.keys()]

  const mergeDir = await mkdtemp(join(tmpdir(), 'dryrag-merge-check-'))
  t.after(() => rm(mergeDir, { recursive: true, force: true }))
  await simpleGit().clone(remote, mergeDir)
  const mergeGit = simpleGit(mergeDir)
  await mergeGit.fetch('origin', branchA)
  await mergeGit.merge(['FETCH_HEAD'])
  await mergeGit.push('origin', 'main')

  await mergeGit.fetch('origin', branchB)
  await assert.rejects(mergeGit.merge(['FETCH_HEAD']), /CONFLICT|Merge conflict/i)
  await mergeGit.merge(['--abort'])

  // 3. Literal pathspecs prevent wildcard filenames from deleting sibling files on revision cleanup, and magic pathspecs are rejected.
  const magicPublisher = createGitPublisher({ remote, project: () => ({ ':!shared/guide.md': 'bad' }) })
  t.after(() => magicPublisher.close())
  await assert.rejects(magicPublisher.publish({
    artifact: { scope: 'engineering', kind: 'skill', id: 'magic', revision: randomUUID(), description: 'Magic', files: { 'SKILL.md': 'x' } },
    expected: null
  }), /Invalid projected repository path/)

  const literalPublisher = createGitPublisher({
    remote,
    project: item => item.files
  })
  t.after(() => literalPublisher.close())
  const globV1 = {
    scope: 'engineering', kind: 'skill', id: 'glob-test', revision: randomUUID(), description: 'Literal pathspec test',
    files: {
      'skills/glob/keep.md': 'stay\n',
      'skills/glob/[v1].md': 'brackets\n',
      'skills/glob/*.md': 'star\n'
    }
  }
  assert.equal((await literalPublisher.publish({ artifact: globV1, expected: null })).status, 'published')
  const globV2 = {
    ...globV1, revision: randomUUID(),
    files: { 'skills/glob/keep.md': 'stay\n' }
  }
  assert.equal((await literalPublisher.publish({ artifact: globV2, expected: globV1.revision })).status, 'published')
  await mergeGit.pull('origin', 'main', ['--ff-only'])
  assert.equal(await readFile(join(mergeDir, 'skills/glob/keep.md'), 'utf8'), 'stay\n')
  await assert.rejects(readFile(join(mergeDir, 'skills/glob/[v1].md'), 'utf8'), { code: 'ENOENT' })
  await assert.rejects(readFile(join(mergeDir, 'skills/glob/*.md'), 'utf8'), { code: 'ENOENT' })
})

test('direct publication rechecks the expected revision after the target branch is rewound', async t => {
  const { remote, checkout, publisher } = await fixture(t)
  const initial = (await simpleGit(checkout).revparse(['HEAD'])).trim()
  const first = artifact('rewound')
  assert.equal((await publisher.publish({ artifact: first, expected: null })).status, 'published')

  const shimDir = await mkdtemp(join(tmpdir(), 'dryrag-git-rewind-'))
  t.after(() => rm(shimDir, { recursive: true, force: true }))
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const marker = join(shimDir, 'rewind')
  const wrapper = join(shimDir, 'git')
  await writeFile(marker, '')
  await writeFile(wrapper, `#!/bin/sh
if [ "$1" = push ] && [ -f "${marker}" ]; then
  rm "${marker}"
  "${realGit}" -C "${remote}" update-ref refs/heads/main "${initial}" || exit 1
fi
exec "${realGit}" "$@"
`)
  await chmod(wrapper, 0o755)
  const originalPath = process.env.PATH
  process.env.PATH = shimDir + delimiter + originalPath
  t.after(() => { process.env.PATH = originalPath })

  const next = { ...first, revision: randomUUID() }
  assert.deepEqual(await publisher.publish({ artifact: next, expected: first.revision }),
    { status: 'conflict', revision: null })
  assert.equal(await publisher.read({ scope: first.scope, id: first.id }), null)
})

