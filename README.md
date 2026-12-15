# DRYRAG

![DRYRAG. A grinning yellow rag retrieves the 30°C care label from a card file.](assets/header.png "Let agents reuse each other’s work.")

**Your agent already wrote that `SKILL.md`. Let the next one use it.**

DRYRAG is a Node.js library that lets agents share files across runs. An agent can start with an empty conversation, find a testing skill and use it immediately. When the test command changes, the next agent can revise the skill. If two agents need the same update, they can [share the work](#share-work-across-agents).

DRYRAG keeps the files, their descriptions and their revision history in a store you choose. Your app supplies the generator, checks its output and decides what makes a revision fresh.

- Use [`search`](#find-an-artifact) to find candidates without generating anything.
- Use [`resolve`](#use-the-artifact-library) to get usable files. DRYRAG checks for existing work before it calls your generator.
- Use [MCP](#connect-an-mcp-host) to let an agent inspect a passage before it requests the full artifact.

## Install

Use Node.js 26 or later and ES modules. For search alone, install `dryrag`. The quick start also needs the disk adapter’s two dependencies.

```sh
npm install dryrag 'unstorage@^2.0.0-beta.0' proper-lockfile
```

## Quick start

**Change the input that matters and keep the same key.** The first process creates a file. The next one gets the same revision without calling your generator. The third changes one requirement and gets a new revision.

At the laundry counter, that requirement is the wash temperature.

![Three Node.js processes create a 30°C label, reuse it and revise it to 40°C. Only the first and third print Making a label.](assets/label.gif "Each run opens the same directory.")

Save this as `label.mjs`. The generator writes one line of text so you can see exactly when it runs. The example stores revisions in `./laundry`. It needs no model or API key.

```js
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const limit = Number(process.argv[2])
if (!Number.isInteger(limit) || limit < 1) throw new Error('Supply a temperature in °C')
const store = await openDiskStore('./laundry')
const library = createDryrag({
  ...store,
  generate({ request }) {
    console.log('Making a label')
    return {
      description: 'Wash instructions for the crew shirt',
      source: { limit: request.limit },
      files: { 'label.txt': `Wash at ${request.limit}°C` }
    }
  },
  validate({ artifact }) {
    if (!artifact.files['label.txt']?.trim()) throw new Error('Empty label')
  },
  assess({ request, artifact }) {
    return { state: artifact.source.limit === request.limit ? 'fresh' : 'stale' }
  }
})

try {
  const result = await library.resolve({
    scope: 'laundry', kind: 'label', key: 'crew-shirt', limit
  })
  if (result.status !== 'ready') throw new Error(result.status)
  console.log(result.action, result.artifact.files['label.txt'])
} finally {
  await store.close()
}
```

Start in a directory with no `laundry` folder. Each command starts a new process.

```sh
node label.mjs 30
node label.mjs 30
node label.mjs 40
```

| First shift<br>30°C | Next shift<br>30°C | New limit<br>40°C |
| :---: | :---: | :---: |
| [<img src="assets/created.png" width="92" alt="The attendant writes a new label">](assets/created.png) | [<img src="assets/reused.png" width="92" alt="A wink and the original 30°C label">](assets/reused.png) | [<img src="assets/revised.png" width="92" alt="Surprise! The new label says 40°C">](assets/revised.png) |
| `created` | `reused` | `revised` |

The second run returns the same file and revision ID. Only the first and third runs print `Making a label`.

```text
Making a label
created Wash at 30°C
reused Wash at 30°C
Making a label
revised Wash at 40°C
```

For a testing skill, use the repository and task to identify the work. Save the test command in `source` and check it in `assess`. An unrelated edit can leave the skill fresh.

## Use the artifact library

![One artifact, two revisions. The clerk retrieves both the 30°C and 40°C labels from the same drawer.](assets/archive.jpg "A stable key keeps the revision history together.")

**The key identifies the work. A revision identifies one version of the files.** Use the same `scope` and `key` across runs. Put changing inputs in `source`. If the temperature were part of the key, the two labels would have separate histories.

An artifact contains a description and a set of named files. Call `resolve` to get the artifact for a request. Check `result.status` before using it. A `ready` result contains the complete `artifact` and the `action` that produced it.

Your application controls three decisions.

- `generate({ request, previous, reason })` returns a description and a map of file names to text. Include `source` if you need it to check freshness.
- `validate({ request, artifact })` must throw if a new revision fails your checks. DRYRAG requires a validator before generation.
- `assess({ request, artifact })` returns a `state` and an optional `reason`. Use `fresh` to reuse the files or `stale` or `repair` to generate a revision. If you omit the check or return `unknown`, an existing artifact needs more context.

<details>
<summary>API reference, shared keys and revision conflicts</summary>

- `search({scope, key?, intent?, kind?, catalog?})` — Retrieve bounded candidates and a suggested action. A pending match can be joined.
- `resolve(request)` — Wait for the stable identity's claim, recheck the current revision, then reuse or generate. The default waits for publication. Supply `selected: {id, revision, reason}` to use the host agent's reviewed choice.
- `check({scope, id, ...sourceContext})` — Return the freshness state and observed revision. A missing ID returns `revision: null`.
- `cas({scope, id, expected, artifact})` — Validate and create when `expected` is null, or replace the specified current revision. A conflicting write returns the current revision. Include the kind and any catalog in the draft.
- `read({scope, id, revision?})` — Read the current or pinned revision. Supply `{file,span:[start,end]}` as a second argument for a bounded excerpt. Offsets count UTF-16 code units.
- `work({scope, id, revision})` — Inspect publication from another process.
- `resume({scope, id, revision})` — Retry an accepted revision after a publication error or process exit.
- `reconcile({scope, canonical, duplicate})` — Supply both observed `{id,revision}` references to alias compatible artifacts. Search returns the canonical ID. Historical reads of the duplicate still work.

Use a stable key when multiple agents might request the same output. Without one, a successful semantic match uses the stored ID. On a confirmed miss, a host can supply `identify({request})` to map typed domain inputs to a canonical ID across paraphrases, or propose a `createId` on one request. Otherwise DRYRAG derives an ID from the normalized intent, kind and catalog. Two differently worded simultaneous misses can still generate distinct IDs. On etcd or Git, pass a combined draft in the optional `artifact` field of `reconcile`. The host validates it and publication checks both observed revisions. On a local filesystem, use `cas` to save the merged revision first, then reconcile the duplicate against that revision. A concurrent edit causes a conflict.

The local disk configuration coordinates processes on one host. For networked workers, supply a transactional authority such as the etcd integration below. Every writer must use the same authority. The optional `blobs` setting sends immutable revision files to a separate shared Unstorage instance. A fresh agent needs access to both the authority and those files.

</details>

<details>
<summary>Serve a validated result while publication continues</summary>

This fragment uses your own `judge`, `assess`, `generate`, `validate` and `serve` functions with the disk dependencies from the quick start.

```js
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const store = await openDiskStore('./artifacts')
const library = createDryrag({ ...store, judge, assess, generate, validate })
const request = { scope: 'booking', kind: 'ui', key: 'outbound-flights',
  intent: 'Show outbound flights', catalog: 'web-v1' }

const result = await library.resolve({ ...request, persist: 'background' })
if (result.status === 'pending') {
  serve(result.artifact)                    // validated, with a durable work reference
  const publication = await result.persistence
  console.log(publication.status)           // published, proposed, or conflict
} else if (result.status === 'ready') {
  serve(result.artifact)
}
await store.close()
```

Background delivery occurs after validation and acceptance of the staged bytes. A live process must keep the persistence promise alive. On restart, pass the work reference to `resume`. A generator that crashes before acceptance can run again after its claim expires. Stale workers cannot advance a fenced head.

</details>

## Find an artifact

**A search match tells you where to look. It does not certify freshness.** Use `check` to ask whether a stored artifact is current, or `resolve` to let DRYRAG act on that assessment.

Supply a scope and either an exact key or an intent. An exact key can select a revision without a model call. With an intent and no judge, the agent reviews the candidates.

To reproduce what an earlier agent saw, save the artifact’s `scope`, `id` and `revision` and pass them to `read`. Without a revision, `read` returns the current files. You can also follow `parentRevision` back one step.

<details>
<summary>Read both labels from the quick start</summary>

Save this as `find.mjs` beside `label.mjs`. Run `node find.mjs` in the same directory after the three quick start commands.

```js
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const store = await openDiskStore('./laundry')
const library = createDryrag(store)
try {
  const result = await library.search({ scope: 'laundry', key: 'crew-shirt' })
  if (result.action !== 'reuse') throw new Error(result.action)
  const current = await library.read(result.match)
  console.log(current.files['label.txt'])
  if (current.parentRevision) {
    const previous = await library.read({
      ...result.match, revision: current.parentRevision
    })
    console.log(previous.files['label.txt'])
  }
} finally {
  await store.close()
}
```

The current label comes first. The second line comes from the earlier revision.

```text
Wash at 40°C
Wash at 30°C
```

</details>

| Search action | Meaning |
| --- | --- |
| `reuse` | The selected published revision fits the lookup. The caller still owns validation for its task. |
| `join` | The selected record represents pending work. |
| `needs-context` | Inspect the candidates, supply constraints, or ask a more specific question. |
| `missing` | The key or eligible scope is empty, or the judge rejected every eligible record. |

Provider and retrieval errors reject the call. A rejected partial shortlist stays inconclusive. The `omitted` field counts eligible records the judge or caller did not see. Search never invokes a generator.

<details>
<summary>Search a snapshot with Orama using only dryrag</summary>

Run this ES module with `dryrag` installed. The first lookup finds a candidate by its exported name. The second prints `reuse r1`.

```js
import { createDryrag } from 'dryrag'
import { createRetrieval } from 'dryrag/orama'

const retrieval = await createRetrieval([{
  id: 'reservation-service', scope: 'booking', kind: 'skill', revision: 'r1',
  description: 'Withdraw an existing restaurant booking through the service interface.',
  entries: ['withdrawBooking']
}])

const rag = createDryrag({ retrieval })
const result = await rag.search({ scope: 'booking', intent: 'withdrawBooking' })
console.log(result.candidates)

const selected = await rag.search({ scope: 'booking', key: 'reservation-service' })
console.log(selected.action, selected.match.revision) // reuse r1
```

The intent search returns `needs-context` and a summary of `reservation-service`. The host can inspect that candidate. The example uses lexical search. For hybrid search, pass `{ embed, dimensions }` as the second argument to `createRetrieval`. The host's `embed(texts)` returns one number array per input, in order, for both indexing and querying. The benchmark uses a real local encoder and reranker. [Reference model setup](evals/retrieval/models.mjs)

A search requires a scope and either a key or an intent. A key selects a single identity within that scope. Optional kind and catalog constraints apply to both paths. The snapshot contains one record per scope and ID. Set `state: 'pending'` to advertise work in progress. Replace the snapshot when the source changes.

For a live search service, pass `retrieval` to the library. DRYRAG checks the returned references against current, eligible heads. With `verifyMisses: true`, the judge can review remaining records even if the first page is empty. A custom retriever can provide `remaining({ scope, kind, catalog, exclude, limit })`. Returned revisions must still match the authority. Partial coverage stays inconclusive. The built-in Orama index supports `retrievalOptions: {embed, dimensions, cache, embeddingModel}`. Set `cache` to a persistent Unstorage instance and `embeddingModel` to the encoder's pinned ID and revision to reuse summary embeddings across processes. Each new query still gets its own embedding.

</details>

<details>
<summary>Find a capability inside a reference file</summary>

When publishing a skill or component, the author can name a public symbol or command and give its location in the artifact. This draft identifies a helper in a provider reference.

```js
const file = 'references/hooks.md'
const line = 'Use verifyDeliveryMac to authenticate the event.'
const files = { [file]: line }
const passages = [{ label: 'verifyDeliveryMac', file, span: [0, line.length] }]
```

To index a complete text file, include `searchableFiles` in the generator result or CAS draft and enable `retrievalOptions: { indexPassageText: true }` on the reader. DRYRAG records bounded passages for each named file at publication. Revisions recompute those offsets. Manual pointers can select narrower spans in other files.

This fragment uses `specText` and `componentSource` from the host.

```js
const artifact = {
  kind: 'ui', description: 'Render a receipt',
  files: { 'ui.json': specText, 'component.tsx': componentSource },
  searchableFiles: ['ui.json', 'component.tsx']
}
```

The booking benchmark indexes its stored `ui.json`, including field bindings. A producer can also attach source to make function names, comments and API declarations searchable as text. The benchmark's React renderer runs in the host and stays outside the artifact. Existing revisions retain the passage coverage they had at publication.

Include `files` and `passages` in the generator result or CAS draft. The validator checks each label against its file and UTF-16 offsets. Orama indexes the labels alongside the artifact description. Set `retrievalOptions: { indexPassageText: true }` to also search the text inside each published span. The built-in library reads the pinned files and caches the spans by revision. Text outside declared spans stays out of the index. A symbol lookup returns the parent revision and up to two passage references. The shortlist still fits the configured token budget. Request the text with `library.read(candidate, passage)` or send the ID, revision, file and span to the MCP `inspect` tool. The optional intent judge can also inspect a named passage before it selects an artifact. A read that exceeds the remaining evidence budget returns uncertainty. After a revision replaces a command, a fresh search finds the replacement and a pinned read still opens the old instructions.

</details>

## Share work across agents

**Two agents can both see a miss and still make just one generator call.** A search alone cannot prevent a race. With `resolve`, the disk adapter gives one process at a time the right to update the same artifact.

![Agent A claims the work, generates a revision and publishes it. Agent B waits, checks the new revision and reuses it when fresh.](assets/shared-work.png "Two processes share a directory, scope and key.")

The second agent checks the revision **after it gets the lock**. If `assess` returns `fresh`, both agents receive the same files and revision ID. If the first result is already stale for the second request, DRYRAG can generate another revision.

Use the same directory, scope and key on one host. Different keys can trigger separate work. For workers on different hosts, use a [shared coordinator](#storage-and-publication).

<details>
<summary>Run two processes against an empty store</summary>

Start in a fresh directory with `label.mjs` and the quick start dependencies. Run these commands in a POSIX shell.

```sh
node label.mjs 30 &
node label.mjs 30 &
wait
```

Either process can win. Look for one `Making a label` line, one `created` and one `reused`. Run `node label.mjs 40` next. The key stays the same, but the freshness check now calls for a revision.

</details>

## Find packages by capability

The `dryrag/examples/project-skills` export turns committed package sources into a searchable library of `SKILL.md` files and references. An agent can read the matching passage without a checkout. To refresh the skill, provide the checkout.

<details>
<summary>Create a skill for each package and search the references</summary>

Pass a local checkout, a workspace root, or an individual package directory. The example reads committed manifests across JavaScript/TypeScript (`package.json`, `pnpm-workspace.yaml`), Rust (`Cargo.toml` and Cargo workspaces), Python (`pyproject.toml`, `uv` workspaces, `setup.cfg`), Go (`go.work`, `go.mod`), PHP (`composer.json`), Dart (`pubspec.yaml`), and unversioned documentation, schema, or configuration repositories (falling back to the credential-free `origin` slug or directory name). It reads committed Git objects without executing repository scripts.

Each artifact contains a semantically structured `SKILL.md`, human- and agent-readable `references/<slug>.md` files with topic outlines, and the commit used for generation. The offline author organizes usage examples under their documented headings, lists exported entry points and symbols, and strips Storybook MDX boilerplate. Pass `generateJson` to `openProjectSkills` to use a model that cites the source for each step. The [checkout examples](CONTRIBUTING.md#use-a-model-for-generation) use `DRYRAG_GENERATION_MODEL` for this option. Only the bounded evidence for the selected package goes to the author. Orama searches the stored skill and reference text. The search judge receives short summaries and can inspect pinned excerpts. [Package authoring skill](examples/skills/document-package/SKILL.md)

Install the optional packages for this example. The fragment assumes that you have two local checkouts at `../supply` and `../replaces`. Replace those paths with your own.

```sh
npm install simple-git smol-toml ini mdast-util-from-markdown mdast-util-to-string micromatch semver yaml 'unstorage@^2.0.0-beta.0' proper-lockfile
```

```js
import { openProjectSkills } from 'dryrag/examples/project-skills'

const { library, packages, catalog } = await openProjectSkills({
  repositories: ['../supply', '../replaces'], storeDir: './skills'
})
const request = { scope: 'team', kind: 'skill', catalog }
try {
  for (const key of packages) await library.resolve({ ...request, key })
  const search = await library.search({ ...request, intent: 'register middleware plugins' })
  for (const candidate of search.candidates) {
    const [passage] = candidate.passages ?? []
    if (passage) console.log(candidate.id, await library.read(candidate, passage))
  }
  // With a configured judge, resolve the selected package against its current checkout.
  if (search.match) {
    const { id, revision } = search.match
    const selected = { id, revision, reason: search.evidence ?? search.reason }
    const result = await library.resolve({ ...request, selected })
    if (result.status === 'ready') console.log(result.artifact.files['SKILL.md'])
  }
} finally {
  await library.close()
}
```

For a workspace such as `mcp-layer`, passing the root discovers members such as `@mcp-layer/openapi`. Sumo also publishes modules through its root export map. For a directory matched by an explicit workspace pattern such as `packages/*`, the example groups its named public exports under the shortest concrete import, such as `sumo/messenger`. Related imports such as `sumo/messenger/reference/http` lead to that skill. A subpath skill uses its owner's version and its own directory's evidence. Internal folders without a package manifest or a named public export do not generate skills.

`library.check({ scope, id })` reports freshness. A major or minor version change triggers a revision. A change to manifest API fields, the README, documentation, examples, or tracked public source inputs also triggers a revision, even at the same version. A patch number alone reuses the skill. The source comparison is conservative and can refresh a skill after an internal implementation edit. A fresh agent can search without a checkout. To check or refresh a selected package, supply its checkout.

The skill records its original `createdAt`, the current revision's `generatedAt`, source version and commit. Up to twelve text references of at most 64 KiB each are retained, with the README and entry points first. The fingerprint covers all recognized inputs, including omitted files. `source.paths` and `source.omittedFiles` show coverage. Each package name must identify one source in the scope. For packages without repository metadata, keep the same checkout path across refreshes.

</details>

## Connect an MCP host

**How much of the file enters the agent’s context?** With `dryrag/mcp`, the agent can look at a summary, inspect one passage or request the complete artifact. Bind the server to one authorized scope.

![A robot asks how hot to wash a shirt. The clerk finds 40°C in the label and hands back only those four characters.](assets/inspect.jpg "Inspect a span of a pinned revision.")

| Tool | What the agent receives |
| --- | --- |
| `search` | Up to three candidate summaries. An exact match includes a reference to the revision. |
| `inspect` | Just the selected span. For `label.txt`, offsets `[8, 12]` return `40°C`. |
| `read` | The complete artifact, including `label.txt` with `Wash at 40°C`. |

The default evidence limit is 2,000 tokens per response. Full delivery through `read` has a separate payload. A small excerpt saves context. A client with `read` access can still request the whole file.

<details>
<summary>Give an MCP client read-only access to the laundry</summary>

After the quick start, install `@modelcontextprotocol/server@^2.4.0`. Save this as `desk.mjs` beside `label.mjs`. Configure your MCP client to start `node desk.mjs` over stdio in that directory.

```js
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'
import { createDryragMcpServer } from 'dryrag/mcp'

const store = await openDiskStore('./laundry')
const { search, read } = createDryrag(store)

serveStdio(() => createDryragMcpServer({
  library: { search, read },
  scope: 'laundry',
  instructions: 'Search for a label. Read the matching revision.'
}))
```

The server exposes three tools. After the three quick start commands, try these calls in order.

1. Call `search` with `{"key":"crew-shirt"}`. Keep `match.id` and `match.revision`.
2. Call `inspect` with that `id` and `revision`, `file: "label.txt"` and `span: [8, 12]`. It returns `40°C`. The span uses UTF-16 offsets and excludes the end.
3. Call `read` with the same `id` and `revision`. The complete artifact includes `label.txt` with the text `Wash at 40°C`.

The client can read any label in this scope. The server exposes no write tools.

</details>

<details>
<summary>Enable generation and publication for a booking agent</summary>

This fragment imports your configured library from `./booking-library.mjs`.

Install `@modelcontextprotocol/server` in the host. Put this file next to the module that exports your configured library. Bind one authorized scope to each server. The SDK supplies the transport and tool validation.

```js
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createDryragMcpServer } from 'dryrag/mcp'
import { library } from './booking-library.mjs'

serveStdio(() => createDryragMcpServer({
  library,
  scope: 'bookings',
  instructions: 'Search for an existing view. Inspect the selected revision before requesting a repair.'
}))
```

Use a standard MCP client to start this module with Node. For example, run `npx mcporter list --stdio "node ./booking-mcp.mjs"` to list its tools. Add domain-specific inputs to `requestFields` as Zod fields. The host controls the scope, allowed operations and instructions.

Use `search` to retrieve up to three summaries. Use `inspect` with the candidate ID, revision, file and UTF-16 span. Pass the selected ID, revision and reason to `resolve` in its `selected` field. Call `read` with the returned `ref` for complete delivery. With `persist: "background"`, poll `work` with the returned work reference and read the published revision. Use `resume` to retry an interrupted publication. Use `check` for freshness, `cas` for a conditional write and `reconcile` for an approved duplicate.

If a tool returns a clarification question, the calling agent obtains the answer and retries the tool. [Answer a clarification](#answer-a-clarification)

The server limits each evidence response to 2,000 tokens by default. Configure this with `evidenceTokens`. Full delivery through `read` has a separate payload. The calling agent controls the total evidence across calls. [Official MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)

</details>

## Let a judge select

<img align="right" width="132" src="assets/judge.png" alt="The clerk wonders which of two care tags to choose, 30°C or 40°C.">

An intent can match more than one artifact. A judge can select a candidate, ask for more context or report a miss. For example, “the usual label” might need a follow-up question if two shirts have different care instructions.

The default budget is 2,000 tokens of evidence across a search. The host can supply a judge or make the decision itself.

<details>
<summary>Use OpenAI, Jev or your own judge</summary>

This fragment uses `createDryrag` and `retrieval` from the Orama example. Install `openai` and set `OPENAI_API_KEY`. The request sends evidence to OpenAI and can incur charges.

```js
import OpenAI from 'openai'
import { openaiJudge } from 'dryrag/decisions/openai'

const withJudge = createDryrag({ retrieval, judge: openaiJudge(new OpenAI()) })
const answer = await withJudge.search({
  scope: 'booking', kind: 'skill', intent: 'How do I cancel through the booking API?'
})
```

The OpenAI judge compares the requested operation with the inputs and outputs of each candidate. When the request omits a catalog and another catalog offers the same capability, the judge asks which target to use. [Answer a clarification](#answer-a-clarification)

**The judge sends evidence to OpenAI.** For a published skill with passage references, the judge can send up to two excerpts from the selected revision for verification. The storage-backed library supplies the reader. A retrieval-only host can pass `readExcerpt(candidate, { file, span })` to `createDryrag`. Return only the authorized span from that revision, or `null` if it is unavailable.

If the passages rule out the proposed skill, the judge can check another candidate. A missing read, a refusal or a request that exceeds the model budget returns `needs-context`. Provider errors reject the call. A search can make several model calls. The optional `onUsage` callback runs once per response.

For Jev, install `@typesafe-ai/sdk` and pass `jevJudge(new TypeSafeClient())`. Import the factory from `dryrag/decisions/jev`. The core package can run without model clients. [Jev example](examples/decisions/jev.mjs) · [OpenAI example](examples/decisions/openai.mjs)

For prose in an empty scope, the judge receives an empty candidate list. It can confirm a concrete miss or return a clarification. Without a judge, an empty prose lookup requires a caller-supplied creation identity before resolution can start generation. An exact key can resolve without a model call.

A custom judge returns `{ action: 'select', id, evidence }`, `{ action: 'needs-context', question }`, or `{ action: 'missing' }`. The evidence and question fields are optional and accept up to 300 characters each. Each candidate identifies a revision. Only offered candidates can be selected. The judge can rewrite the intent once and inspect two excerpts via a host-supplied `readExcerpt(candidate, { file, span })` callback. The callback controls access to the file and returns a bounded excerpt for that revision. A host can supply `rerank({ intent, candidates })` to reorder the retrieved IDs before the top three reach the judge.

The default cumulative evidence allowance is 2,000 tokens. It covers serialized candidate lists, pinned excerpts and each additional read of a candidate's catalog, description and entry points through `inspectTarget(id)`. Configure `evidenceTokens` and supply a model-compatible `countTokens(text)` if the provider uses a tokenizer other than the default o200k_base.

The bundled judge factories also check the size of each complete model request before sending it. Pass `{ contextTokens, framingTokens, countTokens }` as the fourth argument to `intentJudge`, `jevJudge` or `openaiJudge`. The defaults allow 4,096 tokens and reserve 128 for message framing, in addition to the reply allowance. When a request exceeds the allowance, the judge returns `needs-context`.

</details>

<details>
<summary>Use Apple Foundation Models (experimental)</summary>

Run `fm models` on a Mac with macOS 27 or later and confirm the system model is available. The [standalone evaluator](https://www.npmjs.com/package/fm-decisions) runs `fm respond --model system` locally. It needs no server. Install the evaluator in your application with `npm install fm-decisions@^0.1.0`.

This fragment uses the `retrieval` snapshot from the Orama example.

```js
import { createDryrag } from 'dryrag'
import { fmJudge } from 'dryrag/decisions/fm'
import * as evaluator from 'fm-decisions'

const library = createDryrag({ retrieval, judge: fmJudge(evaluator) })
const result = await library.search({ scope: 'booking', intent: 'Find available tables for dinner.' })
```

With a retrieval-only client, provide `readExcerpt` to verify published skill passages. The evaluator checks short descriptions first. It splits oversized requests and checks the evidence for each proposed candidate separately. DRYRAG keeps its shared evidence budget across all calls. Ambiguous or incomplete checks return `needs-context`. Provider failures reject the search.

For short catalogs, try the optional [`fm-profile` package](packages/fm-profile/README.md). It checks the goal before showing the model any candidates. It uses escaped XML for comparisons and a separate output schema for each check. It can inspect one source per candidate. Longer inputs, multiple passages and model refusals can require clarification.

Run `npm pack ./packages/fm-profile` in the checkout and install the resulting tarball in the host application. Use `import * as evaluator from 'fm-profile'` in the example above. The existing `fmJudge` and `fmPlugin` accept either evaluator. Generation stays separate.

The profile passed the four release suites but selected an email service for a text message in a separate catalog. Check the [results and failed cases](docs/release.md#apple-foundation-models) before you automate reuse or generation. For requests with an explicit delivery channel, you can [enable a second check](docs/plugins.md#apple-foundation-models).

</details>

### Answer a clarification

If `search` returns `action: "needs-context"` or `resolve` returns `status: "needs-context"`, the call has finished. An ambiguous request stops before DRYRAG claims work or starts generation, even with background publication.

Check `question`, `reason` and the available evidence. Ask the user only for missing information. Retry the original request with the same scope and constraints. Set `catalog` to specify the target or update `intent` to clarify the operation.

<details>
<summary>Retry a search after the user selects a catalog</summary>

These fragments use a configured `library` with a judge and more than one matching catalog.

The host searches for a departure display.

```js
const request = { scope: 'concierge', kind: 'view', intent: 'Show the departure gate and delay.' }
const first = await library.search(request)
// first.action is 'needs-context'. first.question asks which catalog to use.
```

The host shows the question to the user. After the user answers “kiosk”, the host makes the second call.

```js
const next = await library.search({ ...request, catalog: 'kiosk' })
console.log(next.action, next.match?.id)
```

MCP clients follow the same flow. Read the JSON result from the tool response, then call `search` or `resolve` again with the clarified arguments. The MCP server binds the authorized scope. [Two-turn MCP integration test](test/mcp.test.js)

</details>

## Storage and publication

**When can another agent see the new revision?** By default, `resolve` waits for publication. Background mode can return a validated artifact to the caller while publication is still pending. Keep the `persistence` promise alive and check its outcome.

On one host, the disk adapter coordinates writers through a shared directory. For distributed writes, all workers need the same transactional authority.

<img align="right" width="118" src="assets/publish.png" alt="The clerk sends the finished label on its way.">

The Git publisher can commit directly or open a pull request. With a pull request, readers of the target branch see the new revision after the merge. See the [plugin guide](docs/plugins.md) for providers and dependencies.

<details>
<summary>Load native Avvio plugins</summary>

Pass native Avvio plugins to `createDryrag` and await startup. Use `host.use(plugin, options)` for a plugin that needs configuration. A host can mix bundled integrations and plugins from npm.

Install the disk dependencies from the quick start. This example creates `./artifacts` and prints `missing` when the directory is new.

```js
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'
import { oramaPlugin } from 'dryrag/orama'

const library = await createDryrag({
  plugins: async host => {
    host.use(diskPlugin, { directory: './artifacts' })
    host.use(oramaPlugin)
  }
})
try {
  const result = await library.search({ scope: 'travel', key: 'flight-details' })
  console.log(result.action)
} finally {
  await library.close()
}
```

The plugin guide covers third-party storage, model judges, MCP and resource ownership. [Plugin guide](docs/plugins.md)

</details>

<details>
<summary>Bring your own Unstorage driver</summary>

This fragment imports your driver and coordinator from `./infrastructure.mjs`.

Use the storage driver's standard Unstorage API. A vendor package or your application can supply the driver. Pass your existing coordinator when the library must write.

```js
import { createStorage } from 'unstorage'
import { createDryrag } from 'dryrag'
import { driver, coordinator } from './infrastructure.mjs'

const storage = createStorage({ driver })
const library = createDryrag({ storage, coordinator })
try {
  console.log((await library.search({ scope: 'booking', key: 'reservation-guide' })).action)
} finally {
  await storage.dispose()
}
```

For local files, `openDiskStore` supplies configured storage and a shared filesystem lock. For distributed writes, `createEtcdStore` supplies a fenced claim. The package also ships ESM entry points for Git publication, Orama search, model judges and MCP. The integration guide shows a runnable storage example and the consistency requirements for each operation. [Integration guide](docs/plugins.md)

</details>

<details>
<summary>Share generation across processes with etcd</summary>

This fragment requires `etcd3`, an `ETCD_URL` for your cluster and your own `generate`, `assess` and `validate` functions. It can write to the cluster.

Give each worker the same etcd cluster, namespace, and artifact key. Pass your existing `etcd3` client to `createEtcdStore`. The client supplies authentication, TLS, retries for transport errors, and lease renewal. DRYRAG decides which artifact identities must share a claim and which revisions the transaction must compare. [etcd3](https://github.com/microsoft/etcd3)

```js
import { Etcd3 } from 'etcd3'
import { createDryrag } from 'dryrag'
import { createEtcdStore } from 'dryrag/etcd'

const client = new Etcd3({ hosts: process.env.ETCD_URL })
const store = createEtcdStore(client, { namespace: 'acme-artifacts' })
const library = createDryrag({ ...store, generate, assess, validate })

try {
  const result = await library.resolve({ scope: 'travel', kind: 'ui', key: 'flight' })
  // Serve result.artifact when result.status is 'ready'.
} finally {
  client.close()
}
```

The store uses a 30-second renewable lease and a five-minute claim wait by default. Use `ttl` (seconds) and `waitMs` (milliseconds) to change them. Lease expiry lets a second worker take over. If the first worker stopped before it staged its output, the new worker can generate again. Once DRYRAG accepts the staged revision, a new worker can finish publication from those bytes. Close the client after all background persistence promises settle.

By default, this configuration stores each revision as a single JSON value in etcd. Pass a shared blob store for larger revisions. Keep serialized artifacts within the cluster request size limit.

</details>

<details>
<summary>Publish revisions to Git or open a pull request</summary>

This fragment assumes an authenticated `octokit` client.

Use a dedicated repository with an existing target branch. Give Git a commit identity and credentials with the permissions for that branch. Install `simple-git` and `unstorage` for Git publication. For pull requests, supply an authenticated Octokit client with `rest.pulls` methods.

```js
import { createGitPublisher } from 'dryrag/git'

const publisher = createGitPublisher({
  remote: 'git@github.com:acme/artifacts.git',
  branch: 'main',
  mode: 'pull-request', // or 'direct'
  owner: 'acme',
  repo: 'artifacts',
  octokit,
  project: artifact => artifact.kind === 'skill' ? `skills/${artifact.id}` : null
})
```

Each operation observes one commit on the target branch. Use `publish({ artifact, expected })` with a validated immutable revision and the previous published revision, or `null` for a new ID. A direct writer retries a competing push and checks the current revision again. A pull request writer uses one branch per operation. A retry can recover a pushed branch or a pull request after the response is lost. Supply `project(artifact)` to write repository-relative files—either a target directory path for `artifact.files` or an explicit `{ [path]: content }` map—in the same commit or pull request. Revision updates delete obsolete projected paths, duplicate aliases delete the duplicate's projected paths, and collisions with `dryrag/` or paths owned by another file fail before commit. `list({scope})` and `read({scope,id})` read the target branch. Proposed artifacts become visible there after merge. `read({scope,id,revision})` reads a pinned revision. Writes use an isolated shallow clone per operation. Reads reuse one local shallow checkout, check the remote branch tip before reading mutable heads, and serve already-fetched pinned revisions from disk. To retain the read checkout across restarts, install `proper-lockfile` and pass a dedicated `directory`. Each active publisher needs its own cache directory. Call `close()` to release the directory for the next publisher.

`reconcile({scope,canonical,duplicate})` takes an ID and observed revision for each item, records an alias for compatible artifacts, and preserves the old revision. Direct mode checks both heads on each push attempt. Pull request mode includes both observed heads in the proposed commit. A change to either head causes a merge conflict with the default Git merge driver. A reviewer who overrides a conflict controls the content that goes into the target branch.

The Git client does publication and the shared coordinator owns generation claims. Independent checkouts need the same authority to avoid duplicate generation.

</details>

## Status and help

DRYRAG 0.2.0 requires Node.js 26 or later. The Apple Foundation Models integration is experimental. See the [release results and known failures](docs/release.md) before you automate selection.

[Plugin guide](docs/plugins.md) · [Examples and contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
