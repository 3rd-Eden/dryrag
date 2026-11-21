import test from 'node:test'
import assert from 'node:assert/strict'
import { createDryrag, definePlugin } from 'dryrag'
import { createStorage } from 'unstorage'

test('an independent storage plugin composes with a coordinator and a callable interface', async () => {
  const closed = []
  const records = definePlugin({ name: 'records', provides: { storage: createStorage() }, close: () => closed.push('records') })
  const host = { apiVersion: 1, name: 'host',
    provides: { withClaim: (_ref, run) => run(), validate() {} },
    interfaces: { lookup: (library, key) => library.read({ scope: 'local', id: key }) },
    close: () => closed.push('host') }
  const library = createDryrag({ plugins: [records, host] })
  const result = await library.cas({ scope: 'local', id: 'guide', expected: null,
    artifact: { description: 'Help', kind: 'skill', files: { 'SKILL.md': 'Use it.' } } })
  assert.deepEqual(await library.interfaces.lookup('guide'), result.artifact)
  await Promise.all([library.close(), library.close()])
  assert.deepEqual(closed, ['host', 'records'])
})

test('plugin configuration fails at composition time on version, contract, or ownership errors', () => {
  const p = definePlugin({ name: 'records', provides: { storage: createStorage() } })
  assert.throws(() => createDryrag({ plugins: [{ ...p, apiVersion: 8 }] }), /apiVersion/)
  assert.throws(() => definePlugin({ name: 'bad', provides: { storage: new Map() } }), /storage/)
  assert.throws(() => createDryrag({ plugins: [p, p] }), /duplicate/i)
  assert.throws(() => createDryrag({ storage: createStorage(), plugins: [p] }), /storage/)
  assert.throws(() => definePlugin({ name: 'typo', provides: { storag: {} } }), /storag/)
})
