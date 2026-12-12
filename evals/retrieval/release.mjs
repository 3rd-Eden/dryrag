import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const provider = process.env.DRYRAG_JUDGE
const profile = process.env.DRYRAG_PROFILE ?? 'direct'
const localProviders = ['local', 'local-evidence', 'local-intent', 'fm', 'fm-profile']
if (![...localProviders, 'openai', 'jev'].includes(provider)) {
  throw new Error('Set DRYRAG_JUDGE to the provider under evaluation')
}
if (!['direct', 'reranked'].includes(profile)) throw new Error('Choose one release profile: direct or reranked')
const modelSetting = localProviders.includes(provider) ? 'DRYRAG_LOCAL_MODEL' : 'DRYRAG_MODEL'
const model = ['fm', 'fm-profile'].includes(provider) ? 'system' : process.env[modelSetting]?.trim()
if (!model) throw new Error('Set ' + modelSetting + ' to the fixed model under evaluation')

const { DRYRAG_FIXTURE, ...settings } = process.env
const suites = ['heldout', 'transfer', 'clarification', 'workflows']
if (DRYRAG_FIXTURE) suites.push('deployment')
const runner = fileURLToPath(new URL('run.mjs', import.meta.url))
const failures = []
for (const suite of suites) {
  const env = { ...settings, [modelSetting]: model, DRYRAG_PROFILE: profile, DRYRAG_SUITE: suite, DRYRAG_PRESERVE_MATCHES: '1' }
  if (suite === 'deployment') env.DRYRAG_FIXTURE = DRYRAG_FIXTURE
  const run = spawnSync(process.execPath, [runner], { env, stdio: 'inherit' })
  if (run.error) throw run.error
  if (run.signal) throw new Error('Evaluation interrupted by ' + run.signal)
  if (run.status !== 0) failures.push(suite)
}
console.log(JSON.stringify({ provider, model, profile, suites, failures, meetsReleaseGate: failures.length === 0 }))
if (failures.length) process.exitCode = 1
