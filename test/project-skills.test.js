import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { simpleGit } from 'simple-git'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'
import { gitPlugin } from 'dryrag/git'
import { openProjectSkills } from 'dryrag/examples/project-skills'

test('agents find a package by its stored reference and refresh the selected checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-packages-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directories = ['rivet', 'vellum'].map(name => join(root, 'packages', name))
  const [rivet, vellum] = directories
  await Promise.all(directories.map(dir => mkdir(join(dir, 'docs'), { recursive: true })))
  const git = simpleGit(root)
  await git.init()
  async function commit() {
    await git.add(['packages'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Update package evidence'])
  }
  const manifest = { name: '@tools/rivet', version: '1.2.0', description: 'Host extensions.', exports: './index.js' }
  const setup = 'const host = new Rivet()'
  await writeFile(join(rivet, 'package.json'), JSON.stringify(manifest))
  const snippet = ['~~~js', setup, '~~~'].join('\r\n')
  await writeFile(join(rivet, 'README.md'), '# Rivet\r\n\r\n## Usage\r\n\r\n' + snippet + '\r\n')
  await mkdir(join(rivet, 'engine'))
  await writeFile(join(rivet, 'index.js'), "export { Rivet } from './engine/host.js'")
  await writeFile(join(rivet, 'engine/host.js'), 'export class Rivet {}')
  const reference = join(rivet, 'docs/hooks.md')
  await writeFile(reference, '# Invocation\n\nRegister a plugin with the waterfall dispatcher.')
  await writeFile(join(vellum, 'package.json'), JSON.stringify({ name: 'vellum', version: '3.0.0' }))
  await writeFile(join(vellum, 'README.md'), '# Vellum\n\nRender templates with automatic escaping.')
  await commit()
  const storeDir = join(root, 'store')
  const scope = 'engineering'
  const { library: writer, catalog, packages } = await openProjectSkills({ repositories: directories, storeDir })
  const request = { scope, kind: 'skill', catalog }
  const key = manifest.name
  const ref = { scope, id: key }
  const query = { ...request, intent: 'waterfall' }
  let first
  try {
    for (const key of packages) assert.equal((await writer.resolve({ ...request, key })).action, 'created')
    first = await writer.read(ref)
    assert.match(first.files['SKILL.md'], /name: "tools-rivet"/)
    assert.ok(first.files['SKILL.md'].includes(snippet))
    assert.ok(!JSON.stringify([first.description, first.passages.map(p => p.label)]).includes(query.intent))
  } finally { await writer.close() }

  const { library: reader } = await openProjectSkills({ storeDir })
  try {
    const found = await reader.search(query)
    assert.deepEqual(found.candidates.map(item => item.id), [key])
    const [candidate] = found.candidates
    assert.match(await reader.read(candidate, candidate.passages[0]), /Register a plugin/)
    assert.equal((await reader.check(ref)).state, 'unknown')
    assert.deepEqual((await reader.search({ ...query, scope: 'elsewhere' })).candidates, [])
  } finally { await reader.close() }

  // A new agent can use the revision it selected by content for the refresh.
  const { library: agent } = await openProjectSkills({ storeDir, repositories: directories.toReversed() })
  try {
    await writeFile(join(rivet, 'package.json'), JSON.stringify({ ...manifest, version: '1.2.1' }))
    await writeFile(join(vellum, 'notes.txt'), 'Unrelated change.')
    await commit()
    assert.equal((await agent.check(ref)).state, 'fresh')
    assert.equal((await agent.resolve({ ...request, key })).artifact.revision, first.revision)
    await writeFile(join(rivet, 'engine/host.js'), 'export class Rivet { unregister() {} }')
    await commit()
    assert.equal((await agent.check(ref)).state, 'stale')
    const { candidates: [match] } = await agent.search(query)
    const revised = await agent.resolve({ ...query, selected: { id: match.id, revision: match.revision, reason: 'Reference describes the dispatcher' } })
    assert.equal(revised.action, 'revised')
    assert.equal(revised.artifact.parentRevision, first.revision)
    assert.equal(revised.artifact.source.createdAt, first.source.createdAt)
    assert.notEqual(revised.artifact.source.generatedAt, first.source.generatedAt)
    for (const version of ['1.3.0', '2.0.0']) {
      await writeFile(join(rivet, 'package.json'), JSON.stringify({ ...manifest, version }))
      await commit()
      assert.match((await agent.check(ref)).reason, /release/)
      const update = await agent.resolve({ ...request, key })
      assert.equal(update.action, 'revised')
      assert.equal(update.artifact.source.version, version)
    }
    await writeFile(reference, '# Invocation\n\nRegister a plugin with the broadcast dispatcher.')
    await commit()
    await agent.resolve({ ...request, key })
    assert.deepEqual((await agent.search(query)).candidates, [])
    assert.equal((await agent.search({ ...query, intent: 'broadcast' })).candidates[0].id, key)
    assert.match((await agent.read({ ...ref, revision: first.revision })).files[first.passages[0].file], /Rivet/)
    assert.equal((await agent.read({ scope, id: 'vellum' })).source.version, '3.0.0')
  } finally { await agent.close() }
  await assert.rejects(openProjectSkills({ storeDir, repositories: [rivet, rivet] }), /Duplicate package/)
  const { library: invalid } = await openProjectSkills({ storeDir, repositories: [rivet], generateJson: async () => ({
    description: 'Use a package.', steps: [{ instruction: 'Run it.', citation: 'invented passage' }]
  }) })
  try {
    await assert.rejects(invalid.resolve({ ...request, scope: 'reject', key }), /lacks source evidence/)
    assert.equal(await invalid.read({ scope: 'reject', id: key }), null)
  } finally { await invalid.close() }
})

test('a workspace root yields package skills and groups public subpaths under their source module', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = simpleGit(root)
  await git.init()
  const manifest = { name: 'suite', version: '2.0.1', exports: {
    '.': './index.js', './events': { import: './modules/transport/index.js' },
    './events/client': './modules/transport/client.js'
  } }
  const files = {
    'package.json': JSON.stringify(manifest),
    'pnpm-workspace.yaml': "packages: ['.', 'modules/*', '!modules/fixture']",
    'index.js': 'export const suite = true',
    'modules/transport/README.md': '# Events\n\nRoute events.',
    'modules/transport/index.js': 'export const route = true',
    'modules/transport/client.js': '// Deduplicate the envelope.\nexport function postEnvelope() {}',
    'modules/layout/package.json': '{"name":"@suite/layout","version":"1.0.0"}',
    'modules/layout/README.md': '# Layout\n\nRender documents.',
    'modules/fixture/package.json': '{"name":"fixture","version":"1.0.0"}'
  }
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  await git.add(['.'])
  await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add workspace'])
  const storeDir = join(root, 'store')
  const request = { scope: 'workspace', kind: 'skill', catalog: 'repository-packages' }
  const { library, packages } = await openProjectSkills({ storeDir, repositories: [root] })
  try {
    assert.deepEqual(packages.sort(), ['@suite/layout', 'suite', 'suite/events'])
    for (const key of packages) assert.equal((await library.resolve({ ...request, key })).action, 'created')
    const [symbol] = (await library.search({ ...request, intent: 'postEnvelope' })).candidates
    assert.equal(symbol.id, 'suite/events')
    assert.match(await library.read(symbol, symbol.passages[0]), /function postEnvelope/)
    const artifact = await library.read(symbol)
    assert.equal(artifact.source.directory, 'modules/transport')
    assert.equal(artifact.source.owner, 'suite')
    assert.match(artifact.files['SKILL.md'], /suite\/events\/client/)
    const parent = await library.read({ scope: request.scope, id: 'suite' })
    assert.ok(parent.source.paths.every(path => !path.startsWith('modules/transport/')))
    await writeFile(join(root, 'modules/layout/README.md'), '# Updated layout')
    await git.add(['modules/layout/README.md'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Change layout'])
    assert.equal((await library.check({ scope: request.scope, id: '@suite/layout' })).state, 'stale')
    assert.equal((await library.check({ scope: request.scope, id: 'suite/events' })).state, 'fresh')
  } finally { await library.close() }
  const { library: reader } = await openProjectSkills({ storeDir })
  try {
    for (const intent of ['suite/events', 'suite/events/client']) {
      assert.equal((await reader.search({ ...request, intent })).candidates[0].id, 'suite/events')
    }
  } finally { await reader.close() }
})

test('discovers Python, Rust workspace, Go module, and unversioned docs/config repositories with semantic references', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-ecosystems-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  async function initRepo(name, files, remoteUrl) {
    const dir = join(root, name)
    await mkdir(dir, { recursive: true })
    const git = simpleGit(dir)
    await git.init()
    if (remoteUrl) await git.addRemote('origin', remoteUrl)
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true })
      await writeFile(join(dir, path), text)
    }
    await git.add(['.'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial commit'])
    return { dir, git }
  }

  const pyRepo = await initRepo('httpx-lite', {
    'pyproject.toml': [
      '[project]',
      'name = "httpx-lite"',
      'version = "0.28.0"',
      'description = "Async HTTP/2 transport client for Python services."',
      '[project.scripts]',
      'httpx-cli = "httpx_lite.cli:main"',
      '[project.urls]',
      'Repository = "https://github.com/acme/httpx-lite"'
    ].join('\n'),
    'README.rst': [
      'httpx-lite',
      '==========',
      '',
      'Send multiplexed HTTP/2 requests with automatic connection pooling.',
      '',
      'Quick Start',
      '-----------',
      '',
      'Create a pooled async client:',
      '',
      '.. code-block:: python',
      '',
      '    async with AsyncPool() as client:',
      '        res = await client.fetch("https://example.test")',
      ''
    ].join('\n'),
    'src/httpx_lite/__init__.py': '__all__ = ["__version__", "AsyncPool", "send_request"]\nclass AsyncPool:\n    pass\n',
    'src/httpx_lite/cli.py': 'def main():\n    return 0\n',
    'docs/proxies.md': '# Forward & SOCKS Proxies\n\n## Tunnel Authentication\n\nConfigure CONNECT tunnel credentials per origin.\n',
    'tests/test_pool.py': 'def test_pool(): assert True\n',
    'CHANGELOG.md': '# Changelog\n\n## 0.28.0\n- Initial release.\n'
  })

  const rustRepo = await initRepo('search-workspace', {
    'Cargo.toml': [
      '[workspace]',
      'members = ["crates/*", "!crates/bench-only"]',
      '[workspace.package]',
      'version = "1.4.0"',
      'edition = "2024"',
      'repository = "https://github.com/acme/search-workspace"'
    ].join('\n'),
    'crates/glob-walk/Cargo.toml': [
      '[package]',
      'name = "glob-walk"',
      'version.workspace = true',
      'edition.workspace = true',
      'repository.workspace = true',
      'description = "Recursive gitignore-aware directory traversal."'
    ].join('\n'),
    'crates/glob-walk/README.md': '# glob-walk\n\n## Usage\n\nTraverse directories while honoring ignore rules:\n\n```rust\nlet walker = WalkBuilder::new("./src").hidden(false).build();\n```\n',
    'crates/glob-walk/src/lib.rs': 'pub use crate::walker::{\n    DirEntry, WalkBuilder,\n};\npub struct OverrideSet;\n',
    'crates/glob-walk/examples/walk.rs': 'fn main() { let _ = glob_walk::WalkBuilder::new("."); }\n',
    'crates/bench-only/Cargo.toml': '[package]\nname = "bench-only"\nversion = "0.1.0"\n'
  })

  const goRepo = await initRepo('router', {
    'go.mod': 'module github.com/acme/router/v2\n\ngo 1.24\n',
    'README.md': '# Router\n\nLightweight `net/http` multiplexer with radix route parameters.\n\n## Examples\n\nMount middleware and route handlers:\n\n```go\nr := router.NewMux()\nr.Use(Recoverer)\n```\n',
    'router.go': 'package router\n\ntype Mux struct{}\n\nfunc NewMux() *Mux { return &Mux{} }\n',
    'router_test.go': 'package router\nimport "testing"\nfunc TestMux(t *testing.T) {}\n',
    'Makefile': 'test:\n\tgo test ./...\n'
  }, 'https://github.com/acme/router.git')

  const docsConfigRepo = await initRepo('edge-gateway-docs', {
    'README.md': '# Edge Gateway Configuration\n\nManage Envoy virtual hosts, upstream mTLS secrets, and traffic experiments.\n\n## Workflow\n\nValidate routing bundles locally before opening a pull request:\n\n```sh\njust validate-config\n```\n',
    'Justfile': 'validate-config:\n  echo "validating routes"\n',
    'openapi.yaml': 'openapi: 3.1.0\ninfo:\n  title: Edge Control Plane\n  version: "1.0"\npaths:\n  /v1/routes:\n    get:\n      summary: List active virtual hosts\n',
    'config/prod/routes.yaml': 'virtual_hosts:\n  - server_name: api.example.com\n    upstream: core_api\n',
    'docs/mtls-onboarding.mdx': [
      '---',
      'title: mTLS Certificate Onboarding',
      '---',
      "import { Meta, Canvas } from '@storybook/blocks';",
      '<Meta title="Gateway/mTLS" />',
      '',
      '## Certificate Provisioning',
      '',
      'Configure `client_certificate_name` and SAN validation on production upstreams.',
      '<Canvas />'
    ].join('\n'),
    '.github/PULL_REQUEST_TEMPLATE.md': '## Checklist\n'
  }, 'git@github.com:acme/edge-gateway-docs.git')

  const storeDir = join(root, 'store')
  const repositories = [pyRepo.dir, rustRepo.dir, goRepo.dir, docsConfigRepo.dir]
  const request = { scope: 'polyglot', kind: 'skill', catalog: 'repository-packages' }
  const { library, packages } = await openProjectSkills({ storeDir, repositories })
  try {
    assert.deepEqual(packages.sort(), [
      'acme/edge-gateway-docs',
      'github.com/acme/router/v2',
      'glob-walk',
      'httpx-lite'
    ])
    for (const key of packages) {
      const created = await library.resolve({ ...request, key })
      assert.equal(created.action, 'created')
    }

    const pySkill = await library.read({ scope: request.scope, id: 'httpx-lite' })
    assert.equal(pySkill.source.ecosystem, 'python')
    assert.equal(pySkill.source.releaseLine, '0.28')
    assert.ok(!pySkill.source.paths.includes('CHANGELOG.md'))
    assert.ok(!pySkill.source.paths.includes('tests/test_pool.py'))
    assert.ok(Object.keys(pySkill.files).every(f => !/^references\/source-\d+\.md$/.test(f)))
    assert.ok(pySkill.files['references/proxies.md'])
    assert.match(pySkill.files['SKILL.md'], /## Quick Start/)
    assert.match(pySkill.files['SKILL.md'], /`AsyncPool`/)
    assert.match(pySkill.files['SKILL.md'], /`httpx-cli`/)
    assert.match(pySkill.files['SKILL.md'], /\*\*Forward & SOCKS Proxies\*\* \(\[docs\/proxies\.md\]\(references\/proxies\.md\)\) — Tunnel Authentication/)

    const rustSkill = await library.read({ scope: request.scope, id: 'glob-walk' })
    assert.equal(rustSkill.source.ecosystem, 'rust')
    assert.equal(rustSkill.source.version, '1.4.0')
    assert.equal(rustSkill.source.releaseLine, '1.4')
    assert.match(rustSkill.files['SKILL.md'], /`WalkBuilder`/)
    assert.ok(rustSkill.files['references/lib-rs.md'].includes('```rust'))

    const goSkill = await library.read({ scope: request.scope, id: 'github.com/acme/router/v2' })
    assert.equal(goSkill.source.ecosystem, 'go')
    assert.equal(goSkill.source.releaseLine, 'v2')
    assert.ok(!goSkill.source.paths.includes('router_test.go'))
    assert.ok(!goSkill.source.paths.includes('Makefile'))
    assert.match(goSkill.files['SKILL.md'], /`NewMux`/)

    const opsSkill = await library.read({ scope: request.scope, id: 'acme/edge-gateway-docs' })
    assert.equal(opsSkill.source.ecosystem, 'repository')
    assert.equal(opsSkill.source.version, null)
    assert.ok(!opsSkill.source.paths.includes('.github/PULL_REQUEST_TEMPLATE.md'))
    assert.ok(opsSkill.files['references/openapi-yaml.md'])
    assert.ok(opsSkill.files['references/mtls-onboarding.md'])
    assert.ok(!opsSkill.files['references/mtls-onboarding.md'].includes('<Meta'))
    assert.ok(!opsSkill.files['references/mtls-onboarding.md'].includes('@storybook/blocks'))
    assert.match(opsSkill.files['SKILL.md'], /\*\*mTLS Certificate Onboarding\*\* \(\[docs\/mtls-onboarding\.mdx\]\(references\/mtls-onboarding\.md\)\) — Certificate Provisioning/)

    // Verify cross-ecosystem search by capability prose and exported identifiers.
    assert.equal((await library.search({ ...request, intent: 'CONNECT tunnel credentials SOCKS proxy' })).candidates[0].id, 'httpx-lite')
    assert.equal((await library.search({ ...request, intent: 'WalkBuilder' })).candidates[0].id, 'glob-walk')
    assert.equal((await library.search({ ...request, intent: 'NewMux' })).candidates[0].id, 'github.com/acme/router/v2')
    assert.equal((await library.search({ ...request, intent: 'client_certificate_name SAN validation Envoy' })).candidates[0].id, 'acme/edge-gateway-docs')

    // Patch bump + CHANGELOG update keeps Python skill fresh; minor release marks stale.
    await writeFile(join(pyRepo.dir, 'pyproject.toml'), (await writeFile(join(pyRepo.dir, 'CHANGELOG.md'), '# Changelog\n\n## 0.28.1\n- Fix typo.\n'), [
      '[project]',
      'name = "httpx-lite"',
      'version = "0.28.1"',
      'description = "Async HTTP/2 transport client for Python services."',
      '[project.scripts]',
      'httpx-cli = "httpx_lite.cli:main"',
      '[project.urls]',
      'Repository = "https://github.com/acme/httpx-lite"'
    ].join('\n')))
    await pyRepo.git.add(['.'])
    await pyRepo.git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Patch 0.28.1'])
    assert.equal((await library.check({ scope: request.scope, id: 'httpx-lite' })).state, 'fresh')

    await writeFile(join(pyRepo.dir, 'pyproject.toml'), [
      '[project]',
      'name = "httpx-lite"',
      'version = "0.29.0"',
      'description = "Async HTTP/2 transport client for Python services."',
      '[project.scripts]',
      'httpx-cli = "httpx_lite.cli:main"',
      '[project.urls]',
      'Repository = "https://github.com/acme/httpx-lite"'
    ].join('\n'))
    await pyRepo.git.add(['pyproject.toml'])
    await pyRepo.git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Minor 0.29.0'])
    assert.match((await library.check({ scope: request.scope, id: 'httpx-lite' })).reason, /release/)

    // Go test-only change stays fresh; unversioned config change marks stale and revises.
    await writeFile(join(goRepo.dir, 'router_test.go'), 'package router\nimport "testing"\nfunc TestRoutes(t *testing.T) {}\n')
    await goRepo.git.add(['router_test.go'])
    await goRepo.git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Update Go tests'])
    assert.equal((await library.check({ scope: request.scope, id: 'github.com/acme/router/v2' })).state, 'fresh')

    await writeFile(join(docsConfigRepo.dir, 'config/prod/routes.yaml'), 'virtual_hosts:\n  - server_name: gateway.example.com\n    upstream: auth_service\n')
    await docsConfigRepo.git.add(['config/prod/routes.yaml'])
    await docsConfigRepo.git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add gateway route'])
    assert.equal((await library.check({ scope: request.scope, id: 'acme/edge-gateway-docs' })).state, 'stale')
    const refreshedOps = await library.resolve({ ...request, key: 'acme/edge-gateway-docs' })
    assert.equal(refreshedOps.action, 'revised')
    assert.equal((await library.search({ ...request, intent: 'auth_service' })).candidates[0].id, 'acme/edge-gateway-docs')
  } finally {
    await library.close()
  }
})

test('model-authored semantic sections project into agent-readable Git skill directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-projected-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'gocode')
  await mkdir(join(sourceDir, 'docs'), { recursive: true })
  const sourceGit = simpleGit(sourceDir)
  await sourceGit.init()
  await writeFile(join(sourceDir, 'pyproject.toml'), '[project]\nname = "gocode"\ndescription = "Managed LLM gateway."\n')
  await writeFile(join(sourceDir, 'README.md'), '# GoCode\n\nRoute OpenAI-compatible requests.\n\n```sh\ncurl http://localhost:8443/v1/models\n```\n')
  await writeFile(join(sourceDir, 'docs/guardrails.md'), '# Guardrails\n\nEnable sensitive data moderation on chat completions.\n')
  await sourceGit.add(['.'])
  await sourceGit.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Init service'])

  const remote = join(root, 'skills-remote.git')
  const seed = join(root, 'seed')
  await simpleGit().raw(['init', '--initial-branch=main', '--bare', remote])
  await simpleGit().clone(remote, seed)
  const seedGit = simpleGit(seed)
  await seedGit.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Init'])
  await seedGit.push('origin', 'main')
  for (const role of ['AUTHOR', 'COMMITTER']) {
    for (const [field, value] of [['NAME', 'Fixture'], ['EMAIL', 'fixture@example.invalid']]) {
      const variable = 'GIT_' + role + '_' + field
      const original = process.env[variable]
      process.env[variable] = value
      t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original })
    }
  }

  let capturedSchema = null
  const { library, catalog } = await openProjectSkills({
    repositories: [sourceDir],
    plugins: async host => {
      host.use(diskPlugin, { directory: join(root, 'local-store') })
      host.use(gitPlugin, {
        remote,
        project: artifact => `skills/${artifact.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
      })
    },
    async generateJson({ prompt, schema }) {
      capturedSchema = schema
      const parsed = JSON.parse(prompt)
      const entries = Object.entries(parsed.evidence)
      const [readmeId] = entries.find(([, v]) => v.path === 'README.md')
      const [guardrailId] = entries.find(([, v]) => v.path === 'docs/guardrails.md')
      return {
        description: 'Route OpenAI-compatible LLM traffic through GoCode with moderation guardrails.',
        sections: [
          {
            heading: 'Quick Start',
            summary: 'Query available gateway models over the OpenAI-compatible endpoint.',
            steps: [{ instruction: 'Check active routed models:', citation: readmeId }]
          },
          {
            heading: 'Moderation & Guardrails',
            summary: null,
            steps: [{ instruction: 'Apply request moderation policies:', citation: guardrailId }]
          }
        ]
      }
    }
  })

  function assertOpenAiStrictSchema(node, path = '$') {
    if (!node || typeof node !== 'object') return
    if (path === '$') assert.equal('$schema' in node, false, 'root schema must omit $schema')
    if (node.type === 'object' || node.properties) {
      assert.equal(node.additionalProperties, false, `${path} must set additionalProperties: false`)
      const propKeys = Object.keys(node.properties ?? {}).sort()
      const reqKeys = [...(node.required ?? [])].sort()
      assert.deepEqual(reqKeys, propKeys, `${path} must list every property in required`)
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        assertOpenAiStrictSchema(child, `${path}.${key}`)
      }
    }
    if (node.items) assertOpenAiStrictSchema(node.items, `${path}[]`)
    for (const variant of node.anyOf ?? []) assertOpenAiStrictSchema(variant, `${path}|anyOf`)
  }

  try {
    const resolved = await library.resolve({ scope: 'platform', kind: 'skill', catalog, key: 'gocode' })
    assert.equal(resolved.action, 'created')
    assert.ok(capturedSchema, 'expected generateJson to receive a JSON schema')
    assertOpenAiStrictSchema(capturedSchema)
    const sectionProps = capturedSchema.properties.sections.items.properties
    const summaryTypes = Array.isArray(sectionProps.summary.type)
      ? [...sectionProps.summary.type].sort()
      : sectionProps.summary.anyOf.map(branch => branch.type).sort()
    assert.deepEqual(summaryTypes, ['null', 'string'])
    await seedGit.pull('origin', 'main', ['--ff-only'])
    const projectedSkill = await seedGit.show(['HEAD:skills/gocode/SKILL.md'])
    const projectedGuardrails = await seedGit.show(['HEAD:skills/gocode/references/guardrails.md'])
    assert.match(projectedSkill, /## Quick Start/)
    assert.match(projectedSkill, /## Moderation & Guardrails/)
    assert.doesNotMatch(projectedSkill, /\bnull\b/)
    assert.match(projectedSkill, /\[docs\/guardrails\.md\]\(references\/guardrails\.md\)/)
    assert.match(projectedGuardrails, /^# docs\/guardrails\.md\n\n# Guardrails/)
  } finally {
    await library.close()
  }
})

test('strips Git credentials, tracks explicit dist entrypoints, and resolves tooling package.json and trailing setup.cfg manifests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-review-regressions-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  async function initRepo(name, files, remoteUrl) {
    const dir = join(root, name)
    await mkdir(dir, { recursive: true })
    const git = simpleGit(dir)
    await git.init()
    if (remoteUrl) await git.addRemote('origin', remoteUrl)
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true })
      await writeFile(join(dir, path), text)
    }
    await git.add(['.'])
    await git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial commit'])
    return { dir, git }
  }

  // 1. HTTPS origin with credentials + query token on an unversioned docs repo
  const docsRepo = await initRepo('runbooks-checkout', {
    'README.md': '# Edge Runbooks\n\nDrain regional traffic safely before maintenance.\n'
  }, 'https://ci-bot:dummy-secret-pass@github.com/acme/edge-runbooks.git?token=leak123#frag')

  // 2. Package explicitly exporting ./dist/api.js with git+https credentialed manifest URL
  const distRepo = await initRepo('acme-dist', {
    'package.json': JSON.stringify({
      name: '@acme/dist-sdk',
      version: '1.0.0',
      repository: 'git+https://oauth2:ghp_secret999@github.com/acme/dist-sdk.git',
      exports: { '.': './dist/api.js', './helpers/*': './dist/helpers/*.js', './internal-endpoint': null }
    }),
    'README.md': '# Dist SDK\n\nCompiled client runtime.\n',
    'dist/api.js': 'export function createSession() { return "v1" }\n',
    'dist/helpers/client/test.js': 'export function makeTestSession() {}\n',
    'dist/unreferenced.bundle.js': 'export const internalBundle = 1\n'
  })

  // 3. Repository with a tooling package.json alongside a Python pyproject.toml
  const polyToolingRepo = await initRepo('py-with-js-tooling', {
    'package.json': JSON.stringify({
      name: 'repo-lint-tools',
      version: '1.0.0',
      devDependencies: { prettier: '^3.2.0', husky: '^9.0.0' },
      scripts: { format: 'prettier --check .' }
    }),
    'eslint.config.js': 'export default []\n',
    'pyproject.toml': [
      '[project]',
      'name = "neural-indexer"',
      'version = "0.4.2"',
      'description = "Batch vector indexing worker for Python."'
    ].join('\n'),
    'README.md': '# Neural Indexer\n\nIndex embeddings in streaming batches.\n',
    'src/neural_indexer/__init__.py': 'def build_index(records):\n    return len(records)\n'
  })

  // 4. Repository with a valid setup.cfg ending with [metadata] and no trailing newline
  const setupCfgRepo = await initRepo('legacy-cfg-pkg', {
    'setup.cfg': [
      '[options]',
      'packages = find:',
      'python_requires = >=3.10',
      '',
      '[metadata]',
      'name = legacy-ini-pkg',
      'version = 2.5.0',
      'description = Declarative INI-configured Python library',
      'url = https://deploy:ini-secret@github.com/acme/legacy-ini-pkg.git'
    ].join('\n'),
    'README.md': '# Legacy INI Package\n\nParse legacy wire frames.\n',
    'legacy_ini_pkg/__init__.py': 'def decode_frame(raw: bytes) -> dict:\n    return {"size": len(raw)}\n'
  })

  const storeDir = join(root, 'store')
  const scope = 'regressions'
  const request = { scope, kind: 'skill', catalog: 'repository-packages' }
  const { library, packages } = await openProjectSkills({
    storeDir,
    repositories: [docsRepo.dir, distRepo.dir, polyToolingRepo.dir, setupCfgRepo.dir]
  })

  try {
    assert.deepEqual(
      [...packages].sort(),
      ['@acme/dist-sdk', 'acme/edge-runbooks', 'legacy-ini-pkg', 'neural-indexer']
    )

    for (const key of packages) {
      const res = await library.resolve({ ...request, key })
      assert.equal(res.action, 'created')
    }

    // Verify zero credentials in provenance or SKILL.md frontmatter across all skills
    for (const key of ['acme/edge-runbooks', '@acme/dist-sdk', 'legacy-ini-pkg']) {
      const artifact = await library.read({ scope, id: key })
      const serialized = JSON.stringify(artifact)
      for (const secret of ['ci-bot', 'dummy-secret-pass', 'leak123', 'oauth2', 'ghp_secret999', 'ini-secret']) {
        assert.equal(serialized.includes(secret), false, `credential "${secret}" leaked into ${key}`)
      }
    }
    const runbooksSkill = await library.read({ scope, id: 'acme/edge-runbooks' })
    assert.equal(runbooksSkill.source.repository, 'https://github.com/acme/edge-runbooks')
    assert.match(runbooksSkill.files['SKILL.md'], /repository: "https:\/\/github\.com\/acme\/edge-runbooks"/)

    const distSkill = await library.read({ scope, id: '@acme/dist-sdk' })
    assert.equal(distSkill.source.repository, 'https://github.com/acme/dist-sdk')
    assert.ok(distSkill.source.paths.includes('dist/api.js'), 'explicit ./dist/api.js target must be tracked')
    assert.ok(distSkill.source.paths.includes('dist/helpers/client/test.js'), 'Node export patterns cover nested public helpers')
    assert.equal(distSkill.source.paths.includes('dist/unreferenced.bundle.js'), false, 'undeclared dist files remain excluded')
    assert.ok(!distSkill.entries.includes('@acme/dist-sdk/internal-endpoint'), 'null exports block a subpath')
    assert.doesNotMatch(distSkill.files['SKILL.md'], /@acme\/dist-sdk\/internal-endpoint/)
    assert.match(distSkill.files['SKILL.md'], /`createSession`/)

    // Mutate exported function in ./dist/api.js at the same package version -> must report stale and revise
    await writeFile(join(distRepo.dir, 'dist/api.js'), 'export function openChannel() { return "v2" }\n')
    await distRepo.git.add(['dist/api.js'])
    await distRepo.git.raw(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Change exported API'])
    assert.equal((await library.check({ scope, id: '@acme/dist-sdk' })).state, 'stale')
    const revisedDist = await library.resolve({ ...request, key: '@acme/dist-sdk' })
    assert.equal(revisedDist.action, 'revised')
    assert.match(revisedDist.artifact.files['SKILL.md'], /`openChannel`/)

    // Verify Python identity won over tooling package.json
    const pySkill = await library.read({ scope, id: 'neural-indexer' })
    assert.equal(pySkill.source.ecosystem, 'python')
    assert.equal(pySkill.source.version, '0.4.2')

    // Verify trailing [metadata] in setup.cfg kept declared name, version, and releaseLine
    const iniSkill = await library.read({ scope, id: 'legacy-ini-pkg' })
    assert.equal(iniSkill.source.ecosystem, 'python')
    assert.equal(iniSkill.source.version, '2.5.0')
    assert.equal(iniSkill.source.releaseLine, '2.5')
    assert.equal(iniSkill.source.repository, 'https://github.com/acme/legacy-ini-pkg')

    const writer = await createDryrag({ validate() {}, plugins: async host => {
      host.use(diskPlugin, { directory: storeDir })
    } })
    try {
      const ref = { scope: 'upgrade', id: '@acme/dist-sdk' }
      const old = await writer.cas({ ...ref, expected: null, artifact: {
        kind: 'skill', catalog: request.catalog, description: 'Compiled client runtime.',
        files: { 'SKILL.md': '# Dist SDK' },
        source: { package: ref.id, repository: 'git+https://github.com/acme/dist-sdk.git',
          directory: '.', releaseLine: '1.0', fingerprint: 'old-format' }
      } })
      assert.equal((await library.check(ref)).state, 'stale')
      const refreshed = await library.resolve({ ...request, scope: ref.scope, key: ref.id })
      assert.equal(refreshed.action, 'revised')
      assert.equal(refreshed.artifact.parentRevision, old.artifact.revision)
      assert.equal(refreshed.artifact.source.repository, distSkill.source.repository)
      assert.equal((await library.check(ref)).state, 'fresh')
    } finally {
      await writer.close()
    }
  } finally {
    await library.close()
  }
})

test('indexes and reuses real open-source repositories across ecosystems', {
  skip: !process.env.DRYRAG_OSS_REPOS && 'Set DRYRAG_OSS_REPOS to comma-separated open-source checkout paths'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dryrag-oss-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repositories = process.env.DRYRAG_OSS_REPOS.split(',').map(p => p.trim()).filter(Boolean)
  const storeDir = join(root, 'store')
  const request = { scope: 'oss', kind: 'skill', catalog: 'repository-packages' }
  const { library, packages } = await openProjectSkills({ storeDir, repositories })
  try {
    assert.ok(packages.length >= repositories.length)
    for (const key of packages) {
      const created = await library.resolve({ ...request, key })
      assert.equal(created.action, 'created')
      assert.ok(Object.keys(created.artifact.files).every(f => !/^references\/source-\d+\.md$/.test(f)))
    }
    for (const key of packages) {
      assert.equal((await library.check({ scope: request.scope, id: key })).state, 'fresh')
      assert.equal((await library.resolve({ ...request, key })).action, 'reused')
    }
  } finally {
    await library.close()
  }
})
