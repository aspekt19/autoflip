# Lemonless F_SCREEN v1 (created in console)

- Graph id: `gr_2f1ae62d7d17901a`
- Console URL: https://console.openserv.ai/graphs?graph=6b1014eee160a7cb115e4395
- Prompt file: `docs/graphs/expansion/f-screen-v1.txt`
- Model: GPT-6-Luna
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_F_SCREEN_ID=gr_2f1ae62d7d17901a`.

## Nodes

Text-only Find screen desk. No tools, no pauses. Input schema is task / request / reply_format only (inferred, schemas left blank).

Steps (8): `parse_screening_input` (script), `analyze_table_fit` (agent), `selection_state` (script), `choose_screening_result` (decision), `enforce_selection_bounds` (script), `write_shortlist_reasons` (agent), `write_nothing_fits_reason` (agent), `validate_and_emit_reply` (script).

Edges: start → parse_screening_input → analyze_table_fit → selection_state; selection_state → choose_screening_result (continue) or enforce_selection_bounds (exit); choose_screening_result → selection_state; enforce_selection_bounds → write_shortlist_reasons (shortlist) or write_nothing_fits_reason (nothing_fits); both writers → validate_and_emit_reply.

## Input schema (Run graph dialog: task string, request string, reply_format string)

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

Our builder (`buildFindScreenRequest`) sends `request` as JSON text with:

- `brief` — object `{facts, limits}`
- `confirmed_brief` — JSON string of that object
- `shopper_requirements` — the confirmed brief in plain words
- `cars` — the cars F_TRIAGE named, in that order (Find triage capacity is 10 as of the Find#17 follow-up, so the screen stays inside the 50-step budget with a margin under 40 steps; Find#16 sent 20 and used 48 of 50 steps; Find#17 sent 12 and used 42 of 50)
- `evidence` / `evidence_note` — the compact table of checks triage named (or a note that none were named)

The reply is shortlist JSON (at most five VINs from the cars sent, each with a reason) or `nothing_fits` with a reason. Empty evidence for a car is not a reason to reject it by itself.

## Console note (do not edit the graph)

`selection_state` and `choose_screening_result` loop a decision and a state script per car. A run stops at 50 steps. With about 64 cars, addressing alone can exhaust that budget before a reply. Live runs: Find#16 sent 20 cars and used 48 of 50 steps; Find#17 (`resp_ccde5f61`) sent 12 cars (`cars:array:12` in the io log — not more than the then-cap) and used 42 of 50 steps. The earlier 3 + 2×12 + 3 ≈ 30 budget was too optimistic. Our code therefore caps the screen request at the triage capacity (`FIND_SCREEN_MAX_CARS` = `FIND_REVIEW_CAPACITY_CARS`, 10 as of the Find#17 follow-up; 6 + 3×10 = 36), in triage order, and does not rank, the same kind of step budget as R_SCREEN (12 + 2×16 = 44). The triage request and reply_format state that cap so the triage graph itself picks at most 10. If more cars were named, the request states how many were not sent. Console graphs were not edited.
