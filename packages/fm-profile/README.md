# fm-profile

Compare a short list of capabilities against one request with Apple Foundation
Models. The evaluator runs on the Mac through [fm-decisions](https://www.npmjs.com/package/fm-decisions).
It needs no server, API key or DRYRAG installation. This profile is experimental.
Review decisions before they start work or publish an artifact.

Use Node.js 26 or later. Run `fm models` on macOS 27 or later to confirm that the
system model is available. To install this package from the repository, run
`npm pack ./packages/fm-profile` at the repository root. In your application,
run `npm install /path/to/fm-profile-0.1.0.tgz`.

## Choose an option

```js
import { decide } from 'fm-profile'

const result = await decide({
  question: 'Show me which rooms are free.',
  candidates: [
    { id: 'list', content: 'List available meeting rooms.', role: 'display' },
    { id: 'reserve', content: 'Reserve a room by number.' }
  ]
})

if (result.status === 'selected') {
  console.log(result.choice, result.scores[0].findings[0].evidence)
}
```

| Status | Meaning |
| --- | --- |
| `selected` | `choice` is one supplied ID. Its score cites the original source text. |
| `none` | The evaluator rejected the supplied options. Only the caller knows if the list is complete. |
| `inconclusive` | Ask for clarification or review the evidence. This includes model refusal and context limits. |

The last two results contain an empty `scores` array. Provider errors, invalid
replies and cancellation reject the promise. Pass an `AbortSignal` as `signal`.

Give each option a unique string `id` and a short `content` string. List the
strongest matches first. The default `role` is `operation`. Use `display` for
a view and `other` for records that need no check for separate operations.
If `content` includes metadata, supply its original `description` for sentence
checks. The evaluator uses temporary letters for selection. It checks intent
before it shows the model any options.

For a separate source, supply `sources: [{ id, text }]` or an async `read()`
that returns this array at the same revision. Return `null` if the source is
unavailable. The evaluator verifies the source before selection. If it finds
a plausible source after rejecting every summary, it asks for review.

Use a fresh object as `session` to share only the intent check across pages
of one search. To check for competition from another catalog, pass the selected
content as `reference` and supply the alternatives as `candidates`. This check
returns `none` or `inconclusive`. It cannot select an alternative.

## Configure the checks

Open [profile.json](./profile.json) in an editor with JSON Schema support
to see [descriptions of each field](./profile.schema.json). The schema
describes the configuration. Each model call uses its own response schema.
The [research notes](./RESEARCH.md) explain the XML comparisons, intent
examples, evidence checks and known failures.

```js
import { createProfile } from 'fm-profile'
import defaults from 'fm-profile/profile.json' with { type: 'json' }

const evaluator = createProfile({
  profile: {
    ...defaults,
    examples: [...defaults.examples, ['Open the calendar', 'Find the next free hour']]
  },
  confirmChannel: true,
  onUsage({ stage, refused }) { console.log(stage, Boolean(refused)) }
})
```

Use a trusted profile. Each pair in `examples` and `purpose` puts a general
request first and a specific one second. The latter list checks requests to
invoke a tool. `instructions` holds the prompts. `clauses` enables separate
checks for independent actions. The evaluator copies the profile on creation.
The schemas and the rules that bind evidence to options stay in code.

The optional `confirmChannel` check compares explicit delivery channels in
the request and the selected source. It can change a selection to
`inconclusive`. It cannot approve a choice. It costs two more model calls
when the request mentions a possible channel.

Use `generate({ stage, system, prompt, schema, signal })` to supply a compatible
JSON generator. Return a parsed object with exactly the required fields.
The default uses `/usr/bin/fm respond --model system --greedy --schema` with
a fresh session for each check. Prompts use JSON or escaped XML. These formats
help distinguish records but cannot prevent every incorrect interpretation.

## Limits and longer documents

The English profile handles up to 26 options and one short source per
inspected option. The default client counts the instructions, prompt and
schema against 4,096 tokens and reserves 2,048 tokens for output and framing.
A selection cites the full checked source. A quote establishes the origin of
the text. It cannot prove that the interpretation is correct.

For multiple requirements or longer sources, install `fm-decisions@^0.1.0`
as a direct dependency. Its lower-level scorer splits long sources at
sentence or line boundaries and keeps contradictory evidence separate.

```js
import { score } from 'fm-decisions'

const { findings } = await score({
  candidate: { id: 'rooms', sources: [{ id: 'guide-v1', text: 'List free rooms by floor.' }] },
  requirements: ['List free rooms', 'Filter by floor']
})
```

Check each finding for incomplete or conflicting evidence. To make a combined
decision across requirements, use `decide` from `fm-decisions`.
