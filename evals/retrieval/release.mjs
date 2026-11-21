import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const provider = process.env.DRYRAG_JUDGE
const profile = process.env.DRYRAG_PROFILE ?? 'direct'
if (!provider || provider === 'none') throw new Error('Set DRYRAG_JUDGE to the provider under evaluation')
if (!['direct', 'reranked'].includes(profile)) throw new Error('Choose one release profile: direct or reranked')

const { DRYRAG_FIXTURE, ...settings } = process.env
const suites = ['heldout', 'transfer', 'clarification', 'workflows']
if (DRYRAG_FIXTURE) suites.push('deployment')
const runner = fileURLToPath(new URL('run.mjs', import.meta.url))
const failures = []
for (const suite of suites) {
  const env = { ...settings, DRYRAG_PROFILE: profile, DRYRAG_SUITE: suite, DRYRAG_PRESERVE_MATCHES: '1' }
  if (suite === 'deployment') env.DRYRAG_FIXTURE = DRYRAG_FIXTURE
  const run = spawnSync(process.execPath, [runner], { env, stdio: 'inherit' })
  if (run.error) throw run.error
  if (run.signal) throw new Error('Evaluation interrupted by ' + run.signal)
  if (run.status !== 0) failures.push(suite)
}
console.log(JSON.stringify({ provider, profile, suites, failures, meetsReleaseGate: failures.length === 0 }))
if (failures.length) process.exitCode = 1
