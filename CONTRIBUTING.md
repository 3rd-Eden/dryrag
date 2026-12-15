# Contribute to DRYRAG

Use Node.js 26 or later. Run `npm ci` at the root of the checkout. Read [AGENTS.md](AGENTS.md) before you change the public API or add a function.

The example and evaluation scripts load an optional `.env` file. Shell variables take precedence. Check these settings before you run the scripts. A hosted model can receive source evidence and incur charges. Leave the model settings unset for the local examples.

## What the package owns

DRYRAG owns artifact identity, reuse decisions, evidence limits, freshness, conditional revision changes and publication policy. Use existing storage drivers, Orama, model SDKs, Git clients and MCP transports. The host supplies configuration, logging and authentication. An existing MCP CLI can call the package. [Ownership policy](docs/plans/2026-11-19-2255-feat-dryrag-plan.md#ownership)

## Run the end-to-end examples

| Command | What to inspect |
| --- | --- |
| `npm run example:ui` | An agent generates a json-render flight view. Another agent finds it and renders a different booking without generation. A later agent adds the missing party size to a restaurant reservation view. Open the resulting HTML files to compare the revisions. |
| `npm run example:skill` | Agents generate and use a repository testing skill, reuse it after an unrelated edit, and refresh it after the repository's test command changes. Inspect the resulting `SKILL.md` and its testing reference. |
| `npm run example:skill -- ../supply ../replaces` | Create or refresh one capability skill per checkout in a persistent library. |
| `npm run test:e2e` | Run the UI and both skill scenarios with their repeatable local generators and assert the outcomes. |

The examples open a new agent and store handle on each visit. They use the same public `createDryrag({ storage, withClaim, judge, generate, assess, validate })` API. `resolve(request)` searches before generation and reports `created`, `reused`, or `revised` with a complete artifact. `read({ scope, id, revision })` retrieves the pinned files. The examples use the Unstorage disk driver and a per-artifact filesystem lock for callers sharing one local directory. Each benchmark starts with a new directory and prints its outputs.

### Search package checkouts

Replace the paths with your local Git checkouts. These commands read committed files and keep the artifacts in `.cache/team-skills`.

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

### Use a model for generation

Generation and selection are separate inputs. By default the examples use deterministic host callbacks and domain-specific selection rules. The live mode exercises model-based **generation** with the same validation and reuse assertions. Select an OpenAI-compatible endpoint and run either example.

```sh
DRYRAG_GENERATION_MODEL=your-model DRYRAG_GENERATION_BASE_URL=http://127.0.0.1:8080/v1 npm run example:ui
DRYRAG_GENERATION_MODEL=your-model DRYRAG_GENERATION_BASE_URL=http://127.0.0.1:8080/v1 npm run example:skill
```

For the OpenAI endpoint, use `OPENAI_API_KEY`. For another hosted endpoint, use `DRYRAG_GENERATION_API_KEY`. The model reads the [skill authoring instructions](examples/skills/create-repository-skill/SKILL.md) on each repository skill generation. To evaluate model-based selection as well, set `DRYRAG_EXAMPLE_JUDGE=openai` or `DRYRAG_EXAMPLE_JUDGE=jev` with the corresponding provider credentials. Hosted calls can incur charges. Invalid model output fails validation before publication. See the [implementation plan](docs/plans/2026-11-19-2255-feat-dryrag-plan.md) for distributed coordination and GitHub publication.

### Run the Apple Foundation Models examples

See the [model requirements](README.md#let-a-judge-select) before you start.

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

## Verify the package

Run `npm test` for the library and Git fixtures. Run `npm run test:packed` to install the tarball in a temporary consumer and exercise both benchmark workflows with the official MCP client. For the live distributed tests, set `DRYRAG_ETCD_URL` to a disposable etcd v3 endpoint. Set `DRYRAG_ETCD_BIN` to the etcd executable to also run a leader-election and quorum-loss test against three temporary members on loopback.

Use `DRYRAG_ETCD_URL=http://127.0.0.1:2379 node --test test/etcd.test.js` to run the tests against a disposable etcd v3 server. Each test creates and removes a separate namespace. The process pause test requires POSIX signals.

## Run the retrieval gate

Run `npm run eval:release` to check all four frozen suites with one deployment profile. Supply `DRYRAG_FIXTURE` to include independently labeled queries from your deployment. [Release checks and fixture format](docs/release.md)

Run `npm test` for the package and provider contracts. Run `npm run eval:probe` for the 14 exploratory prompts. Run `npm run eval:retrieval` for frozen, independently labeled cases. The first model run downloads pinned quantized models. Set `ENCODER_PATH` and `RANKER_PATH` to use local copies.

With no judge configured, the gate reports retrieval coverage and exits with a nonzero status because selection remains unverified. Choose one profile explicitly to measure both direct choice and reranked choice.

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
