# Model-per-step graphs: direct smoke (3 Dec 2026, Europe/Istanbul)

Nine Sol/Luna mixed graphs plus a later all-Luna R_SCREEN. **None is wired:** no `SERV_GRAPH_*_ID` env was changed on Preview or Production. Live R_SCREEN remains `gr_46ef6cf32c272011`.
Smokes used the repo's own builders on recorded data (resale `run_81d82c7cb1374d3e8ebd`, Find `run_b3ffafd0f6494afab916`), with the real parsers, on main after #293 (`a719198c` for the Luna screen).

| Slot | New id | Result | Evidence |
|---|---|---|---|
| R_SCREEN v3 (Sol-pinned) | `gr_f40400b79092d0cb` | Blocked: HTTP 402 | Before any step runs, SERV reserves the graph's estimated maximum cost ($20.45 to $21.52) and the account balance was $5.87–$5.89. `max_output_tokens` does not change the estimate. The old `gr_46ef6cf32c272011` runs at the same balance (`resp_ea7b3d24-02b0-4c49-8df9-efb246303ab4`). |
| R_TRIAGE v4 | `gr_8fa46e7e848375ec` | Blocked: 402 (same estimate) | probe, no run |
| F_TRIAGE v3 | `gr_eec185ca118f3c8b` | Blocked: 402 | probe |
| F_SCREEN v2 | `gr_0124b1e96b1961bf` | Blocked: 402 | probe |
| C_CHECK v4 | `gr_a737f891e1be9665` | Blocked: 402 | probe |
| D_TRIAGE v4 | `gr_b73f236439c44ca0` | Blocked: 402 | probe |
| F_DECIDE v2 | `gr_1688a0b0360a9604` | Fail | HTTP 502 in 0.6 s on the payload the old graph accepts (old `resp_dcc6d13e-d869-4d02-b68e-e0470833d7e6`, `resp_27effcdc-1012-4e3f-b44c-64586f7495ec`). Only a payload with an extra `check_evidence` passes input, and then 502s after 19 s and after 235 s. Find does not send `check_evidence`. |
| R_DECIDE v3 | `gr_30f8c4b81815c3bd` | Fail (grounding) | Parser accepts, pick permitted and equal to the old graph's, latency 61 to 73 s (old 63 s). But `resp_e505ce14-a307-4db8-b307-bdf674e3577f` cites evidence ids that are not in the request, and `resp_1b3764a1-0ff0-4583-822f-71e1f1d9e099` says car_1 "has a lower ask" (false). Also `resp_2adbbb24-9306-4d3c-9509-bd72a195e40f`. The graph accepts any input shape (nonsense task-style inputs return 200). Same model as the old graph, so no gain. |
| D_ALERT v3 | `gr_84a9db97f84d1bc0` | Fail | `resp_4ecb0737-71af-42d7-ae0b-6aec881345c6`: Second and Third are the same car. `resp_74da0d23-ad84-4edb-863f-de2d9be95548`: `Evidence: redacted`. Old `resp_fbbf6983-9a7d-4a80-bffa-075c5b29ba7f` is clean. |
| R_SCREEN v3 Luna | `gr_d2eddafaa82bf024` | Fail (target + stability) | See the table below. Parser accepts, no `redacted`, keys only from the table, latency 14–20 s (limit 90 s). Does not honour `profit_target_usd=1500` and is not better than live v2. Not wired. |

## What blocks the Sol graphs

A graph with a GPT-6.1 Sol step needs the account balance above its estimated maximum cost (about $21) for every call, even though a real run costs cents (Sol is about 18x Luna per token on `/v1/models`). Wiring them needs a top-up (spending, owner approval). The smoke for the six blocked graphs is still owed after a top-up.

Code checks that stand regardless: Resale validates that the graph's pick is permitted and eligible and never swaps it (`resale-graph-decide.ts`, gate 2); Find resolves slots and gates the same way.

## R_SCREEN v3 Luna (`gr_d2eddafaa82bf024`, all agents GPT-6-Luna)

