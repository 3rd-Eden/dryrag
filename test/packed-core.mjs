import assert from 'node:assert/strict'
import test from 'node:test'
import { createDryrag } from 'dryrag'
import { createRetrieval } from 'dryrag/orama'

test('a core-only install finds a package by capability', async () => {
  const retrieval = await createRetrieval([{
    scope: 'team', id: 'supply', kind: 'skill', revision: 'r1',
    description: 'Register plugins and run them in order.'
  }])
  const library = createDryrag({ retrieval })
  const result = await library.search({ scope: 'team', intent: 'register plugins' })
  assert.deepEqual(result.candidates.map(hit => hit.id), ['supply'])
})
