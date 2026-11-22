# Verify a retrieval release

From the source checkout on Node.js 26, run `npm test` and `npm run test:packed`. Then run all four labeled suites with the judge and ranking profile you intend to deploy. For example, with a local chat completions server that supports structured output:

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

## Local result on 22 November 2026

On Node 26.13.1, the direct Qwen3.5-9B judge passed all 136 requests with live inference. The run used Q4_K_M model revision `3885219b6810b007914f3a7950a8d1b469d598a5`, llama.cpp b12553, temperature zero and thinking disabled.

| Suite | Correct matches | Correct controls | Questions on ambiguous requests |
| --- | ---: | ---: | ---: |
| Original | 58/58 | 26/26 | 9/9 |
| Transfer | 7/7 | 7/7 | 3/3 |
| Clarification | 9/9 | 11/11 | 7/7 |
| Workflows | 13/13 | 5/5 | 2/2 |

The judge kept all 72 previously correct matches, verified all three required source reads and made 494 local model calls. Peak evidence per search was 1,564 tokens. One of the six follow-up requests initially returned a miss for the command that compares rendered booking pages with saved images. After the fix, the judge read the pinned command and selected `visual-tests`. The six cases now run with the original workflow fixture. [Follow-up cases](../evals/retrieval/workflow-followup-v1.json)

These results cover the frozen synthetic queries. Hosted Jev and OpenAI accuracy and independently labeled deployment queries still need separate runs.

## Add deployment evidence

Set `DRYRAG_FIXTURE=/path/to/requests.json` on the same release command to add a fifth suite. Use queries and expected actions labeled independently from model output. If you select a hosted provider, the runner sends request text and candidate evidence to that provider. To run only the deployment suite, use the same settings with `npm run eval:retrieval`.

A fixture is a JSON object containing `artifacts` and `cases`. Each artifact has an ID, scope, revision, kind and description. Use `entries`, `passages`, `files`, `state`, and `catalog` where applicable. Each case has a scope, an intent or key, an expected action, and the expected artifact ID or null. Optional `kind` and `catalog` are hard filters. Set `requiresPassage` to the exact published label when a correct selection must inspect that source. Declare a matching `file` and UTF-16 `span` in the source revision. The judge sees the published passage labels. Only the scorer sees which passage is required, the expected action and the expected artifact ID.

Each suite must reach 95% candidate recall at 12 and 90% correct final selections on its answerable cases. Every control and required passage check must pass. The runner also checks the 2,000-token evidence budget and rejects any incorrect generation decision. The local intent profile must ask a question for each labeled ambiguity. Every profile must return questions on the clarification suite. The final line lists failed suites under `failures`. See the [workflow fixture](../evals/retrieval/workflows-v1.json) for the full file format.
