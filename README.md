# DRYRAG

Find, reuse, and revise artifacts across agent runs. The repository includes two executable benchmarks for the artifact lifecycle. The separate retrieval gate measures whether a general-purpose judge selects the right artifact.

## Install

Install DRYRAG in a Node.js 26 project and import it from an ES module.

```sh
npm install dryrag
```

For the disk storage example below, also install its two dependencies.

```sh
npm install 'unstorage@^2.0.0-beta.0' proper-lockfile
```

## Load plugins

Pass native Avvio plugins to `createDryrag` and await startup. Use `host.use(plugin, options)` for a plugin that needs configuration. A host can mix bundled integrations and plugins from npm.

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

## Bring your own storage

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

## What the package owns

DRYRAG owns artifact identity, reuse decisions, evidence limits, freshness, conditional revision changes and publication policy. Use existing storage drivers, Orama, model SDKs, Git clients and MCP transports. The host supplies configuration, logging and authentication. An existing MCP CLI can call the package. [Ownership policy](docs/plans/2026-11-19-2255-feat-dryrag-plan.md#ownership)

## Run the end-to-end examples

Use Node.js 26 and run `npm ci` in the checkout.

| Command | What to inspect |
| --- | --- |
| `npm run example:ui` | An agent generates a json-render flight view. Another agent finds it and renders a different booking without generation. A later agent adds the missing party size to a restaurant reservation view. Open the resulting HTML files to compare the revisions. |
| `npm run example:skill` | Agents generate and use a repository testing skill, reuse it after an unrelated edit, and refresh it after the repository's test command changes. Inspect the resulting `SKILL.md` and its testing reference. |
| `npm run example:skill -- ../supply ../replaces` | Create or refresh one capability skill per checkout in a persistent library. |
| `npm run test:e2e` | Run the UI and both skill scenarios with their repeatable local generators and assert the outcomes. |

The examples open a new agent and store handle on each visit. They use the same public `createDryrag({ storage, withClaim, judge, generate, assess, validate })` API. `resolve(request)` searches before generation and reports `created`, `reused`, or `revised` with a complete artifact. `read({ scope, id, revision })` retrieves the pinned files. The examples use the Unstorage disk driver and a per-artifact filesystem lock for callers sharing one local directory. Each benchmark starts with a new directory and prints its outputs.

Generation and selection are separate inputs. By default the examples use deterministic host callbacks and domain-specific selection rules. The live mode exercises model-based **generation** with the same validation and reuse assertions. Select an OpenAI-compatible endpoint and run either example:

```sh
DRYRAG_GENERATION_MODEL=your-model DRYRAG_GENERATION_BASE_URL=http://127.0.0.1:8080/v1 npm run example:ui
DRYRAG_GENERATION_MODEL=your-model DRYRAG_GENERATION_BASE_URL=http://127.0.0.1:8080/v1 npm run example:skill
```

For the OpenAI endpoint, use `OPENAI_API_KEY`. For another hosted endpoint, use `DRYRAG_GENERATION_API_KEY`. The model reads the [skill authoring instructions](examples/skills/create-repository-skill/SKILL.md) on each repository skill generation. To evaluate model-based selection as well, set `DRYRAG_EXAMPLE_JUDGE=openai` or `DRYRAG_EXAMPLE_JUDGE=jev` with the corresponding provider credentials. Hosted calls can incur charges. Invalid model output fails validation before publication. See the [implementation plan](docs/plans/2026-11-19-2255-feat-dryrag-plan.md) for distributed coordination and GitHub publication.

## Find packages by capability

Pass a local checkout, a workspace root, or an individual package directory. The example reads committed manifests across JavaScript/TypeScript (`package.json`, `pnpm-workspace.yaml`), Rust (`Cargo.toml` and Cargo workspaces), Python (`pyproject.toml`, `uv` workspaces, `setup.cfg`), Go (`go.work`, `go.mod`), PHP (`composer.json`), Dart (`pubspec.yaml`), and unversioned documentation, schema, or configuration repositories (falling back to the credential-free `origin` slug or directory name). It reads committed Git objects without executing repository scripts.

```sh
npm run example:skill -- --store .cache/team-skills ../supply ../replaces
npm run example:skill -- --store .cache/team-skills --search "plugin system"
```

The second command opens the stored library in a new process. The search returns ranked candidates and a pinned excerpt. With a judge configured, it can also select a match or ask for clarification. Try “Which package can register and run middleware plugins?” The default scope is `my-packages`. Use `--scope` to select another library namespace.

For a workspace such as `mcp-layer`, passing the root discovers members such as `@mcp-layer/openapi`. Sumo also publishes modules through its root export map. For a directory matched by an explicit workspace pattern such as `packages/*`, the example groups its named public exports under the shortest concrete import, such as `sumo/messenger`. Related imports such as `sumo/messenger/reference/http` lead to that skill. A subpath skill uses its owner's version and its own directory's evidence. Internal folders without a package manifest or a named public export do not generate skills.

```sh
npm run example:skill -- --store .cache/team-skills ../mcp-layer ../sumo
npm run example:skill -- --store .cache/team-skills --search "createHttpMessengerServer"
```

Each artifact contains a semantically structured `SKILL.md`, human- and agent-readable `references/<slug>.md` files with topic outlines, and the commit used for generation. The offline author organizes usage examples under their documented headings, lists exported entry points and symbols, and strips Storybook MDX boilerplate. Set `DRYRAG_GENERATION_MODEL` to have a model author topical sections and cite exact source evidence for each step. Only the bounded evidence for the selected package goes to the author. Orama searches the stored skill and reference text. The search judge receives short summaries and can inspect pinned excerpts. [Package authoring skill](examples/skills/document-package/SKILL.md)

The package example uses the regular artifact API. In an installed project, add `simple-git`, `smol-toml`, `ini`, `mdast-util-from-markdown`, `mdast-util-to-string`, `micromatch`, `semver`, `yaml`, `unstorage`, and `proper-lockfile` for the disk example.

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

`library.check({ scope, id })` reports freshness. A major or minor version change triggers a revision. A change to manifest API fields, the README, documentation, examples, or tracked public source inputs also triggers a revision, even at the same version. A patch number alone reuses the skill. The source comparison is conservative and can refresh a skill after an internal implementation edit. A fresh agent can search without a checkout. To check or refresh a selected package, supply its checkout.

The skill records its original `createdAt`, the current revision's `generatedAt`, source version and commit. Up to twelve text references of at most 64 KiB each are retained, with the README and entry points first. The fingerprint covers all recognized inputs, including omitted files. `source.paths` and `source.omittedFiles` show coverage. Each package name must identify one source in the scope. For packages without repository metadata, keep the same checkout path across refreshes.

## Use the artifact library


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

The host supplies `generate({ request, previous, reason })` and `validate({ request, artifact })`. The generator returns a description and a map of file names to file contents. The validator throws if a revision fails its contract. The optional `assess({ request, artifact })` returns a state of `fresh`, `repair`, `stale`, or `unknown` and can include a reason. An unknown assessment leaves the decision with the caller.

| Call | Outcome |
| --- | --- |
| `search({scope, intent, kind?, catalog?, key?})` | Retrieve bounded candidates and a suggested action. A pending match can be joined. |
| `resolve(request)` | Wait for the stable identity's claim, recheck the current revision, then reuse or generate. The default waits for publication. Supply `selected: {id, revision, reason}` to use the host agent's reviewed choice. |
| `check({scope,id,...sourceContext})` | Return the freshness state and observed revision. A missing ID returns `revision: null`. |
| `cas({scope,id,expected,artifact})` | Validate and create when `expected` is null, or replace the specified current revision. A conflicting write returns the current revision. Include the kind and any catalog in the draft. |
| `read({scope,id,revision?})` | Read the current or pinned revision. Supply `{file,span:[start,end]}` as a second argument for a bounded excerpt. Offsets count UTF-16 code units. |
| `work({scope,id,revision})` | Inspect publication from another process. |
| `resume({scope,id,revision})` | Retry an accepted revision after a publication error or process exit. |
| `reconcile({scope,canonical,duplicate})` | Supply both observed `{id,revision}` references to alias compatible artifacts. Search returns the canonical ID. Historical reads of the duplicate still work. |

Use a stable key when multiple agents might request the same output. Without one, a successful semantic match uses the stored ID. On a confirmed miss, a host can supply `identify({request})` to map typed domain inputs to a canonical ID across paraphrases, or propose a `createId` on one request. Otherwise DRYRAG derives an ID from the normalized intent, kind and catalog. Two differently worded simultaneous misses can still generate distinct IDs. On etcd or Git, pass a combined draft in the optional `artifact` field of `reconcile`. The host validates it and publication checks both observed revisions. On a local filesystem, CAS the merged revision first, then reconcile the duplicate against that revision. A concurrent edit causes a conflict.

Background delivery occurs after validation and acceptance of the staged bytes. A live process must keep the persistence promise alive. On restart, pass the work reference to `resume`. A generator that crashes before acceptance can run again after its claim expires. Stale workers cannot advance a fenced head.

The local disk configuration coordinates processes on one host. For networked workers, supply a transactional authority such as the etcd integration below. Every writer must use the same authority. The optional `blobs` setting sends immutable revision files to a separate shared Unstorage instance. A fresh agent needs access to both the authority and those files.

For a live search service, pass `retrieval` to the library. DRYRAG checks the returned references against current, eligible heads. With `verifyMisses: true`, the judge can review remaining records even if the first page is empty. A custom retriever can provide `remaining({ scope, kind, catalog, exclude, limit })`. Returned revisions must still match the authority. Partial coverage stays inconclusive. The built-in Orama index supports `retrievalOptions: {embed, dimensions, cache, embeddingModel}`. Set `cache` to a persistent Unstorage instance and `embeddingModel` to the encoder's pinned ID and revision to reuse summary embeddings across processes. Each new query still gets its own embedding.


### Share generation across processes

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

By default, this configuration stores each revision as a single JSON value in etcd. Pass a shared blob store for larger revisions. Keep serialized artifacts within the cluster request size limit. Use `DRYRAG_ETCD_URL=http://127.0.0.1:2379 node --test test/etcd.test.js` to run the tests against a disposable etcd v3 server. Each test creates and removes a separate namespace. The process pause test requires POSIX signals.

### Publish to Git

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

## Connect an MCP host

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

## Try a search

Use Node.js 26. Run `npm ci` in this checkout, then run the following in an ESM file in the project or in the Node REPL.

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

The example uses lexical search. For hybrid search, pass `{ embed, dimensions }` as the second argument to `createRetrieval`. The host's `embed(texts)` returns one number array per input, in order, for both indexing and querying. The benchmark uses a real local encoder and reranker. [Reference model setup](evals/retrieval/models.mjs)

A search requires a scope and either a key or an intent. A key selects a single identity within that scope. Optional kind and catalog constraints apply to both paths. The snapshot contains one record per scope and ID. Set `state: 'pending'` to advertise work in progress. Replace the snapshot when the source changes.

### Find a capability inside a reference file

When publishing a skill or component, the author can name a public symbol or command and give its location in the artifact. This draft identifies a helper in a provider reference.

```js
const file = 'references/hooks.md'
const line = 'Use verifyDeliveryMac to authenticate the event.'
const files = { [file]: line }
const passages = [{ label: 'verifyDeliveryMac', file, span: [0, line.length] }]
```

To index a complete text file, include `searchableFiles` in the generator result or CAS draft and enable `retrievalOptions: { indexPassageText: true }` on the reader. DRYRAG records bounded passages for each named file at publication. Revisions recompute those offsets. Manual pointers can select narrower spans in other files.

```js
const artifact = {
  kind: 'ui', description: 'Render a receipt',
  files: { 'ui.json': specText, 'component.tsx': componentSource },
  searchableFiles: ['ui.json', 'component.tsx']
}
```

The booking benchmark indexes its stored `ui.json`, including field bindings. A producer can also attach source to make function names, comments and API declarations searchable as text. The benchmark's React renderer runs in the host and stays outside the artifact. Existing revisions retain the passage coverage they had at publication.

Include `files` and `passages` in the generator result or CAS draft. The validator checks each label against its file and UTF-16 offsets. Orama indexes the labels alongside the artifact description. Set `retrievalOptions: { indexPassageText: true }` to also search the text inside each published span. The built-in library reads the pinned files and caches the spans by revision. Text outside declared spans stays out of the index. A symbol lookup returns the parent revision and up to two passage references. The shortlist still fits the configured token budget. Request the text with `library.read(candidate, passage)` or send the ID, revision, file and span to the MCP `inspect` tool. The optional intent judge can also inspect a named passage before it selects an artifact. A read that exceeds the remaining evidence budget returns uncertainty. After a revision replaces a command, a fresh search finds the replacement and a pinned read still opens the old instructions.

## Let a judge select

Use the caller's agent, or pass a decision client that you already use. For example:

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

| Search action | Meaning |
| --- | --- |
| `reuse` | The selected published revision fits the lookup. The caller still owns validation for its task. |
| `join` | The selected record represents pending work. |
| `needs-context` | Inspect the candidates, supply constraints, or ask a more specific question. |
| `missing` | The key or eligible scope is empty, or the judge rejected every eligible record. |

Provider and retrieval errors reject the call. A rejected partial shortlist stays inconclusive. The `omitted` field counts eligible records the judge or caller did not see. Search never invokes a generator.

### Apple Foundation Models (experimental)

Run `fm models` on a Mac with macOS 27 or later and confirm the system model is available. The [standalone evaluator](https://www.npmjs.com/package/fm-decisions) runs `fm respond --model system` locally. It needs no server. Install the evaluator in your application with `npm install fm-decisions@^0.1.0`.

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

Run the profile from the checkout with Node.js 26. Use `fm` in place of `fm-profile` to run the base evaluator.

```sh
DRYRAG_EXAMPLE_JUDGE=fm-profile npm run example:ui
DRYRAG_EXAMPLE_JUDGE=fm-profile npm run example:skill
DRYRAG_JUDGE=fm-profile DRYRAG_PROFILE=direct npm run eval:release
```

To test generation separately, set `DRYRAG_GENERATION_MODEL=fm` on either example. Set both variables to use Apple FM for decisions and generation. Generation reserves 2,048 tokens for the reply and framing. Always validate the complete artifact before publication. This mode covers the booking UI and repository testing skill. Package documentation from arbitrary checkouts can exceed the available context.

```sh
DRYRAG_GENERATION_MODEL=fm npm run example:ui
DRYRAG_GENERATION_MODEL=fm npm run example:skill
```

### Answer a clarification

The calling agent owns the conversation. A judge can return a question when the goal is unclear or several catalogs fit. Check `action` on a `search` result and `status` on a `resolve` result. When either is `needs-context`, the call has finished. An ambiguous `resolve` returns before it claims work or starts generation, including when the caller requested background publication.

Use information the user or host already supplied to answer the question. If the answer is still unknown, ask the user. Then call the same method again with the original request and the new information. Set `catalog` when the answer identifies a target, or update `intent` when it identifies the operation. The retry is a new request, so include the original scope and constraints. If the result has no `question`, use its reason or the available candidate evidence to decide what further information is needed.

For example, a host searches for a departure display.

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

## Verify the package

Run `npm test` for the library and Git fixtures. Run `npm run test:packed` to install the tarball in a temporary consumer and exercise both benchmark workflows with the official MCP client. For the live distributed tests, set `DRYRAG_ETCD_URL` to a disposable etcd v3 endpoint. Set `DRYRAG_ETCD_BIN` to the etcd executable to also run a leader-election and quorum-loss test against three temporary members on loopback.

## Run the retrieval gate

Run `npm run eval:release` to check all four frozen suites with one deployment profile. Supply `DRYRAG_FIXTURE` to include independently labeled queries from your deployment. [Release checks and fixture format](docs/release.md)

Run `npm test` for the package and provider contracts. Run `npm run eval:probe` for the 14 exploratory prompts. Run `npm run eval:retrieval` for frozen, independently labeled cases. The first model run downloads pinned quantized models. Set `ENCODER_PATH` and `RANKER_PATH` to use local copies.

With no judge configured, the gate reports retrieval coverage and exits with a nonzero status because selection remains unverified. Choose one profile explicitly to measure both direct choice and reranked choice:

```sh
DRYRAG_JUDGE=openai npm run eval:retrieval
DRYRAG_JUDGE=jev npm run eval:retrieval
DRYRAG_JUDGE=local DRYRAG_LOCAL_URL=http://127.0.0.1:8080/v1 DRYRAG_LOCAL_MODEL=your-model npm run eval:retrieval
```

The example and evaluation npm scripts use Node.js 26 to load an optional `.env` from the project root. Shell variables take precedence. To run the OpenAI Decisions release evaluation, copy `.env.example` to `.env`, set `OPENAI_API_KEY` in the local file, and run `npm run eval:release`. The template selects the direct profile and sets `DRYRAG_MODEL` for the judge. Live artifact generation uses the separate `DRYRAG_GENERATION_MODEL` setting.

Hosted options use your configured API credentials and make billable calls. Set `DRYRAG_MODEL` to pin the hosted model. The loopback option accepts an OpenAI-compatible chat server with JSON-schema support. Output includes failed cases, recall, correct actions, evidence size, usage, latency, and gate status. Optional `DRYRAG_USD_PER_M_INPUT` and `DRYRAG_USD_PER_M_OUTPUT` estimate hosted fees at supplied rates. The gate exits nonzero when neither selection profile meets the quality targets.

The held-out fixture has 30 records and 84 requests. Ground truth never enters the judge input. Keep these labels frozen for regression checks and use new unseen requests to validate changes informed by the results. [Held-out fixture](evals/retrieval/heldout-v1.json)

To reproduce the two-stage intent judge, set `DRYRAG_JUDGE=local-intent`, `DRYRAG_PROFILE=direct`, `DRYRAG_LOCAL_URL` and `DRYRAG_LOCAL_MODEL`, then run `npm run eval:retrieval`. Set `DRYRAG_SUITE=transfer` for the 14 additional cases or `DRYRAG_SUITE=clarification` for the 20 requests frozen before the clarification change. Use `DRYRAG_TRACE=1` to see each selected ID, action and question. The intent profile must return a question for each labeled ambiguity to pass the gate. A host can use `intentJudge(client, model)` from `dryrag/decisions/intent`. The first model call sees the task. A specific task reaches a second call with bounded candidate summaries. Use `verifyMisses: true` to inspect remaining candidates within the evidence budget. If the user omits the target and the shortlist contains a candidate of the same kind in another catalog, the judge checks its description before it asks which catalog to use. [Measured results and release criteria](docs/plans/2026-11-19-2255-feat-dryrag-plan.md#selection-experiments)

Set `DRYRAG_EXAMPLE_JUDGE=local-intent` with the same loopback URL and model to use the intent judge for the UI and skill benchmarks. Set the generation variables as well to exercise model-based selection and generation in the same run.
