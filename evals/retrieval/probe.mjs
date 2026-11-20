// Run the exploratory baseline with npm run eval:probe.
import { create, insertMultiple, search } from '@orama/orama'
import { embed, rankHits } from './models.mjs'

// Use only the public purpose of the artifact. IDs and expected answers stay out of the ranking text.
const artifacts = [
  ['withdraw', 'Reservation service interface. Withdraw an existing booking programmatically. Includes the required service credentials and the reversal operation.'],
  ['cancel-dialog', 'Cancel reservation dialog. Display a confirmation prompt to the guest before cancelling a restaurant reservation.'],
  ['change', 'Booking amendment interface. Move an existing reservation to a different time without releasing the table.'],
  ['availability', 'Inventory service API. Read available restaurant slots for a requested date and party size.'],
  ['flight-card', 'Flight departure card. Render the scheduled departure, gate, and delay using live flight state.'],
  ['arrivals', 'Airport arrivals board. Display inbound flights, estimated touchdown and baggage carousel.'],
  ['flight-feed', 'Flight status service interface. Subscribe to operational updates for aircraft departures and gate changes.'],
  ['boarding', 'Boarding pass view. Show a passenger name, seat assignment and scannable boarding code.'],
  ['rebook', 'Ticket reissue service. Change a passenger itinerary and calculate the fare difference.'],
  ['guests', 'Reservation details view. Present the diner name, party size, and table number.'],
  ['guests-api', 'Guest roster endpoint. List people attending a booked event and their meal preferences.'],
  ['refund', 'Payment reversal API. Return a settled charge to the original card without changing the booking.'],
  ['webhook', 'Webhook signing guide. Verify incoming event signatures with verifyDeliverySignature.'],
  ['notify', 'Departure notification template. Send a passenger a message when the departure time changes.'],
  ['check-in', 'Traveler check-in workflow. Confirm travel documents and issue a boarding pass.'],
  ['seat', 'Seat selection view. Choose an open seat on an aircraft cabin map.']
]
const cases = [
  ['cancel-api', 'How do I call the booking API to cancel a reservation?', 'withdraw'],
  ['withdraw', 'Release a table booking from our backend using service credentials.', 'withdraw'],
  ['cancel-ui', 'Ask the diner if they really want to cancel before we go ahead.', 'cancel-dialog'],
  ['departure-ui', 'Show me when my plane leaves and whether it is late.', 'flight-card'],
  ['arrival-ui', 'Put the landing time and the luggage belt on screen.', 'arrivals'],
  ['status-api', 'How does our backend listen for an aircraft being assigned another gate?', 'flight-feed'],
  ['guest-count', 'I want a view showing how many people are coming to dinner.', 'guests'],
  ['refund-only', 'Give the customer their money back but keep their table reserved.', 'refund'],
  ['change-time', 'Push dinner back an hour without cancelling our table.', 'change'],
  ['exact-symbol', 'verifyDeliverySignature', 'webhook'],
  ['boarding-ui', 'Display the barcode to scan when I get on the plane.', 'boarding'],
  ['change-ticket', 'How do we switch someone onto another flight and charge the extra cost?', 'rebook'],
  ['ambiguous', 'API', null],
  ['absent', 'Generate a QR label for warehouse pallet inventory.', null]
]
// These two calls have an explicit kind from their host. All other requests are unconstrained.
const requestedKinds = new Map([['cancel-api', 'skill'], ['departure-ui', 'view']])
const kinds = new Map([
  ['withdraw', 'skill'], ['cancel-dialog', 'view'], ['change', 'skill'], ['availability', 'skill'],
  ['flight-card', 'view'], ['arrivals', 'view'], ['flight-feed', 'skill'], ['boarding', 'view'],
  ['rebook', 'skill'], ['guests', 'view'], ['guests-api', 'skill'], ['refund', 'skill'],
  ['webhook', 'skill'], ['notify', 'message'], ['check-in', 'skill'], ['seat', 'view']
])
const index = create({ schema: { text: 'string', kind: 'enum', embedding: 'vector[384]' } })
const descriptions = artifacts.map(([, text]) => text)
const vectors = await embed(descriptions)
await insertMultiple(index, artifacts.map(([id, text], i) => ({ id, text, kind: kinds.get(id), embedding: vectors[i] })))

const totals = { lexical: [0, 0], hybrid: [0, 0], reranked: [0, 0] }
for (const [name, query, expected] of cases) {
  const params = { term: query, properties: ['text'], limit: 12 }
  const lexical = (await search(index, params)).hits
  const [value] = await embed(query)
  const hybridParams = { ...params, mode: 'hybrid', vector: { property: 'embedding', value }, similarity: 0 }
  const hybrid = (await search(index, hybridParams)).hits
  const reranked = await rankHits(query, hybrid)
  const topThree = {}
  for (const [method, hits] of Object.entries({ lexical, hybrid, reranked })) {
    topThree[method] = hits.slice(0, 3).map(hit => hit.id)
    if (expected && topThree[method][0] === expected) totals[method][0]++
    if (expected && topThree[method].includes(expected)) totals[method][1]++
  }
  const kind = requestedKinds.get(name)
  if (kind) {
    const filtered = await search(index, { ...hybridParams, where: { kind: { eq: kind } } })
    topThree.withExplicitKind = (await rankHits(query, filtered.hits)).slice(0, 3).map(hit => hit.id)
  }
  console.log(JSON.stringify({ name, query, expected, topThree }))
}
console.log(JSON.stringify({ answerable: cases.filter(([, , expected]) => expected).length, totals }))
