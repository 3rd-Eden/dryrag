import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const consumer = await mkdtemp(join(tmpdir(), 'dryrag-consumer-'))
try {
  const manifest = JSON.parse(await readFile(join(root, 'package.json')))
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', consumer], { cwd: root })
  const tarball = join(consumer, JSON.parse(stdout)[0].filename)
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'dryrag-consumer', type: 'module',
    scripts: { test: 'node --test test/*.test.js' } }))
  await run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball], { cwd: consumer })
  // These are the host's existing optional integrations. Only DRYRAG itself
  // must come from the tarball. Keep the fixture independent of npm workspaces.
  for (const pkg of Object.keys(manifest.devDependencies)) {
    const destination = join(consumer, 'node_modules', pkg)
    await mkdir(dirname(destination), { recursive: true })
    await symlink(join(root, 'node_modules', pkg), destination, 'dir').catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  await cp(join(root, 'examples'), join(consumer, 'examples'), { recursive: true })
  const tests = ['decisions.test.js', 'passages.test.js', 'ui-e2e.test.js', 'skill-e2e.test.js', 'mcp.test.js', 'fixtures/mcp-host.mjs']
  for (const path of tests) {
    const target = join(consumer, 'test', path)
    await mkdir(dirname(target), { recursive: true })
    await cp(join(root, 'test', path), target)
  }
  const result = await run(process.execPath, ['--test', ...tests.filter(path => path.endsWith('.test.js'))],
    { cwd: join(consumer, 'test') })
  process.stdout.write(result.stdout)
} finally {
  await rm(consumer, { recursive: true, force: true })
}
