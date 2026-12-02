# Lemonless D_TRIAGE v3 (created in console)

- Graph id: `gr_886fbf330091d4d2`
- Console URL: https://console.openserv.ai/graphs?graph=6b103f92e160a7cb115e4553
- Prompt file: `docs/graphs/expansion/d-triage-v3.txt` (3676 chars, pasted via New graph)
- Model: GPT-6-Luna (New graph default)
- Status: Created and API-smoked (2 Dec 2026, Europe/Istanbul). **Not set on Preview.** `SERV_GRAPH_D_TRIAGE_ID` on branch `feat/graph-sharding-all-modes` is still v1 `gr_8c5f837b83f44a51`. Not set on Production. Never run from the console. Never edit or regenerate this graph.

## Nodes

Deal Radar triage desk plus a `radar_guard` branch. No tools, no pauses. Input schema is task / request / reply_format only (inferred).

Steps (10):

- SCRIPT `route_task`; `prepare_triage_data`; `apply_review_capacity`
- DECISION `judge_watch_safety`; `select_review_candidates`
- AGENT `write_allow`; `write_block`; `assess_triage_candidates`; `write_selected_triage_reply`; `write_empty_triage_reply`

Console note: the review decision picks one of three agent-built candidate lists, or none; the capacity script only truncates. Generation warning (Notes 1): the agent supplies only those three lists, so the decision cannot drop individual undeserving cars from a list.

## Direct API smoke (2 Dec 2026, 19:11–19:12 Europe/Istanbul)

Same five cached Find listings as the R_TRIAGE v3 smoke. `radar_triage` request built by `buildRadarTriageInput` (shared keys: `cars[].id`, `brief`, `confirmed_brief`, `capacity`, comps as data). Watch: Chevrolet, $20,000, 75201, 50 mi.

### radar_triage

- HTTP 200 in 9.9s. Response id `resp_b789b413-33c3-4164-b7b7-02272b34add0`.
- Parseable `picks` JSON, five cars, first the in-criteria TrailBlazer `KL79MPSL5TB155192` (`checks: []`). Note says the rest fail make or price. Step count was not present in the HTTP body.

### radar_guard — live app shape (failed; this blocked the Preview env swap)

The app's `runServ("radar_guard")` path, once routed to D_TRIAGE, sends `task` as `radar_guard: ` plus the full guard system prompt, `request` as the watch lines, and a plain-text `reply_format`.

- HTTP 502 in 0.55s. No response id. Empty text.
- Raw body: `{"error":{"message":"Graph run failed. Please retry.","type":"server_error"}}`
- Same wording as the live Deal Radar `radar_guard` row on Preview.

A second call with the shape the v3 prompt names (`task` exactly `radar_guard`, `request` the cycle watch lines `Dallas SUVs personal 75201 20000` / `Dallas flip 75201 20000`) returned HTTP 200 in 2.7s, response id `resp_1d0eae0f-af6c-4e30-832f-283b116c27e7`, text exactly `block`. That is parseable, but it would stop an ordinary used-car watch check. Usage: 2900 input tokens, 112 output tokens.

Preview `SERV_GRAPH_D_TRIAGE_ID` was not changed. Do not point it at this graph until the live `runServ` shape no longer 502s and an ordinary watch list is allowed.

## Input schema

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "task": {"type": "string"},
    "request": {"type": "string"},
    "reply_format": {"type": "string"}
  },
  "required": ["task", "request", "reply_format"]
}
```

Checks: input schema = task/request/reply_format only: PASS. No application tools: PASS.
