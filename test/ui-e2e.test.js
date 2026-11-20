import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'
import { generateBookingSpec, runUiBenchmark } from '../examples/ui.mjs'

test('independent agents render fresh flight data and persist a restaurant view repair', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-ui-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const generations = []
  const { steps } = await runUiBenchmark({ directory, generateSpec(input) {
    generations.push(input)
    return generateBookingSpec(input)
  } })

  const [flight, secondFlight, table, repair, secondTable] = steps
  assert.deepEqual(steps.map(step => step.generationCalls), [1, 0, 1, 1, 0])
  assert.equal(generations.length, 3)
  assert.match(generations[2].reason, /partySize/)
  assert.ok(generations[2].previous)
  assert.doesNotMatch(JSON.stringify(generations), /Ada Moreno|Canal Kitchen/)

  const flightHtml = await readFile(flight.htmlPath, 'utf8')
  const secondFlightHtml = await readFile(secondFlight.htmlPath, 'utf8')
  assert.match(flightHtml, /<dd>Ada Moreno<\/dd>/)
  assert.match(secondFlightHtml, /<dd>Sana Ito<\/dd>/)
  assert.match(secondFlightHtml, /<dt>Scheduled departure<\/dt><dd>14:25<\/dd>/)
  assert.match(secondFlightHtml, /<dt>Delay<\/dt><dd>35 minutes<\/dd>/)
  assert.doesNotMatch(secondFlightHtml, /Ada Moreno/)
  assert.doesNotMatch(await readFile(table.htmlPath, 'utf8'), /Party size/)
  assert.match(await readFile(repair.htmlPath, 'utf8'), /<dt>Party size<\/dt><dd>4<\/dd>/)
  assert.match(await readFile(secondTable.htmlPath, 'utf8'), /<dt>Party size<\/dt><dd>7<\/dd>/)

  const store = await openDiskStore(directory)
  try {
    const rag = createDryrag(store)
    const ref = { scope: 'bookings', id: table.id }
    const original = await rag.read({ ...ref, revision: table.revision })
    const latest = await rag.read(ref)
    assert.doesNotMatch(original.files['ui.json'], /partySize/)
    assert.match(latest.files['ui.json'], /\/booking\/partySize/)
    assert.equal(latest.revision, secondTable.revision)
    assert.equal(flight.revision, secondFlight.revision)
  } finally {
    await store.close()
  }
})
