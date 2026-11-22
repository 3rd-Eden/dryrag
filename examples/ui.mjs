import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCatalog, validateSpec } from '@json-render/core'
import { createRenderer } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { z } from 'zod'
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'

const catalog = defineCatalog(schema, {
  components: {
    View: {
      props: z.strictObject({ title: z.string().min(1) }),
      slots: ['default'], description: 'A titled list of booking details.'
    },
    Detail: {
      props: z.strictObject({ label: z.string().min(1), value: z.strictObject({ $state: z.string() }) }),
      slots: [], description: 'A label and a value bound to a JSON Pointer in the runtime booking.'
    }
  },
  actions: {}
})

const BookingView = createRenderer(catalog, {
  View: ({ element, children }) => h('main', null, h('h1', null, element.props.title), h('dl', null, children)),
  Detail: ({ element: { props } }) => h('div', null, h('dt', null, props.label), h('dd', null, props.value))
})

const catalogDescription = Object.fromEntries(Object.entries(catalog.data.components).map(([type, component]) =>
  [type, { description: component.description, props: z.toJSONSchema(component.props), slots: component.slots }]))

function outputSchema(fields) {
  // A fixed element map works with providers that require closed objects in structured output.
  const element = type => z.strictObject({
    type: z.literal(type), props: catalog.data.components[type].props, children: z.array(z.string())
  })
  const details = Object.fromEntries(Object.keys(fields).map(name => [name, element('Detail')]))
  const { $schema, ...schema } = z.toJSONSchema(z.strictObject({
    root: z.literal('view'), elements: z.strictObject({ view: element('View'), ...details })
  }))
  return schema
}

// A host can substitute a model that returns the same full JSON spec.
export function generateBookingSpec({ request, previous }) {
  const root = previous?.root ?? 'view'
  const spec = structuredClone(previous ?? {
    root, elements: { [root]: { type: 'View', props: { title: request.title }, children: [] } }
  })
  const children = spec.elements[root].children
  for (const [name, label] of Object.entries(request.fields)) {
    const value = { $state: `/booking/${name}` }
    if (children.some(id => spec.elements[id].props.value.$state === value.$state)) continue
    let id = name
    while (Object.hasOwn(spec.elements, id)) id += '-detail'
    spec.elements[id] = { type: 'Detail', props: catalog.data.components.Detail.props.parse({ label, value }), children: [] }
    children.push(id)
  }
  return spec
}

function render(spec, booking) {
  return renderToStaticMarkup(h(BookingView, { spec, state: { booking } }))
}

function readSpec(artifact) {
  return JSON.parse(artifact.files['ui.json'])
}

function missingFields(spec, fields) {
  // Render unique probe values so a hidden or unconnected node cannot satisfy assessment.
  const probes = Object.fromEntries(Object.keys(fields).map(name => [name, `probe-${name}-value`]))
  const html = render(spec, probes)
  return Object.keys(fields).filter(name => {
    const pair = renderToStaticMarkup(h('div', null, h('dt', null, fields[name]), h('dd', null, probes[name])))
    return !html.includes(pair)
  })
}

function validate({ artifact, request }) {
  const spec = readSpec(artifact)
  const result = catalog.validate(spec)
  if (!result.success) throw result.error
  assert.deepEqual(Object.keys(spec).sort(), ['elements', 'root'], 'Store only the reusable view and its bindings')
  const structure = validateSpec(spec, { checkOrphans: true })
  assert.deepEqual(structure.issues, [])
  const view = spec.elements[spec.root]
  assert.equal(view.type, 'View')
  catalog.data.components.View.props.parse(view.props)
  for (const id of view.children) {
    const detail = spec.elements[id]
    assert.equal(detail.type, 'Detail')
    assert.deepEqual(detail.children, [])
    catalog.data.components.Detail.props.parse(detail.props)
  }
  assert.deepEqual(missingFields(spec, request.fields), [], 'Generated view must display each requested field')
}

// Offline benchmark policy, limited to the two booking domains in this fixture.
function bookingJudge({ request, candidates }) {
  const domain = request.intent.match(/\b(flight|restaurant)\b/i)?.[1]?.toLowerCase()
  if (!domain) return { action: 'needs-context' }
  const matches = candidates.filter(item => item.description.toLowerCase().includes(domain))
  if (matches.length === 1) return { action: 'select', id: matches[0].id }
  return { action: matches.length ? 'needs-context' : 'missing' }
}

const flight = {
  title: 'Flight itinerary',
  fields: { passenger: 'Passenger', flight: 'Flight number', gate: 'Departure gate',
    scheduledDeparture: 'Scheduled departure', delay: 'Delay' },
  description: 'Display a flight booking view with the passenger name, flight number, departure gate, scheduled departure and delay.'
}
const reservation = {
  title: 'Restaurant reservation', fields: { restaurant: 'Restaurant', time: 'Reservation time' },
  description: 'Display a restaurant booking view with the guest’s table reservation details.'
}
const completeReservation = { ...reservation, fields: { ...reservation.fields, partySize: 'Party size' } }
const firstTable = { restaurant: 'Canal Kitchen', time: '19:00', partySize: 4 }

