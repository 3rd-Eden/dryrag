# Public release checklist

## Version 0.1.0

The public npm registry already contains `dryrag@0.0.0`. Use version 0.1.0 for the first release of this implementation. The package declares Node.js 26 or later and uses ESM.

- [x] **Package and installation.** Include the declared MIT license. Install the tarball in a clean application and run a capability search with only the core dependencies.
- [x] **Pull request CI.** Run the source suite, json-render benchmark, repository skill benchmark and installed consumer tests on Node 26. The consumer installs its own storage driver and exercises the Git and MCP integrations.
- [x] **Storage and publication.** Cover claims across processes, etcd failover, Git branch changes during publication, and recovery after a merged proposal. Check that work history and search agree with the published revision.
- [x] **Examples and package API.** Cover skill creation, content search, freshness, revision and reuse. Check public package exports against the generated skill, and check the MCP initialization response against the package version.
- [x] **Local retrieval quality.** With Transformers.js 4.3.2 and the direct Qwen3.5-9B profile, all 136 frozen cases passed. The judge kept all 72 previously correct matches and inspected all three required passages. The run used 481 local model calls.
- [x] **OpenAI Decisions search quality.** The direct profile passed all 136 frozen cases and verified all three required source reads. [Run details](#openai-decisions)
- [ ] **Publish the approved artifact.** From the release commit, run `npm pack` and `npm publish --dry-run ./dryrag-0.1.0.tgz`. After maintainer approval, publish that same tarball, tag the commit, and install `dryrag@0.1.0` from the registry in a new application.

### Follow-up work

- [ ] **Blocked Node export subpaths.** Verify that a null export which overrides a wildcard also excludes the corresponding file from public entry-point evidence. Cover the blocked path and a public sibling in the same package.
- [ ] **Jev search quality.** The Jev selector uses candidate summaries. Add passage inspection and verify the four frozen suites on a fixed model and profile.
- [ ] **Deployment queries.** Add independently labeled searches from a deploying team's package and UI catalog. Include names absent from the query, ambiguous goals and true misses. Run the deployment suite against the same model and profile as the frozen suites.
- [ ] **Memory use across scopes.** Measure a long-lived library searching many scopes in `src/library.js`. Record retained heap after inactive scopes accumulate. If a deployment needs a bound, verify that evicting a scope preserves results and pinned reads when the index is rebuilt.

## Verify a retrieval release

From the source checkout on Node.js 26, run `npm test` and `npm run test:packed`. Pull request CI uses deterministic generators. The live release check runs all four labeled suites with one judge and ranking profile. Set `DRYRAG_LOCAL_MODEL` for a local judge or `DRYRAG_MODEL` for OpenAI or Jev. For a local chat completions server that supports structured output, run the following command.

```sh
DRYRAG_JUDGE=local-intent DRYRAG_PROFILE=direct \
DRYRAG_LOCAL_URL=http://127.0.0.1:8080/v1 DRYRAG_LOCAL_MODEL=your-model \
npm run eval:release
```

To run the same gate in a project that has installed the tarball or npm package, install `@huggingface/transformers` and the SDK for your judge (`openai` for local or OpenAI profiles, `@typesafe-ai/sdk` for Jev). Set the same environment variables and run `npm --prefix node_modules/dryrag run eval:release`. The first run downloads the pinned embedding model. The reranked profile also downloads its pinned cross-encoder. Set `ENCODER_PATH` and `RANKER_PATH` to use local model directories. Use an absolute `DRYRAG_FIXTURE` path with npm's prefix option.

The runner uses one provider, model configuration, and profile across all suites. It reports every suite's result and exits nonzero if any suite fails. To compare direct choice against reranking, run the command twice and set `DRYRAG_PROFILE=reranked` on the second run. Use `DRYRAG_TRACE=1` for per-request decisions.

The release command also checks every previously correct artifact ID and action in the [clarification baseline](../evals/retrieval/clarification-results.tsv). Losing any of those 72 matches fails the gate.

| Suite | What it checks |
| --- | --- |
| `heldout` | Retrieval, selection, ambiguity and misses on the 84 original requests |
| `transfer` | 14 additional requests on the original catalog |
| `clarification` | 20 requests frozen before the clarification change, including ambiguous requests that require a question |
| `workflows` | 12 original requests and six follow-up requests against a separate catalog of booking views, service skills and repository guides. Three selections require reading a command's pinned passage. One names the operation without naming the command. |

The workflow fixture contains synthetic records and labels. Its frozen SHA-256 is `fd4280e609506c1a3777bcbe5922230310be0589cc3be4a84313aa3215e3cc2a`. The workflow suite complements the two executable generation benchmarks. The release gate measures search outcomes. The benchmarks also execute generation, reuse and repair.

## Apple Foundation Models

**Experimental on 12 December 2026.** Both evaluators use the local system model. The optional `fm-profile` judge passed all four release suites. It failed a separate synthetic catalog check. Review the [profile failures](../evals/retrieval/fm-profile-failures.tsv) and the [base evaluator failures](../evals/retrieval/fm-failures.tsv) before you enable automatic reuse or generation.

### Short catalog profile

The uncached run used AFM 3 Core Advanced with greedy sampling on macOS 27.2.1 (26B131), Node.js 26.13.1 and direct retrieval. The default profile used `fm-decisions@0.1.0`. It checked the request first, used temporary labels in escaped XML and required a separate output schema for each decision. Each call had a 4,096-token allowance with 2,048 reserved for the reply and framing. DRYRAG enforced its separate 2,000-token evidence limit.

**The profile answered 135 of 136 release requests correctly (99.3%).** It retained all 72 protected matches, verified all three required passages and asked all 21 required clarification questions. It made no incorrect selections or false misses. In case 32 of the heldout suite, the model refused a request to refund a payment and keep the reservation. The profile stopped and asked for clarification. The trace marks this case with `refused: true`. Peak evidence was 1,264 tokens. The 586 model calls ran locally.

| Suite | Matches | Controls | Required questions asked | Model calls | Search p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| heldout | 57/58 | 26/26 | 9/9 | 371 | 3,216 ms |
| transfer | 7/7 | 7/7 | 3/3 | 64 | 3,478 ms |
| clarification | 9/9 | 11/11 | 7/7 | 79 | 2,618 ms |
| workflows | 13/13 | 5/5 | 2/2 | 72 | 3,958 ms |
| Separate synthetic catalogs | 16/18 | 17/18 | 9/9 | 148 | 3,753 ms |

We used the release cases during development. Treat this result as a regression check. The separate [36-case fixture](../evals/retrieval/fm-profile-catalogs-v1.json) covers a workshop, a kitchen and a museum. We froze it before the first profile trial on those catalogs. Its SHA-256 is `bcc5bed01ca46d6d1d1b051c73f312fbbb5e5430d65b943aada5fdae46c01582`.

The integrated profile repeated the earlier **33/36 (91.7%)** result on those synthetic requests. It missed a loan service and a PDF export. It also tried to join pending work for email when the request specified a text message. In a separate live check with the installed packages, `createProfile({ confirmChannel: true })` changed that join to a clarification. The expected action was `missing`, so the case still failed. The table reports the first integrated run with the extra check off.

Run the commands separately. The second exits with a failure when the synthetic catalog misses its gate. Use your own independently labeled fixture before deployment.

```sh
DRYRAG_JUDGE=fm-profile DRYRAG_PROFILE=direct DRYRAG_TRACE=1 npm run eval:release
DRYRAG_JUDGE=fm-profile DRYRAG_PROFILE=direct DRYRAG_TRACE=1 \
  DRYRAG_FIXTURE="$PWD/evals/retrieval/fm-profile-catalogs-v1.json" npm run eval:retrieval
```

### Base evaluator

Run from the checkout on a Mac with the system model available.

```sh
fm models
DRYRAG_JUDGE=fm DRYRAG_PROFILE=direct DRYRAG_TRACE=1 npm run eval:release
```

Both runs used AFM 3 Core Advanced through `fm respond --model system --greedy` on macOS 27.2.1 (26B131), Node.js 26.13.1 and the direct retrieval profile. The evaluator used a 4,096-token context allowance. DRYRAG kept its separate 2,000-token evidence limit. Only the on-device model handled decisions. The CLI does not report completion token counts.

The first run produced 107 correct outcomes in 136 cases. It made 11 wrong selections, returned three false misses and verified two of three required passages. The second version also checks sources when the model rejects a batch from its summaries. It checks other catalogs before accepting a target. We adjusted the intent prompt to recognize questions that name a specific task.

**The final run answered 100 of 136 cases correctly (73.5%).** All four suites failed the release criteria. The revised judge made five wrong selections and returned two false misses. It asked for more context on 18 answerable requests. We kept the stricter checks because they reduced incorrect reuse and generation decisions, although they also reduced the total number of correct answers.

| Suite | Matches | Controls | Clarifying questions | Completed model calls | Search p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| heldout | 43/58 | 18/26 | 9/9 | 308 | 5,305 ms |
| transfer | 6/7 | 4/7 | 3/3 | 52 | 8,978 ms |
| clarification | 8/9 | 7/11 | 5/7 | 78 | 6,035 ms |
| workflows | 10/13 | 4/5 | 2/2 | 48 | 4,320 ms |

The final run retained 57 of the 72 baseline matches. Peak evidence was 1,264 tokens. The model refused three requests. The runner counted those errors as failures. The judge passed one of three required passage checks. For one screenshot request it inspected the right passage but asked for clarification. For the other it asked for clarification before the read.

A separate delivery check exposed a remaining risk. When the evidence said that SMS timing was unspecified, the evaluator could still select that service for a request to send SMS after delivery. A verbatim quote confirms the source of the text. It cannot guarantee that the model interpreted it correctly.

Rerun the release checks after changing the decision profile, model variant or system version.

### Local generation checks

The json-render and repository testing skill workflows each passed in three configurations. We ran the FM judge alone, the FM generator alone and both together. The UI workflow made three generation calls and the skill workflow made two. Both reused an existing revision and validated a later revision before publication.

Both workflows also passed with `fm-profile` and the deterministic generators. With `fm-profile` and FM generation together, the UI used three generation calls and the repository skill used two. Both workflows created, reused and revised artifacts.

In the first UI trial, the model generated detail nodes but left the root’s children empty. Validation rejected all three outputs. We constrained the child count and names and supplied the exact child list. The next trial passed. The two skill cases passed on the first trial.

The table shows separate CLI token estimates for the input with its schema and for the complete reply in those successful trials. Each revision trial used a known valid previous artifact. The end-to-end runs then used the previous generated revision.

| Request | Input and schema | Reply |
| --- | ---: | ---: |
| Flight view | 1,162 | 230 |
| Restaurant view | 802 | 110 |
| Restaurant revision | 1,014 | 151 |
| Repository testing skill | 386 | 130 |
| Skill revision | 578 | 139 |

The package documentation prompt for the DRYRAG checkout already needed 7,096 tokens before a reply. The preflight check rejected it. Keep the existing generators for that workflow.

## Local result on 22 November 2026

On Node 26.13.1, the direct Qwen3.5-9B judge passed all 136 requests with live inference. The run used Q4_K_M model revision `3885219b6810b007914f3a7950a8d1b469d598a5`, llama.cpp b12553, temperature zero and thinking disabled.

| Suite | Correct matches | Correct controls | Questions on ambiguous requests |
| --- | ---: | ---: | ---: |
| Original | 58/58 | 26/26 | 9/9 |
| Transfer | 7/7 | 7/7 | 3/3 |
| Clarification | 9/9 | 11/11 | 7/7 |
| Workflows | 13/13 | 5/5 | 2/2 |

The judge kept all 72 previously correct matches, verified all three required source reads and made 494 local model calls. Peak evidence per search was 1,564 tokens. One of the six follow-up requests initially returned a miss for the command that compares rendered booking pages with saved images. After the fix, the judge read the pinned command and selected `visual-tests`. The six cases now run with the original workflow fixture. [Follow-up cases](../evals/retrieval/workflow-followup-v1.json)

These results cover the frozen synthetic queries. Hosted Jev accuracy and independently labeled deployment queries still need separate runs.

## OpenAI Decisions

### Release check on 12 December 2026

The final run used `gpt-6-luna`, direct retrieval, OpenAI SDK 7.61.0, Node.js 26.13.1 and Transformers.js 4.3.2. It passed **136/136** frozen searches. It retained all 72 protected matches, asked all 21 required clarification questions and inspected all three required passages. Peak evidence was 1,264 tokens. The four suites used 200 Decisions calls and 173,405 input tokens.

**Failure before the fix.** The first December run passed 135/136. In [heldout case 75](../evals/retrieval/heldout-v1.json), the user asked for machine translation of a restaurant menu. The judge selected `dessert`, which imports menus with existing translations. The expected action was `missing`. The updated instructions ask the judge to compare required inputs with produced outputs. The next run returned `missing`. We kept the original cases and labels unchanged.

| Suite | Passed | Model calls | Search latency, p95 |
| --- | ---: | ---: | ---: |
| Heldout | 84/84 | 124 | 892 ms |
| Transfer | 14/14 | 22 | 1,137 ms |
| Clarification | 20/20 | 33 | 1,087 ms |
| Workflows | 18/18 | 21 | 880 ms |
| Additional input and output checks | 8/8 | 8 | 422 ms |

The [eight additional cases](../evals/retrieval/operation-direction-v1.json) cover subtitles, audio, bank statements and OCR. They test whether the judge distinguishes creating a result from using one that already exists. These synthetic regression cases used another 3,096 input tokens. We did not measure billed cost. The UI and repository skill examples also passed with the live OpenAI judge and deterministic generation.

Run the four suites and the additional fixture together with a configured `OPENAI_API_KEY`. This command makes billable calls.

```sh
DRYRAG_JUDGE=openai DRYRAG_MODEL=gpt-6-luna DRYRAG_PROFILE=direct DRYRAG_TRACE=1 \
  DRYRAG_FIXTURE="$PWD/evals/retrieval/operation-direction-v1.json" npm run eval:release
```

### Earlier result on 25 November 2026

The live release run used `gpt-6-luna`, the direct profile, OpenAI SDK 7.61.0, Node.js 26.13.1 and Transformers.js 4.3.2. The run used the same fixtures and encoder as the earlier 128/136 result. Each search ran again. All 128 previous passes held.

| Suite | Passed | Previously failing cases that passed | Search latency, p95 |
| --- | ---: | --- | ---: |
| Held-out | 84/84 | 63 and 66 asked for clarification. 75 returned missing for machine translation. | 1,077 ms |
| Transfer | 14/14 | All 14 passed both runs. | 1,164 ms |
| Clarification | 20/20 | 2 and 5 asked which catalog to use. | 958 ms |
| Workflows | 18/18 | 6 and 16 read the visual comparison command. 7 read the contract verification command. | 630 ms |

The judge asked a question on all 21 ambiguous searches. Each evaluation case calls `search` once. The scorer records the returned question and ends the case. A separate MCP test uses a scripted judge and caller to verify that a second `resolve` call with a clarified intent reuses the stored revision. [Evaluation runner](../evals/retrieval/run.mjs) · [MCP test](../test/mcp.test.js)

The highest cumulative evidence use was 1,264 tokens per search. The four suites made 199 Decisions calls and the SDK reported 166,699 input tokens. The run did not measure billed cost.

## Add deployment evidence

Set `DRYRAG_FIXTURE=/path/to/requests.json` on the same release command to add a fifth suite. Use queries and expected actions labeled independently from model output. If you select a hosted provider, the runner sends request text and candidate evidence to that provider. To run only the deployment suite, use the same settings with `npm run eval:retrieval`.

A fixture is a JSON object containing `artifacts` and `cases`. Each artifact has an ID, scope, revision, kind and description. Use `entries`, `passages`, `files`, `state`, and `catalog` where applicable. Each case has a scope, an intent or key, an expected action, and the expected artifact ID or null. Optional `kind` and `catalog` are hard filters. Set `requiresPassage` to the exact published label when a correct selection must inspect that source. Declare a matching `file` and UTF-16 `span` in the source revision. The judge sees the published passage labels. Only the scorer sees which passage is required, the expected action and the expected artifact ID.

Each suite must reach 95% candidate recall at 12 and 90% correct final selections on its answerable cases. Every control and required passage check must pass. The runner also checks the 2,000-token evidence budget and rejects any incorrect generation decision. The OpenAI, local intent and Apple FM judges must ask a question for each labeled ambiguity. Every profile must return questions on the clarification suite. The final line lists failed suites under `failures`. See the [workflow fixture](../evals/retrieval/workflows-v1.json) for the full file format.
