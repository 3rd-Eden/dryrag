import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const consumer = await mkdtemp(join(tmpdir(), 'dryrag-consumer-'))
try {
  const manifest = JSON.parse(await readFile(join(root, 'package.json')))
  const tarballs = []
  const packages = [root, join(root, 'test/fixtures/consumer-memory'),
    join(root, 'packages/fm-decisions'), join(root, 'packages/fm-profile')]
  for (const cwd of packages) {
    const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', consumer], { cwd })
    tarballs.push(join(consumer, JSON.parse(stdout)[0].filename))
  }
  // Both decision packages must work before the parent directory contains DRYRAG or any host packages.
  const standalone = join(consumer, 'standalone')
  await mkdir(standalone)
  await writeFile(join(standalone, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  await run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...tarballs.slice(2)], { cwd: standalone })
  await cp(join(root, 'packages/fm-decisions/evaluator.test.js'), join(standalone, 'evaluator.test.js'))
  await cp(join(root, 'packages/fm-profile/profile.test.js'), join(standalone, 'profile.test.js'))
  const independent = await run(process.execPath, ['--test', 'evaluator.test.js', 'profile.test.js'], { cwd: standalone })
  process.stdout.write(independent.stdout)

  // Import and search before installing any of the host's optional integrations.
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'dryrag-consumer', type: 'module', private: true }))
  await run('npm', ['install', '--no-audit', '--no-fund', tarballs[0]], { cwd: consumer })
  await cp(join(root, 'test/packed-core.mjs'), join(consumer, 'packed-core.mjs'))
  const core = await run(process.execPath, ['--test', 'packed-core.mjs'], { cwd: consumer })
  process.stdout.write(core.stdout)
  // Install the package as a user would, along with the optional dependencies for these scenarios.
  const hostPackages = ['@json-render/core', '@json-render/react', '@modelcontextprotocol/client',
    '@modelcontextprotocol/server', '@typesafe-ai/sdk', 'ini', 'openai', 'proper-lockfile', 'react', 'react-dom', 'simple-git', 'smol-toml', 'mdast-util-from-markdown', 'mdast-util-to-string', 'micromatch', 'semver', 'unstorage', 'yaml']
  const dependencies = hostPackages.map(pkg => pkg + '@' + manifest.devDependencies[pkg])
  await run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...dependencies, ...tarballs.slice(1)], { cwd: consumer })

  const tests = ['decisions.test.js', 'fm.test.js', 'passages.test.js', 'ui-e2e.test.js', 'skill-e2e.test.js', 'project-skills.test.js', 'mcp.test.js', 'packed-consumer.mjs']
  for (const path of [...tests, 'fixtures/mcp-host.mjs']) {
    const target = join(consumer, 'test', path)
    await mkdir(dirname(target), { recursive: true })
    await cp(join(root, 'test', path), target)
  }
  const result = await run(process.execPath, ['--test', ...tests], { cwd: join(consumer, 'test') })
  process.stdout.write(result.stdout)
} finally {
  await rm(consumer, { recursive: true, force: true })
}