const visits = [
  ['flight-first', flight, 'Create a flight booking view for an upcoming trip.',
    { passenger: 'Ada Moreno', flight: 'KL821', gate: 'E17', scheduledDeparture: '09:40', delay: 'On time' }],
  ['flight-again', flight, 'Which flight view shows my passenger details and departure gate?',
    { passenger: 'Sana Ito', flight: 'AF144', gate: 'B09', scheduledDeparture: '14:25', delay: '35 minutes' }],
  ['restaurant-first', reservation, 'Create a restaurant booking view that shows the venue and time.', firstTable],
  ['restaurant-repair', completeReservation, 'Show the restaurant reservation view including the size of the party.', firstTable],
  ['restaurant-again', completeReservation, 'I need the restaurant view for my dinner reservation and guest count.',
    { restaurant: 'North Pier', time: '20:15', partySize: 7 }]
]

const pageStyle = `
  * { box-sizing: border-box }
  body { margin: 0; padding: 2rem 1rem; background: #f2f4f5; color: #192c38; font: 1rem/1.5 system-ui, sans-serif }
  main { max-width: 34rem; margin: 5vh auto; padding: clamp(1.25rem, 4vw, 2.5rem); background: white; border-top: .4rem solid #236777 }
  h1 { margin: 0 0 1.25rem; font-size: clamp(1.8rem, 5vw, 2.4rem); line-height: 1.15 }
  dl, dd { margin: 0 }
  dl > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .25rem 1rem; padding: .8rem 0; border-top: 1px solid #d3dde0 }
  dd { font-weight: 650; font-variant-numeric: tabular-nums }
`

export async function runUiBenchmark({ directory, generateSpec = generateBookingSpec, judge = bookingJudge,
  resolveArtifact = (agent, request) => agent.resolve(request) } = {}) {
  directory ??= await mkdtemp(join(tmpdir(), 'dryrag-ui-'))
  const steps = []
  for (const [visit, definition, intent, booking] of visits) {
    let generationCalls = 0
    const rag = await createDryrag({
      plugins: async host => { host.use(diskPlugin, { directory }) }, judge, validate, retrievalOptions: { indexPassageText: true },
      assess({ artifact, request }) {
        const missing = missingFields(readSpec(artifact), request.fields)
        return missing.length ? { state: 'repair', reason: `Missing visible fields: ${missing.join(', ')}` } : { state: 'fresh' }
      },
      async generate({ request, previous, reason }) {
        generationCalls++
        const priorSpec = previous && readSpec(previous)
        const system = [
          'Return one JSON object containing root and elements. The root is a View.',
          'Each requested field is a direct Detail child with children: [] and value: {"$state":"/booking/FIELD_NAME"}.',
          'Copy requested labels verbatim. Preserve existing details when repairing a spec.',
          'Available components: ' + JSON.stringify(catalogDescription),
          'Example for an unrelated room view with one floor field:',
          '{"root":"view","elements":{"view":{"type":"View","props":{"title":"Room details"},"children":["floor"]},"floor":{"type":"Detail","props":{"label":"Floor","value":{"$state":"/booking/floor"}},"children":[]}}}',
          'Return the spec for the requested title and fields now. Omit floor and all runtime values.'
        ].join('\n')
        const paths = Object.keys(request.fields).map(name => '/booking/' + name)
        const prompt = JSON.stringify({ intent, title: request.title, fields: request.fields, reason, previous: priorSpec }) +
          '\nAvailable state paths (copy verbatim): ' + paths.join(', ')
        const spec = await generateSpec({ system, prompt, schema: outputSchema(request.fields), request, previous: priorSpec, reason })
        return { description: request.description, searchableFiles: ['ui.json'], files: { 'ui.json': JSON.stringify(spec, null, 2) } }
      }
    })
    try {
      const result = await resolveArtifact(rag, { scope: 'bookings', kind: 'ui', catalog: 'booking-view-v1',
        intent, createId: visit, ...definition })
      assert.equal(result.status, 'ready', JSON.stringify(result))
      const { artifact } = result
      const html = render(readSpec(artifact), booking)
      for (const field of Object.keys(definition.fields)) assert.ok(html.includes(`<dd>${booking[field]}</dd>`), `Missing ${field}`)
      const htmlPath = join(directory, `${visit}.html`)
      await writeFile(htmlPath, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${definition.title}</title><style>${pageStyle}</style></head><body>${html}</body></html>\n`)
      steps.push({ visit, action: result.action, id: artifact.id, revision: artifact.revision, generationCalls, htmlPath })
    } finally {
      await rag.close()
    }
  }
  assert.deepEqual(steps.map(s => s.action), ['created', 'reused', 'created', 'revised', 'reused'])
  assert.deepEqual(steps.map(s => s.generationCalls), [1, 0, 1, 1, 0])
  assert.equal(steps[0].id, steps[1].id)
  assert.equal(steps[0].revision, steps[1].revision)
  assert.equal(steps[2].id, steps[3].id)
  assert.equal(steps[3].id, steps[4].id)
  assert.notEqual(steps[2].revision, steps[3].revision)
  assert.equal(steps[3].revision, steps[4].revision)
  return { directory, steps }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runUiBenchmark(), null, 2))
}
