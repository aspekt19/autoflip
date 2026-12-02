# Model-per-step graphs: direct smoke (3 Dec 2026, Europe/Kirov)

Nine new graphs (ids in the table). None is wired: no `SERV_GRAPH_*_ID` env was changed on Preview or Production.
Smokes used the repo's own builders on recorded data (resale `run_81d82c7cb1374d3e8ebd`, Find `run_b3ffafd0f6494afab916`), with the real parsers.

| Slot | New id | Result | Evidence |
|---|---|---|---|
| R_SCREEN v3 | `gr_f40400b79092d0cb` | Blocked: HTTP 402 | Before any step runs, SERV reserves the graph's estimated maximum cost ($20.45 to $21.52) and the account balance was $5.87. `max_output_tokens` does not change the estimate. The old `gr_46ef6cf32c272011` runs at the same balance (`resp_ea7b3d24-02b0-4c49-8df9-efb246303ab4`). |
| R_TRIAGE v4 | `gr_8fa46e7e848375ec` | Blocked: 402 (same estimate) | probe, no run |
| F_TRIAGE v3 | `gr_eec185ca118f3c8b` | Blocked: 402 | probe |
| F_SCREEN v2 | `gr_0124b1e96b1961bf` | Blocked: 402 | probe |
| C_CHECK v4 | `gr_a737f891e1be9665` | Blocked: 402 | probe |
| D_TRIAGE v4 | `gr_b73f236439c44ca0` | Blocked: 402 | probe |
| F_DECIDE v2 | `gr_1688a0b0360a9604` | Fail | HTTP 502 in 0.6 s on the payload the old graph accepts (old `resp_dcc6d13e-d869-4d02-b68e-e0470833d7e6`, `resp_27effcdc-1012-4e3f-b44c-64586f7495ec`). Only a payload with an extra `check_evidence` passes input, and then 502s after 19 s and after 235 s. Find does not send `check_evidence`. |
| R_DECIDE v3 | `gr_30f8c4b81815c3bd` | Fail (grounding) | Parser accepts, pick permitted and equal to the old graph's, latency 61 to 73 s (old 63 s). But `resp_e505ce14-a307-4db8-b307-bdf674e3577f` cites evidence ids that are not in the request, and `resp_1b3764a1-0ff0-4583-822f-71e1f1d9e099` says car_1 "has a lower ask" (false). Also `resp_2adbbb24-9306-4d3c-9509-bd72a195e40f`. The graph accepts any input shape (nonsense task-style inputs return 200). Same model as the old graph, so no gain. |
| D_ALERT v3 | `gr_84a9db97f84d1bc0` | Fail | `resp_4ecb0737-71af-42d7-ae0b-6aec881345c6`: Second and Third are the same car. `resp_74da0d23-ad84-4edb-863f-de2d9be95548`: `Evidence: redacted`. Old `resp_fbbf6983-9a7d-4a80-bffa-075c5b29ba7f` is clean. |

## What blocks the Sol graphs

A graph with a GPT-6.1 Sol step needs the account balance above its estimated maximum cost (about $21) for every call, even though a real run costs cents (Sol is about 18x Luna per token on `/v1/models`). Wiring them needs a top-up (spending, owner approval). The smoke for the six blocked graphs is still owed after a top-up.

Code checks that stand regardless: Resale validates that the graph's pick is permitted and eligible and never swaps it (`resale-graph-decide.ts`, gate 2); Find resolves slots and gates the same way.
