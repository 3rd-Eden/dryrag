# How the decision profile was tuned

The most useful change was to ask what the user wants **before showing the
model the catalog**. XML helps separate records once the goal is clear.
The model still needs to check whether the chosen record supports the goal.

These notes describe DRYRAG's 12 December 2026 experiments with AFM 3 Core
Advanced on macOS 27.2.1, direct retrieval, greedy decoding and structured
JSON replies. They explain the [prompts](./profile.json), their
[field descriptions](./profile.schema.json) and the [decision rules](./index.js).
The profile changes the inputs and the checks around the model. We did not
train the model.

## Formats

We saw the model quote an action from an option when the user had supplied
only a topic. For 28 difficult requests we counted first retries where the
quote appeared only in the catalog. We also scored the final action and
artifact ID across the entire release set.

| Retry input | Catalog-only quotes out of 28 | Correct decisions out of 136 |
| --- | ---: | ---: |
| JSON, request first | 18 | 98 |
| XML, request first | 14 | 102 |
| JSON, request last | 16 | 102 |
| XML, request last | 17 | 102 |
| XML with an explicit instruction to quote the request | 9 | 104 |

Changing the format also changed token counts and line breaks. There was
no consistent winner. We removed catalog text from the intent step and kept
escaped XML where the model needs to distinguish several pieces of data.
Escaping prevents text from introducing another XML element. The model
can still misinterpret the text.

[Sclar et al.](https://proceedings.iclr.cc/paper_files/paper/2024/hash/6c0e99d736da621403018ca7b32b1a4d-Abstract-Conference.html)
and [He et al.](https://arxiv.org/abs/2411.10541) studied sensitivity to
prompt formatting on other models. The counts above come from our Mac runs.

## Intent

The `vague` check sees the request alone. When the result is uncertain,
`examples` compares the request with two groups. Each pair puts a general
request in A and a specific outcome in B. For example, “Open the calendar”
names a tool. “Find the next free hour” states a purpose. The `purpose`
pairs give tool invocations a second check. If the first comparison picked
A, `task` can recover a goal only with an action and target copied from the
request. The `binary` and `wideQ` checks distinguish broad questions from
requests for a method to do a specific task.

On 32 difficult requests, the two-group schema classified 28 correctly
with the general model and 20 with Apple's content-tagging setting. A
three-boolean schema scored 11 and 18 respectively. We kept the two-group
schema with the general model. This diagnostic measured intent alone.

[Apple's prompting guide](https://developer.apple.com/documentation/foundationmodels/prompting-an-on-device-foundation-model)
describes splitting a task into smaller calls and supplying examples.
[Zhang and Choi](https://aclanthology.org/2025.naacl-findings.306.pdf)
discuss when a clarifying question helps resolve ambiguity.

## Selection

The table shows selected development runs on the same 136 requests. We
reused replies for identical model inputs. Several rows change more than
one condition, so the differences do not isolate the effect of each change.

| Run | Checks in that version | Correct | Wrong reuse or join | False misses |
| --- | --- | ---: | ---: | ---: |
| `single` | One XML choice | 111 | 21 | 2 |
| `triage` | Request-only intent and a second catalog check | 121 | 8 | 1 |
| `filtered` | Verify the proposed capability | 123 | 2 | 4 |
| `views` | Distinguish screens from operations | 126 | 2 | 1 |
| `rankviews` | Verify the target when ranking disagrees | 127 | 1 | 1 |
| `joint` | Review broad questions and a rejected first result | 128 | 0 | 1 |
| `pairs` | Contrast general and specific examples | 133 | 0 | 0 |
| `focus-release` | Check copied spans, source evidence and separate actions | 135 | 0 | 0 |

Each `pick` call gets fresh labels from A to Z. Its reply schema permits
only those labels, `absent` or `unclear`. The host maps the letter back to
one candidate and retains the original source. A valid letter establishes
which candidate to inspect. The `presentation` or `direct` check verifies
the capability. A second plausible catalog triggers a question.

A rejected first result can get another review if it shares at least three
distinct words of four or more characters with the question. This threshold
limits extra calls. Both `support` and `direct` must then accept the match.

## Evidence

In an early retry experiment the model treated a room availability display
as a way to reserve a room. A second reading can repeat or introduce an
error. The current `contradicted` check uses the scorer from fm-decisions.
Only a verified JSON contradiction triggers a second reading of the same
source in XML. Both readings must provide exact quotes to reject the
candidate on these grounds. An incomplete quote stops the decision. In
the fresh release run there were 36 JSON scores and one XML recheck.

Splitting every multi-sentence description reduced the release score to
130/136. With `clauses` enabled, `grammar` first distinguishes a heading
from an action. A heading stays with its explanation. For separate actions,
one sentence must support the request on its own. This prevents borrowing
an output from another operation, but can miss a guarantee in a later
sentence. The workshop loan in case 1 of the separate catalogs illustrates
that failure.

## Delivery

The default profile joined email work when a request specified a text
message. The optional `confirmChannel` check classifies the request and
source separately. Both labels need a corresponding word in their own
text because the model sometimes inferred SMS from the word “phone”.

In a diagnostic on 52 pairs, the check caught 18 of 20 channel conflicts
with no false alarms among the other 32. Some pairs informed the rule.
A separate live check changed the email join to a clarification. The
expected result was `missing`, so this still counted as a failure.
The extra check was off in the release measurements.

This check runs only after a selection. In a separate documentation test,
“Email the receipt” returned `none` for “Send a receipt by email.” The
model rejected the option at `pick`, so the channel check never ran.
This example falls outside both measured suites.

## Reproduction

The uncached profile runs scored 135/136 on the release cases and 33/36 on
the separate workshop, kitchen and museum catalogs. We used the release
cases during development. We froze the separate synthetic catalog set
before its first evaluation. Neither set measures a production deployment.

See the [release commands and environment](https://github.com/3rd-Eden/dryrag/blob/d01b7811b92291a56d2165e0d469de68326221d0/docs/release.md#short-catalog-profile),
[36-case fixture](https://github.com/3rd-Eden/dryrag/blob/d01b7811b92291a56d2165e0d469de68326221d0/evals/retrieval/fm-profile-catalogs-v1.json)
and [four failed cases](https://github.com/3rd-Eden/dryrag/blob/d01b7811b92291a56d2165e0d469de68326221d0/evals/retrieval/fm-profile-failures.tsv).
These reproduce the integrated profile. The earlier prompt comparisons
above are historical measurements.
