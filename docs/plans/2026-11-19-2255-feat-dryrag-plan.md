---
title: DRYRAG artifact reuse and generation
date: 2026-11-19
type: feat
artifact_contract: ce-unified-plan/v1
product_contract_source: conversation
---

# DRYRAG artifact reuse and generation

Build a Node.js 26 ESM package that lets independent agents find, reuse, and improve each other's work. An agent with an empty conversation should be able to serve a previously generated flight view with new data, or refresh an existing repository skill after its source changes. The caller chooses where the package runs, which model to use, and where to keep the artifacts.

## Ownership

DRYRAG owns retrieval quality for the reference configuration, artifact identity, eligibility for reuse, freshness policy, and the rules for generation, revision, and publication. For every new function, identify the DRYRAG rule it implements and explain why an existing API cannot express that rule directly. Apply this test in code review. Use existing packages directly for general capabilities. Accept configured services from the host.

Use existing storage drivers, Git and GitHub clients, search engines, model SDKs, and MCP tooling. Leave process execution, logging, configuration, token counting, locking, and consensus to the runtime, host, or dependencies. Ship the package, integration examples, and behavioral tests. Users can call the MCP tools from an existing CLI. [Unstorage drivers](https://unstorage.unjs.io/drivers/fs) · [MCPorter](https://github.com/openclaw/mcporter)

Keep plugin support in the public package. Avvio loads a host's plugins and owns their startup and shutdown order. DRYRAG binds the selected providers to the artifact library. Unstorage continues to supply storage drivers. [Plugin guide](../plugins.md)

---

## Search and model context

**Index what an artifact is for.** On publication, index its name, scoped ID, kind, compatibility metadata, and short “use when” description. Keep optional example requests and named entry points. Use the skill's existing frontmatter where available. Keep full files and immutable revisions in storage. Rebuild the derived index from published revisions. Advertise active work separately so a matching request can join it. [Agent Skills specification](https://agentskills.io/specification)

**Retrieve, rank, then inspect on demand.** Given “How do I cancel through the booking API?”, first apply the known scope and compatibility constraints. An exact key can go straight to a freshness check. For prose, use Orama hybrid retrieval and a configured embedding model. Lexical matching finds exact symbols. Embeddings can surface “Reservation service interface” from its description of withdrawing a booking. Support an explicit lexical-only configuration for consumers without an embedding model. [Orama hybrid search](https://docs.orama.com/docs/orama-js/search/hybrid-search)

### Retrieval quality is the first release gate

An existing package can perform retrieval or inference. DRYRAG owns the outcome that agents can find the right artifact. Prove this before building the publication integrations.

A local probe used 16 synthetic artifact descriptions, 12 answerable requests, one vague request, and one absent capability. On Node.js 26.13.1 lexical search placed the expected artifact in the top three for 5 of 12 answerable requests. Hybrid search did so for 7 of 12. Reranking the hybrid pool raised this to 12 of 12. First-place counts were 4, 4, and 7 respectively. All 12 expected artifacts were present in the hybrid pool of 12. For both the cancellation API and flight display requests, the top unconstrained reranked result had the wrong purpose. With an explicit host-supplied kind both targets ranked first. Both negative controls still returned candidates. These are exploratory counts for a small corpus. The probe exercised neither a final selector nor a decision provider. [Runnable fixture and probe](../../evals/retrieval/probe.mjs)

To reproduce the exploratory probe, install the repository dependencies under Node.js 26 and run `npm run eval:probe`. The probe pins the embedding and reranking model revisions, uses quantized CPU inference, and prints the three leading candidates per method. The first run downloads the models. [Embedding model](https://huggingface.co/Xenova/all-MiniLM-L6-v2) · [Reranking model](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2)

**Compare two selection paths on the same retrieved pool.** If its summaries fit the evidence budget, give the task, constraints and candidates directly to a decision provider. Ask which candidate supports the requested operation, with explicit choices for insufficient evidence and no suitable candidate. A configured provider such as Jev or OpenAI Decisions can answer this bounded question and score relevance. DRYRAG runs freshness, revision and publication checks. When the pool exceeds the budget, use a local reranker to select a smaller set to inspect. Compare direct choice against reranking plus the same choice, and the existing host-agent path. Use the simplest path that passes the gate. [TypeSafe Jev API](https://api.typesafe.ai/redoc) · [OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions)

**Gate for the reference configuration.** Freeze and independently label held-out requests from both target workflows before tuning. Include at least 50 answerable requests across the two workflows and 20 ambiguity, near-miss, or true-miss controls. Include capabilities mentioned only inside a file, wrong-scope lookalikes, and requests with no kind hint. Record acceptable IDs and expected actions. Initial release targets are 95% answerable candidate recall at 12, 90% correct final artifact and action on answerable requests (abstentions count as misses), and correct behavior on every named regression and control. Enforce the context budget and record p95 latency, remote calls and cost per correct resolution. Forbid generation on uncertainty or a lookup failure. These targets are proposed release criteria, separate from the exploratory counts above.

Record where each failure occurred. If the expected ID never entered the pool, repair discovery first. Index selected headings, public symbols, or passages with their parent revision using the existing engine, then deduplicate hits by artifact. Evaluate the same change on unseen queries. If the ID entered the pool and was dropped or misselected, test constrained selection or inspection. Revalidate released retrieval profiles on model or index changes. An inconclusive held-out evaluation leaves the release gate open.

### First held-out result

The [frozen fixture](../../evals/retrieval/heldout-v1.json) has 30 artifacts, 58 answerable requests, and 26 controls. Independent labels were frozen before scoring. The fixture SHA-256 is `8dec979892807452f6978d17819deaac4da57030cb153528b896c8bbbd9d1273`. Hybrid retrieval placed the expected ID in the first 12 for all 58 answerable requests.

The [gate runner](../../evals/retrieval/run.mjs) compared direct choice against reranked choice on identical pools, using Node.js 26.13.1 and a loopback llama.cpp b12553 server running Qwen2.5-1.5B-Instruct-Q4_K_M, revision `91cad51170dc346986eccefdc2dd33a9da36ead9`. Each request was evaluated separately at temperature zero. Direct choice got 42 of 58 answerable cases correct and 1 of 26 controls. Reranked choice got 51 of 58 and 1 of 26. Both profiles recommended reuse on 24 controls and requested more context on one true miss. Peak candidate evidence was 612 tokens for direct choice and 161 for reranked choice by the package's default tokenizer. Full input token totals reported by the judge were 52,156 and 20,031. Local p95 latency in the final run was 523 ms and 272 ms, respectively. Each profile made 84 local model calls at zero provider fees.

The gate remains open. The first iteration provides a read-only selection API and offline-tested Jev and OpenAI clients. The evidence points to false reuse as the most important next experiment. Compare the decision providers on the same fixture and inspect rejection behavior, then validate any resulting tuning on new requests. Live hosted-provider accuracy remains unverified.

### Required end-to-end benchmarks

Run `npm run test:e2e` on every change to retrieval, artifact lifecycle, or example generation. These two workflows also run interactively as npm examples and support an opt-in model-backed generator. Scope the results separately from held-out selection accuracy.

- **UI generation.** `npm run example:ui` starts five fresh agents on a shared disk store. Generate a json-render flight view, reuse the same revision with different flight and passenger data, generate a reservation view, add its missing party size under the same ID, and render the repair with a different reservation. Assert three generator calls across five visits, check actual rendered field values, and preserve the pinned original spec.
- **Repository skill generation.** `npm run example:skill` generates a multi-file skill from a small checkout of the real provider tests. A second agent discovers the skill by prose and runs the documented command. A README edit preserves the revision. Renaming the test script triggers a refresh of the same skill from its previous revision. A fresh agent runs the new command, and the original revision stays readable. Assert two generator calls across five visits.

Both benchmarks passed with local deterministic callbacks and with a local Qwen2.5-1.5B-Instruct model generating the artifacts. The verified runs used narrow domain judges and local filesystem coordination. The broader selection quality gate above still applies. [Runnable examples and output instructions](../../README.md#run-the-end-to-end-examples)

### Context defaults

1. Retrieve up to 12 candidate summaries. Use the measured selection profile above. For a host agent, expose up to three summaries after ranking. For direct bounded choice, pass as many eligible summaries as fit, up to 12, reserving evidence space for inspection. Record any omitted candidates. A rejection of a truncated shortlist alone cannot establish a miss. [AI SDK reranking](https://ai-sdk.dev/docs/ai-sdk-core/reranking)
2. Use the calling agent as the judge when it already has the task and the shortlist. For unattended Node calls, accept an optional judge implemented with the host's agent SDK. Give it the task, hard constraints, and short records containing an ID, revision or work ID, purpose, and contract. Start a separate search context for this integration so the application's conversation history stays out of the judge prompt.
3. Allow at most one query rewrite and two excerpt reads per resolution. A rewrite retains the original task and filters. Read an excerpt by candidate, revision, file, and heading or span. For example, the judge can inspect the cancellation operation and distinguish the service skill from the cancellation dialog. Existing SDKs can run this read-only loop and constrain its structured result. [AI SDK loop control](https://ai-sdk.dev/docs/agents/loop-control) · [AI SDK structured output](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data)
4. Start with a 2,000-token cumulative evidence allowance across all retrieval and inspection tool results released to the reasoning model in one resolution. Count the actual serialized results with a host or model-compatible tokenizer before releasing them. Trim at excerpt boundaries. Keep the judge prompt within the model input limit after reserving room for instructions, tool schemas, and the reply. Send only the current shortlist and useful excerpts at each step. Return content by reference to MCP callers and fetch the selected artifact on demand. Final delivery of the selected artifact has its own payload size.
5. The internal result identifies a candidate to reuse, revise, or join, a supported miss, or a need for more context. Require a candidate reference and supporting evidence for a selection. The resolver verifies the reference, scope, contract, and current state. On an inconclusive budget stop, ambiguous intent, or provider failure, return uncertainty or an error. A successful, current lookup with no eligible candidates is a miss, as is a complete inspection that rules out every plausible candidate on a concrete requirement. A shortlist with unresolved candidates is inconclusive. Spend generation only on a supported miss or an identified repair. With the judge disabled, deterministic identity and compatibility checks can still resolve known items. Ambiguous matches stay visible to the caller.

Keep the public surface at the artifact level. The optional judge returns its structured selection inside the existing search workflow. An MCP host can pass its selected reference and reason to resolve as a hint. The resolver rechecks eligibility and ownership before using it. The host can use an AI SDK tool loop or expose the same scoped tools to its existing LangChain agent. A second reasoning agent and a public decisions endpoint add no capability to the MCP path. The cumulative allowance applies inside one managed resolution. For independent MCP searches and excerpt reads, cap each response. The host enforces the aggregate token and call budget across its own conversation. [LangChain retrieval patterns](https://docs.langchain.com/oss/javascript/deepagents/retrieval)

---

## Package API and artifact lifecycle

Illustrative ESM call shape. The options are supplied by the host.

```js
const skills = createDryrag({
  storage, retrieval, coordinator, judge, freshness, generate, validate
})

const result = await skills.resolve({
  scope: 'acme/booking',
  kind: 'skill',
  intent: 'How do I call the booking API to cancel a reservation?',
  persist: 'background'
})
```

- **`search(request)`** is read-only. Return bounded summaries with references to published revisions or matching work in progress. **`read(ref, { file, span })`** returns a bounded excerpt for inspection. **`read(ref)`** delivers the selected revision. Keep the full directory for a skill, including references and assets. For json-render, save the reusable spec and catalog contract. Bind live flight or reservation data when rendering. [json-render data binding](https://json-render.dev/docs/data-binding)
- **`check(ref)`** returns fresh, stale, missing, or unknown. The host supplies current source evidence. Compare fingerprints for relevant files or the applicable catalog contract. An unrelated repository change should leave a skill usable. Return the observed revision token when one exists.
- **`resolve(request)`** accepts a stable key when the caller knows one. Reuse a suitable fresh artifact. On a supported miss, a stale hit, or a current artifact with a verified in-scope defect, acquire the generation claim, then invoke the host generator with the request, reason, and previous artifact when present. Validate before delivery. Keep the ID for a compatible improvement. Return the artifact and whether it was reused, created, or revised. Surface pending work, ambiguity, and failures distinctly.
- **`cas({ id, expected, artifact })`** performs a validated conditional write. An absent expected revision expressed as `null` means create only if missing. A revision token permits replacement only while that revision is current. Return the winning revision on conflict. Keep pinned reads available. [Memcached CAS](https://docs.memcached.org/protocols/basic/#cas)
- Await persistence by default. With background persistence, return the validated artifact and a promise that reports published, proposed, conflict, or failure. Short-lived hosts must keep the task alive or durably hand it off. For MCP, return a serializable work reference that clients can check. Apply configured server instructions to this same workflow.

---

## Distributed generation and duplicate resolution

1. Use a shared authority for an atomic, renewable claim before generation. Scope the work key by namespace, artifact kind, stable identity, and incompatible contracts. Coalesce refreshes for the same target source state. Recheck the authority after winning. Followers wait or receive a work reference. Semantic matches between independently named requests remain best effort.
2. Keep the claim through validation and background saving until another process can recover the artifact or its proposal by ID. Have the authority check ownership and the expected revision atomically when accepting a result. With separate artifact storage, stage immutable bytes and conditionally commit their pointer in the authority. Publish an accepted result idempotently. Recover after an interrupted publication from the staged bytes.
3. Use the consumer's transactional database or an existing coordinator such as etcd. Independent Git checkouts need a shared authority for cross-machine claims. On loss of the authority, report unavailability. Lease expiry allows a replacement worker and can repeat model computation after a crash. A worker that lost ownership cannot commit the result. Reserve Liferaft for a consumer that explicitly wants to operate a peer cluster. [etcd lock ownership](https://etcd.io/docs/v3.6/dev-guide/api_concurrency_reference_v3/) · [Liferaft](https://github.com/unshiftio/liferaft#log-replication)
4. For duplicates found later, select a canonical ID within a compatible scope and contract. A judge may propose an alias or identify unique behavior that a merged revision must preserve. Validate the result, condition the change on both observed revisions, and follow publication policy. Preserve pinned historical reads and direct future searches to the canonical ID.

Use Unstorage's disk driver locally. The GitHub configuration uses the same on-disk layout in a checkout, with simple-git and Octokit for publication. Configure direct pushes or PRs per repository. Track proposed work separately until merge, and reconcile the published target branch before serving latest. Unstorage's GitHub driver supports read-only consumption. Other document stores can use existing drivers. Only advertise shared conditional writes when a backend or coordinator can enforce them. [Disk driver](https://unstorage.unjs.io/drivers/fs) · [GitHub driver](https://unstorage.unjs.io/drivers/github) · [simple-git](https://github.com/steveukx/git-js) · [Octokit](https://github.com/octokit/rest.js)

---

## Implementation order and release criteria

1. **Prove retrieval and selection.** Run the release gate above. Use a labeled fixture containing paraphrases, exact symbols, a similarly named UI, an active claim, an incompatible catalog, and a genuine miss. Compare lexical, hybrid, and hybrid plus reranker or judge on the same fixture. Measure top-three recall, correct reuse/revise/create/abstain outcomes, needless generation, judge calls, tokens, and latency. Require correct outcomes on the named examples. Verify that oversized files, a vague “API” query, provider failure, and exhausted budgets cannot trigger speculative generation. Assert the cumulative evidence cap across a rewrite and two inspections in one resolution. Assert the per-response cap for standalone MCP tools. Use fixed responses for contract tests and the real configured model for retrieval evaluation. Record model versions with results.
2. **Package and reuse rules.** Convert the starter manifest to Node.js 26 ESM. Test the public API with memory and disk storage. Round-trip a multi-file skill and UI spec. A fresh flight view serves different passenger data with zero generator calls. A missing view generates once. A current reservation view that omits the party size receives a validated repair under its existing ID. A relevant source change revises the same skill. Invalid output leaves the prior revision readable.
3. **Coordination and publication.** Pause one worker after delivery and before persistence. Start another process on the same key. Assert one healthy generator call and convergence on the same durable revision or PR. Test owner loss, stale writes, delayed indexing, interrupted pushes, PR retry, and concurrent reconciliation. In each failure case verify which revision a third reader sees.
4. **Integration.** Run both examples through the packed ESM package and a standard MCP client. Verify configurable instructions and bounded responses. Document how a consumer supplies its existing storage, model, and coordinator and how to use an existing CLI. Keep optional model and Git dependencies outside the core import path.

## Implementation and verification on 20 November 2026

The ESM library now exposes search, pinned reads, freshness checks, CAS, resolve, work status, publication recovery and duplicate reconciliation. Hosts can supply a model, index, validator and existing storage clients. Disk uses the Unstorage driver and proper-lockfile. Networked workers can use etcd3 leases and transactions. Git policy uses simple-git and a host-supplied Octokit client. The official MCP SDK exposes the same business operations under a scope and instructions chosen by the host. [Package setup and API](../../README.md#use-the-artifact-library)

- **Concurrent generation.** Two independent processes joined one healthy generation on disk and on etcd. A paused etcd worker lost its lease after staging. A successor published its bytes and the stale worker could not advance the head. Killing a worker before staging allowed a new generation. A separate three-member cluster kept one generation through a leader election. After loss of quorum, the next miss failed before generation. All cluster members ran on one machine.
- **Publication and duplicates.** Git tests use an isolated bare remote. They cover racing writes, interrupted publication, PR retry, a merged PR, pinned reads and conflicting alias proposals. The GitHub API uses a test client. Reconciliation checks the two source revisions. On etcd or Git, a validated combined revision and the duplicate redirect can be committed together. The local filesystem can alias existing revisions.
- **Integration.** The UI and repository skill examples pass through the packed package and the official MCP client. A separate process covers the stdio transport. Live local runs used Qwen3.5-9B to select artifacts and Qwen2.5-1.5B to write them. Five UI visits made three generation calls. Five skill visits made two.
- **Release status.** General selection still needs to meet all thresholds on one model configuration. A scope or exact key, source freshness and validation remain useful for production-specific host policies. Broad unattended selection remains an experiment.

### Selection experiments

The frozen 84-request fixture remained unchanged. Hybrid retrieval found the expected artifact in its first 12 results for all 58 answerable requests. The new optional exhaustive check can show a judge remaining eligible summaries when it rejects its first shortlist. The same 2,000-token evidence limit applies. A partial rejection can still return uncertainty.

| Local selector and path | Correct artifact and action (58) | Correct controls (26) | Incorrect generation decisions |
| --- | ---: | ---: | ---: |
| Qwen3.5-4B, direct choice | 49 | 17 | 9 |
| Qwen3.5-4B, reranked choice | 53 | 23 | 5 |
| Qwen3.5-4B, structured evidence and choice | 55 | 4 | 0 |
| Qwen3.5-9B, check intent then choose directly | 56 | 22 | 0 |
| Qwen3.5-9B, also ask for confirmation of the selected contract | 29 | 26 | 0 |

The two-stage 9B judge made 184 local calls for 84 requests. It used 63,471 input tokens and 1,993 output tokens. The largest cumulative candidate payload was 1,264 tokens. The p95 resolution time was 19.9 seconds with concurrent local queries. It guessed an operation for three vague requests and picked a kiosk for a view that also fit the web catalog. On 14 separately frozen requests against the same catalog it scored 7/7 answerable and 5/7 controls. These new cases have machine-authored labels. Requiring another confirmation corrected the original controls but caused many unnecessary abstentions. Neither configuration qualifies for a general release.

The 9B experiment used Q4_K_M at model revision `3885219b6810b007914f3a7950a8d1b469d598a5` with thinking disabled. The 4B model revision was `8d43d974efc48399cb58957ad49c8b26bf5a109c`. The measured runs used local inference. Hosted Jev and OpenAI accuracy still needs a credentialed evaluation. [Transfer fixture](../../evals/retrieval/transfer-v1.json) · [Evaluation runner](../../evals/retrieval/run.mjs)

An additional trial gave the 9B model a 160-token reasoning budget. It selected 7/7 answerable transfer cases, handled 2/7 transfer controls, and proposed one unnecessary creation. That trial stopped after the transfer gate failed. Keep the two-stage judge opt-in. The next acceptance run needs independent questions from a target deployment, especially requests where the user must choose an operation or a catalog.

### Pinned passage discovery

Authors can now publish file and span references for capability labels inside an artifact. The library verifies each reference before publication. Orama searches those labels and ranks matching references. The judge sees up to two passage references per candidate and can read a pinned excerpt within the same evidence budget. In the regression fixture, a lookup for `verifyDeliveryMac` returned zero candidates before passage indexing. It now returns the correct skill and the exact line in its provider reference. Replacing that symbol removes the old search hit and preserves the pinned source. The repository skill benchmark also looks up the renamed `test:contracts` command and reads its reference without retrieving the entire skill. [Passage regression tests](../../test/passages.test.js)


A local Qwen3.5-9B judge inspected the same delivery reference for two questions. It selected the artifact for email after delivery and returned uncertainty for SMS before arrival. Run `node --test test/passages.test.js` with the local model variables to repeat the check. The full 84-request evaluation still found 58/58 answerable targets in the first 12 and 55/58 in the first three. Final selection scored 56/58 answerable and 22/26 controls, with zero unsupported generation decisions. The release gate remains open.

### Clarification before reuse

The direct intent judge now asks what the caller wants to accomplish when the request gives only a topic. When the shortlist includes two catalogs for the same artifact kind, it checks each competing description against the requested outcome. It asks which target to use when both candidates fit. A known catalog skips this comparison. Each extra description counts against the same evidence budget as the shortlist and pinned passages.

On the original fixture, the judge asked about the intended operation for “Handle my reservation” and “I need an operation on this restaurant booking.” It asked the caller to choose between the kiosk and web terminal for “Can you bring up the airport screen?” and “Show the departure gate and any delay for my outbound flight.” For the airport screen, the question resolves the target first. The caller may still need to say what the screen should show.

The comparison used the same 30 artifacts, hybrid index, Qwen3.5-9B model revision, temperature zero and direct selection profile as the prior run. Commit `ab4e048` froze the 20 new requests and their labels before the judge changed. They use the same catalog and have machine-authored labels. The trace records each action and artifact ID before and after the change. Case numbers start at one in each fixture. [Per-request comparison](../../evals/retrieval/clarification-results.tsv)

| Fixture | Correct artifact and action, before → after | Correct ambiguity and miss controls, before → after | Questions on ambiguous requests after |
| --- | ---: | ---: | ---: |
| Original, 84 requests | 56/58 → 56/58 | 22/26 → 26/26 | 9/9 |
| Previous transfer, 14 requests | 7/7 → 7/7 | 5/7 → 5/7 | 2/3 |
| Fresh, 20 requests | 9/9 → 9/9 | 10/11 → 10/11 | 6/7 |

The new judge asked which catalog should display an outbound flight and reused the kiosk panel when the caller specified the kiosk. It also made one new mistake on the fresh set. For “My colleague left me a table booking to deal with,” it selected the guest details view. The previous judge had abstained. All four genuine misses in the fresh set returned `missing`.

The original fixture still has two wrong selections. The judge selects a restaurant booking amendment for a ticket reissue and a booking withdrawal for a settled payment refund. The transfer fixture still has two wrong selections. A general payment question selects the refund skill, and a request to rebook a hotel selects an airline ticket skill. Keep general unattended selection opt-in while these controls fail.

A live follow-up to each of the four original questions returned the requested artifact. Cancelling through the booking service selected `withdraw`. Asking for inbound flights and baggage carousels on the web terminal selected `arrivals`. Supplying `catalog: 'kiosk'` for the outbound flight selected `kiosk-outbound`. Changing the booking time while keeping the table selected `change`. An MCP contract test also checks that the first request takes no claim and that the clarified request returns the existing revision.

The original suite used 246 local model calls, up from 184. It used 73,158 input tokens and 5,407 output tokens. The transfer suite used 34 calls and the fresh suite used 68. Peak cumulative evidence was 1,264 tokens in each suite against the 2,000-token limit. The measured p95 search times were 16.7 seconds for the original suite, 22.2 seconds for transfer and 26.0 seconds for the fresh suite. The runs shared one local model server. All three suites recorded zero incorrect generation decisions and zero provider fees.

## Ownership and release checks on 21 November 2026

The first integration design added a DRYRAG plugin descriptor, registry and lifecycle. The [ownership contract](#ownership) assigns these responsibilities to the host and its dependencies. The package now accepts a configured Unstorage instance. Hosts use Unstorage mounts for storage and ESM imports for optional integrations. The retained coordination contract covers an artifact-specific condition: publication must check the generating worker's claim and the expected revision in the same write. The root [AGENTS.md](../../AGENTS.md) records this boundary for contributors. The [integration guide](../plugins.md) includes filesystem and SQLite setups.

Both end-to-end examples passed with local model selection and generation. Across five requests, the json-render example generated three times, and the skill example generated twice. An installed consumer also exercised a driver from a separate package. In an additional SQLite check, a second Node process searched for and read a skill published by the first.

The direct Qwen3.5-9B profile passed the four frozen suites when the release scorer replayed recorded responses to identical model requests. The scorer found all 83 expected artifacts, answered all 47 controls correctly, asked questions on all 20 ambiguous requests and verified both required source reads. It retained all 72 correct selections in the earlier clarification baseline. Peak cumulative evidence was 1,564 tokens. The scorer received the labels separately from the judge. These fixtures include synthetic queries used during development. Hosted model accuracy and accuracy on independently labeled deployment traffic still need separate measurements. [Release gate](../release.md)

## Plugin and search verification on 22 November 2026

The package again accepts `createDryrag({ plugins })`. Avvio loads bundled and third-party plugins, orders startup, and runs shutdown hooks. DRYRAG binds one artifact library after its providers load and rejects conflicting storage and claim providers. Both generation benchmarks use the bundled disk plugin. A separate consumer package supplies an Unstorage driver through a native Avvio plugin. A packed consumer also opens the bundled MCP interface and reads the revision it published. [Plugin guide](../plugins.md)

The direct local judge passed the release evaluation with live inference on 136 queries. The six new cases include a source lookup that failed when the caller described the operation without naming its command. The judge now inspects the pinned passages and asks for clarification when competing artifacts still support the request. The UI benchmark used three model generations across five visits. The repository skill benchmark used two across five visits. [Results and remaining verification](../release.md#local-result-on-22-november-2026)

### Package discovery by capability

The testing-skill benchmark proves that an agent can run and refresh a documented command. A second skill workflow now accepts Git package directories and uses the package name as its DRYRAG claim key. It reads the committed manifest, public entry points, source, documentation and examples. The author creates one skill with linked references per package. DRYRAG owns lookup, generation claims, revision history, publication and refresh. Git supplies the source evidence, SemVer identifies the release line, and Orama indexes published passage text.

In a local Qwen3.5-9B run, generation made two calls for the real `supply` and `replaces` checkouts. An independent agent searched for a package that can register and run middleware plugins. It selected `supply` and reused the stored revision without generation. The shorter query “plugin system” ranked `supply` first and the judge requested context. The offline regression uses a term found only in a stored reference. It also checks a changed API at the same version, major and minor releases, patch-only reuse, and removal of obsolete terms from current search. [Run the example](../../README.md#find-packages-by-capability)

### Workspace packages and searchable UI files

An artifact author can declare whole text files with `searchableFiles`. Publication records bounded passages for the selected files. Both the package skill and the json-render benchmark use this rule. The UI test finds a binding in the stored JSON and retrieves a function and a comment from an attached TypeScript file. Each result points to the file in the selected revision.

The package example now reads committed workspace declarations. The real mcp-layer checkout at `e7141b9` produced 16 skills. Sumo at `7ba2941` produced 23, including modules that share the root package version. A model wrote skills with references for `@mcp-layer/openapi` and `sumo/messenger`. In the combined offline-authored catalog, the local Qwen3.5-9B judge selected the former for “Generate an OpenAPI document from an MCP catalog” and the latter for “Which package exposes createHttpMessengerServer?” The second query initially lost its target among common words. Content search now checks the literal identifier with Orama and reserves evidence space for a unique match. [Package example](../../README.md#find-packages-by-capability)
