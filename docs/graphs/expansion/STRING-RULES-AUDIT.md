# String rules on graph output: audit (2 Dec 2026)

Rule: graphs judge; code runs tools, does arithmetic, enforces explicit brief limits and validates structure. Code never decides by reading the meaning of a graph's words.

## Removed in this PR
| Where | What it did | Replacement |
|---|---|---|
| `find-agent/tools.ts` `isConfirmOnlyQuestion` | Regex on an `ask_shopper` question rejected it as "confirm in chat". Live: R_INTAKE's 292-char question on run_81d82c7c was rejected (the 248-char resume is exactly that error), so the graph submitted the brief without as-is, repair ability or sell-by. | None needed: the CONFIRM card already gates every search tool (`brief_not_confirmed`), and `ask_shopper` after confirm is still refused (`brief_confirmed_search_now`). Asked questions are logged (`[serv_graph] ask_shopper confirmed=… question="…"`). The Resale prompt now lets the agent ask once for cost facts. |
| `find-graph-decide.ts` `ensureHonestUnknownFairValueReason` | Regex on the graph's reasons to see if it already said fair value was unknown. | The code-owned fact is always appended when there is no usable fair value. |
| `check/run-check.ts` cap note | Pulled "Lowered from High…" out of the graph's step reasons and the second-pass objection. | Only the code cap reason (and the code screening note) is used. |
| `find-agent/loop.ts`, `resale-agent/loop.ts` | Parsed result counts back out of a summary string. | `entry.resultCount`, set from the tool result. |

## Still present, display only (rewrite graph prose, do not decide)
- `resale-graph-decide.ts` `resaleReasonWording`: rewrites "fair value" to "maximum buy price". Root cause: the Resale graph input field `fair_value` carries the max buy price. Fix with R_DECIDE v3: rename the input field and say so in the prompt, then delete the rewrite.
- `find-graph-decide.ts` `rewriteAmbiguousPickMention` / `polishPublishedReason` / `namePublishedCarInReason`: name the published car in the reason. Fix with the F_DECIDE v2 prompt (reason must name the car by year/make/model), then delete.
- `domain/run-invariants.ts` `scrubBuyerText`, `settlePublishedRun` and the copy checks: word swaps and rendered-text audits. They feed no graph decision.
- `domain/serv-decision-journal-copy.ts`: turns our own journal lines into shopper copy.

## Still present, our own text read back as state (proposed: a structured flag)
- `resale-spec-cache.ts` `resaleDeliveryReusable` (message text of a stop).
- `resale-graph-decide.ts` `triageEmptyPick` (reads `decision.why`).
- `radar-cycle.ts` "uses the code price rating only" (reads `row.why`).
- `find-settle-serv.ts` stability-control note (reads `bestDeal.why`).
- `check/run-check.ts` screening "Lowered from High" match (code text).
- `search-triage-graph.ts` retry decision from an error message we wrote.

## Protocol tokens (not meaning)
`serv/proof.ts` `interpretGuard` (fails closed), `graph-loop-adapter.ts` `CONFIRMED` marker we write into the conversation, `serv-plan-decide.ts` `direction:<id>` evidence ids.
