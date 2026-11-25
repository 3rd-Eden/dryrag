import { McpServer } from '@modelcontextprotocol/server'
import { countTokens } from 'gpt-tokenizer'
import packageInfo from '../package.json' with { type: 'json' }
import { passageList } from './summary.js'
import { z } from 'zod'

const name = z.string().trim().min(1)
const pin = { id: name, revision: z.uuid() }
const query = { intent: name.optional(), key: name.optional(), kind: name.optional(), catalog: name.optional() }
const persist = z.enum(['await', 'background']).optional()
const artifact = z.strictObject({
  kind: name, catalog: name.optional(), description: name, entries: z.array(name).optional(),
  files: z.record(name, z.string()), passages: passageList.optional(), searchableFiles: z.array(name).optional(), source: z.json().optional()
})
const instructionsDefault = 'Search for a reusable artifact first. Inspect a pinned excerpt when the match is uncertain. Resolve a suitable artifact and read its revision for delivery. Check background work before using its revision.'

function reply(value, error = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(error && { isError: true }) }
}

function reference({ scope, id, revision }) {
  return { scope, id, revision }
}

// Bind the scope when the host authorizes the connection. Each tool uses the same library.
export function createDryragMcpServer({ library, scope, instructions = instructionsDefault,
  requestFields = {}, evidenceTokens = 2000 }) {
  name.parse(scope)
  z.int().min(64).parse(evidenceTokens)
  const server = new McpServer({ name: packageInfo.name, version: packageInfo.version }, { instructions })
  const scopeField = { scope: z.literal(scope).optional() }
  const fits = result => countTokens(JSON.stringify(result)) <= evidenceTokens

  function tool(method, description, fields, run, { readOnly = false, delivery = false, handler = method } = {}) {
    if (typeof library[handler] !== 'function') return
    server.registerTool(method, {
      description, inputSchema: z.strictObject({ ...fields, ...scopeField }), annotations: { readOnlyHint: readOnly }
    }, async args => {
      try {
        const value = await run({ ...args, scope })
        const result = reply(value)
        if (delivery || fits(result)) return result
        return reply({ status: 'needs-context', reason: 'Response exceeds the evidence budget. Narrow the request.' })
      } catch (error) {
        const result = reply({ error: error.message }, true)
        return fits(result) ? result : reply({ error: 'Tool failed. Check server diagnostics.' }, true)
      }
    })
  }

  tool('search', 'Find scoped candidate summaries by intent or exact key.', query, async request => {
    const found = await library.search(request)
    const result = { ...found, candidates: found.candidates.slice(0, 3), hiddenCandidates: Math.max(0, found.candidates.length - 3) }
    if (result.match) result.match = reference(result.match)
    while (result.candidates.length && !fits(reply(result))) {
      result.candidates.pop()
      result.hiddenCandidates++
    }
    return result
  }, { readOnly: true })

  tool('read', 'Deliver the complete files of a selected revision to the client.', pin,
    request => library.read(request), { readOnly: true, delivery: true })
  tool('inspect', 'Read a file excerpt from a pinned revision. Span uses UTF-16 offsets [start, end).',
    { ...pin, file: name, span: z.tuple([z.int().nonnegative(), z.int().positive()]) },
    ({ id, revision, file, span }) => library.read({ scope, id, revision }, { file, span }),
    { readOnly: true, handler: 'read' })

  function outcome({ artifact, persistence, search, ...status }) {
    if (artifact) status.ref = reference(artifact)
    if (search) status.reason = search.reason
    return status
  }

  tool('check', 'Check artifact freshness against current sources and requirements.',
    { ...requestFields, id: name, revision: z.uuid().optional() }, request => library.check(request), { readOnly: true })
  tool('resolve', 'Reuse, repair, or generate an artifact. Returns a revision or work reference.',
    { ...requestFields, ...query, selected: z.strictObject({ ...pin, reason: name }).optional(), createId: name.optional(), persist },
    async request => outcome(await library.resolve(request)))
  tool('cas', 'Publish a validated artifact if its revision matches. Use null to create.',
    { ...requestFields, id: name, expected: z.uuid().nullable(), artifact, persist }, async request => outcome(await library.cas(request)))
  tool('reconcile', 'Redirect a duplicate to its canonical artifact. Supply both observed revisions. A transactional publisher can also merge validated files.',
    { ...requestFields, canonical: z.strictObject(pin), duplicate: z.strictObject(pin),
      artifact: artifact.omit({ kind: true, catalog: true }).optional() }, request => library.reconcile(request))
  tool('work', 'Look up the publication status of a work reference.', pin, request => library.work(request), { readOnly: true })
  tool('resume', 'Retry publication of the accepted revision.', pin, request => library.resume(request))
  return server
}

export async function mcpPlugin(host, options) {
  if (!host.library) throw new Error('Load the artifact library before the MCP interface')
  const server = createDryragMcpServer({ ...options, library: host.library })
  host.onClose(() => server.close())
  host.mcp = server
}