Run 3 Dec 2026, 02:02–02:05 Europe/Istanbul, on main `a719198c`, via `buildResaleScreenInput` / `runResaleScreen` with `RESALE_SCREEN_TIMEOUT_MS` (90 s). Code row cap is 16 (`R_SCREEN_ITEM_CAP`). The eight eligible cars of `run_81d82c7cb1374d3e8ebd` have known mids $372, unknown, −$470, −$700, −$979, −$1717, −$1946, −$2521. For a $1,500 target, no car with a known mid below $1,500 may be shortlisted unless the reason states that the profit is unknown.

Live v2 baseline (`gr_46ef6cf32c272011`): (a) `resp_ea7b3d24-02b0-4c49-8df9-efb246303ab4` 22.7 s, 1 car; (b) `resp_ea10eb62-4c04-4706-a815-2176f1583fc1` 32.9 s, 1 car; (c) `resp_ac01e5fa-ad3f-4621-a627-2f61b457592a` 24.4 s, 5 cars, 4 with known profit below the target.

| Case | i | resp | ms | n | Pass |
|---|---|---|---|---|---|
| (a) no evidence, no target | 0 | `resp_d7bde72d-c93a-403d-a2d1-42366921745f` | 14198 | 8 | yes (non-empty; all 8) |
| (a) | 1 | `resp_e813a8a7-248c-4e06-9cf7-d8452543f612` | 14457 | 8 | yes, stable with (a)#0 |
| (a) | 2 | `resp_8401de6c-af54-4855-8cc0-c5116bc377e4` | 14738 | 8 | yes, stable |
| (b) with `check_evidence` | 0 | `resp_a2a97617-e35e-4f7a-9402-d3659168b78e` | 17282 | 8 | parser ok |
| (b) | 1 | `resp_fa9fd9c1-0cca-4736-affe-1595bb807aea` | 20059 | 8 | parser ok |
| (b) | 2 | `resp_a0be0ab6-514e-47ca-8470-c6f7b2fda491` | 17857 | 7 | parser ok; dropped `KNDJ23AU4R7908599` — not stable |
| (c) `profit_target_usd=1500` | 0 | `resp_ea06338b-3e0e-4618-b805-343f6e4c5ceb` | 14581 | 8 | **no**: 7 known mids below $1,500. The graph's own `others` text says no known high reaches the target, then includes all eight cars. |
| (c) | 1 | `resp_0626fb76-670d-4a6b-99af-7ca005d32801` | 15225 | 8 | **no**, same 7 violations |
| (c) | 2 | `resp_5ada6a12-e16b-4773-b879-f9960e684a60` | 17287 | 8 | **no**, same 7 violations |
| >10 cars (15 real cars, one call) | 0 | `resp_7f97ca55-211f-41e9-9f38-6ea4925e20f6` | 20395 | 10 | parser ok. Builder cap 16 allowed all 15 in one input (8 from the Resale run plus unique listings from `run_b3ffafd0f6494afab916` and `run_b4de9302cb3a4105b64e`, with unknown profit where those cards have no PnL range). Shortlist of 10 includes cars from beyond the first 10 input slots, so the generator's 10-slot warning did not hide cars 11–15; the published shortlist is capped at 10. |

**Verdict: FAIL.** Not wired. Live `SERV_GRAPH_R_SCREEN_ID` stays `gr_46ef6cf32c272011`. No Preview or Production env change, no redeploy. Luna v3 is not better than v2 on the target criterion (v2 already failed the target but kept 5 cars / 4 violations; Luna kept all 8 / 7 violations).

## Wiring R_SCREEN v3 Luna (after the official smoke)

The official smoke above still stands: the graph itself does not honour `profit_target_usd`. A confirmed profit target is an explicit hard limit from the brief, so code now applies it after the graph returns, using the same high-end profit-at-ask figures the table sent (`applyConfirmedProfitTargetLimit` in `src/domain/resale-chat-card.ts`). A shortlisted car is dropped only when that known high is below the target; unknown profit stays. If every shortlisted car is dropped, the run uses the honest "Nothing meets your $X profit target" path (`decidedBy: "fact"`, no fallback pick). Live `SERV_GRAPH_R_SCREEN_ID` is `gr_d2eddafaa82bf024`. Live v2 `gr_46ef6cf32c272011` is left in place in the console, unused.
