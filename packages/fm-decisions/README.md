# fm-decisions

This experimental ESM package compares choices with evidence on a Mac.
Use Node.js 22.12.0 or later.
Use `fm models` on macOS 27 or later to check that the system model is available.
The default client uses Apple’s `/usr/bin/fm` directly. No server, API key or DRYRAG
installation is required.

From a checkout, install the package in another project with
`npm install /path/to/dryrag/packages/fm-decisions`. The package has its own tests.
Run `npm test` in its directory to test it without model access.

## Check a requirement or choose a candidate

```js
import { score, decide } from 'fm-decisions'

const question = 'Send SMS after delivery'
const alpha = { id: 'alpha', content: 'Alpha only sends SMS before delivery and email after delivery.' }
const beta = { id: 'beta', content: 'Beta sends SMS after delivery.' }

const { findings } = await score({ candidate: alpha, requirements: [question] })
const result = await decide({ question, candidates: [alpha, beta] })
console.log(findings, result.status, result.choice)
```

A finding contains the requirement, a status (`supported`, `contradicted` or
`unknown`), an array of evidence and an `incomplete` flag. Each evidence item
identifies a source and contains a verbatim quote and a verdict. Repeating a
requirement adds no weight. Conflicting findings stay unknown. A score measures
support for the requirement. It does not estimate a probability.

Supply a unique string ID for each candidate and keep each candidate at one
revision. For longer documents use a short `content` description for screening
and supply `sources: [{ id, text }]` for scoring. Keep the description accurate.
The model can exclude a candidate during screening. If it rejects a whole batch,
the evaluator still checks candidates with separate sources. For on-demand reads,
`decide()` also accepts an async `read()` on a candidate. It returns the sources
for that candidate or `null` if they are unavailable.

`decide()` checks the whole question by default. To check several requirements,
pass `requirements` as a list of strings. The evaluator checks the combined
quotes against the original question before choosing. It returns the scores it
examined and one of three statuses.

| Status | Meaning |
| --- | --- |
| `selected` | One option passed. Its ID is in `choice`. |
| `none` | The request was specific and the evaluator rejected the supplied options. |
| `inconclusive` | The request needs clarification, several choices fit, or evidence was insufficient. |

For example, a service can offer SMS before delivery and email after delivery.
Both words occur in the same source. Pass the original question to `decide()`
so the evaluator can check whether the two conditions apply together.

```js
const decision = await decide({
  question,
  requirements: ['Send SMS', 'Notify the recipient after delivery'],
  candidates: [alpha, beta]
})
```

An empty list with a specific goal can return `none`. Only the caller knows
whether the supplied list is complete. A model can miss a valid option or
misread a quote. Check the evidence before acting on the result.

## Customize inference

`createEvaluator({ contextTokens, onUsage, client })` returns the same two methods.
Both accept an optional `signal`. The default client counts the serialized input
and schema with `fm count-tokens`, reserves room for framing and the reply, and
uses a conservative 4,096-token budget. This is a preflight estimate. The CLI
does not expose a hard reply limit. Oversized candidate groups split into smaller
groups. Oversized passages split at line or sentence boundaries. If an individual
part still cannot fit, the evaluator leaves the answer inconclusive.

`onUsage({ stage, refused })` reports completed inference attempts. A recognized
Apple guardrail refusal leaves the decision inconclusive. Other CLI errors,
including an explicit refusal to answer, reject the call. Timeouts and malformed
replies also reject the call.

An optional `client({ stage, instructions, input, schema, contextTokens, reserve, signal })`
replaces local inference. It must check its own budget and return a parsed object
matching the schema or `null` if the request cannot fit. The stages are `goal`,
`screen`, `score` and `verify`. The client controls where it sends data. The default
uses `--model system`, passes evidence on standard input and starts a fresh session
per call.

## Generate a small JSON object

The experimental `generateJson({ system, prompt, schema, contextTokens, signal, client })`
method accepts instructions, a text prompt and an object schema. Supply the last three
arguments only when needed. The model must receive the complete request in one call.
The evaluator reserves 2,048 tokens for output and framing. It rejects requests
that do not fit, refusals, malformed JSON and objects with missing required
top-level fields. The caller must validate the full schema and the behavior of
the result before saving it. A supplied client receives the `generate` stage.

```js
import { generateJson } from 'fm-decisions'

const draft = await generateJson({
  system: 'Return the delivery channel stated in the passage.',
  prompt: 'The service sends a text message.',
  schema: {
    type: 'object',
    properties: { channel: { type: 'string' } },
    required: ['channel'],
    additionalProperties: false
  }
})
```
