# Lemonless R_TRIAGE v3 (created in console)

- Graph id: `gr_84fa137a1b8981b9`
- Console URL: https://console.openserv.ai/graphs?graph=6b103f77e160a7cb115e4552
- Prompt file: `docs/graphs/expansion/r-triage-v3.txt` (3125 chars + trailing newline, pasted via New graph)
- Model: GPT-6-Luna (New graph default)
- Status: Created and API-smoked (2 Dec 2026, Europe/Istanbul). **Not yet set on Preview.** `SERV_GRAPH_R_TRIAGE_ID` on branch `feat/graph-sharding-all-modes` is still v1 `gr_baeb9e1cad6b2869`. Not set on Production. Never run from the console. Never edit or regenerate this graph.

## Nodes

One-pass Resale triage desk, following the working F_TRIAGE v1 pattern. No tools, no pauses. Input schema is task / request / reply_format only (inferred).

Steps (5):

1. SCRIPT `parse_and_count_request`
2. AGENT `assess_table_evidence`
3. DECISION `select_review_candidates`
4. SCRIPT `apply_shortlist_limit`
5. AGENT `write_triage_reply`

Generation ~8.5 min. Warnings: none (no Notes tab shown).

## Direct API smoke (2 Dec 2026, 19:11 Europe/Istanbul)

Five real cars from a cached Find search (`/tmp/find-run.json`, Dallas TrailBlazer / Equinox / HR-V listings). Request built by `buildSearchTriageInput` (`task=resale_triage`, `cars[].id` = VIN, `confirmed_brief` string, capacity 16). Budget in the brief was $20,000 / 75201 / 50 mi.

- HTTP 200 in 6.2s. Response id `resp_bb4cfa1a-3ef3-40d7-8e70-548182155f09`.
- Parseable `picks` JSON. Named the one in-budget car `KL79MPSL5TB155192` (reason cites the $20,000 cap, 50-mile radius, listed mid-profit $5,050, 6,495 miles, no accidents; `checks: ["get_market_comps"]`). Note: the others were outside budget/radius.
- Step count was not present in the HTTP body.

This graph is ready to become Preview `SERV_GRAPH_R_TRIAGE_ID`. The paired D_TRIAGE v3 guard path failed its smoke (see `created/d-triage-v3.md`), so Preview env was not swapped in the same step.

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
