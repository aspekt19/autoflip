# Lemonless F_SHORTLIST v4 (created in console)

- Graph id: `gr_d4d41f94eb1cbc19`
- Console URL: https://console.openserv.ai/graphs?graph=6b100a66e160a7cb115e4373
- Prompt file: `docs/graphs/expansion/f-shortlist-v4.txt`
- Model: GPT-6-Luna
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_F_SHORTLIST_ID=gr_d4d41f94eb1cbc19`. Previous Preview value was `gr_9c24e932adcc4789` (v3).

## Nodes

Evidence-then-submit shortlist desk. Input schema is task / request / reply_format only (inferred, schemas left blank).

Steps in order: `parse_request` (script), `assess_check_needs` (agent), `select_initial_checks` (decision), `request_initial_batch` (script), `inspect_evidence_structure` (script), `analyze_missing_results` (agent), `decide_extra_batch` (decision), `request_extra_batch` (script), `analyze_all_car_fit` (agent), `decide_car_fit` (decision), `route_fit_outcome` (script), `individual_fit` (decision), `prepare_nothing_fits_submission` (agent), `prepare_shortlist_alternatives` (agent), `submit_nothing_fits` (script), `select_shortlist` (decision), `execute_nothing_fits_submission` (agent), `write_shortlist_reasons` (agent), `submit_shortlist` (script), `execute_picks_submission` (agent).

## Input schema (Run graph dialog: task string, request string, reply_format string)

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "task": {"type": "string", "description": "Requested job name."},
    "request": {"type": "string", "description": "JSON text containing gathered vehicle and brief evidence."},
    "reply_format": {"type": "string", "description": "Required submission interface description."}
  },
  "required": ["task", "request", "reply_format"]
}
```

Checks: input schema = task/request/reply_format only: PASS.

Our chain builder (`buildFindShortlistRequest`) sends `request` as JSON text with:

- `brief` — object `{facts, limits}` (the field this desk reads; same shape as F_TRIAGE)
- `confirmed_brief` — JSON string of that same object
- `shopper_requirements` — the confirmed brief in plain words
- `cars` / `inventory` — up to 20 triage picks
- `judgments`, `check_evidence`, `tool_history` — often empty at the start of this desk

The chain offers the evidence tools and the submit tools. Code runs every `function_call` of one pause in parallel and resumes once. Bound: one evidence round, at most two, then submit. Code does not choose the checks.

## Console notes (do not edit the graph)

These are the three notes the console left on the Ready graph. Our code handles them; we do not change the graph.

1. `request_initial_batch` throws whenever checks are selected for a nonempty inventory. `request_extra_batch` only echoes existing evidence. The submission scripts return tool names and argument strings; dedicated final submission executors exist, but the required public-record requests remain unimplemented in the scripts. If a script errors on the evidence pause, the chain logs `[serv_graph] shortlist_script_error` and tells the shopper that the shortlist graph's script failed. That is not "nothing fits", and the run is not retried.

2. Check selection is category-wide booleans (five check types), not per-car/check pairs. The extra-batch decision is only whether to retry. Code still only executes the `function_call` items the graph actually emits. It does not invent a check list.

3. `submit_shortlist` validation is weak: it checks a separately generated manifest and does not confirm that the submitted arguments name at most five of the cars actually sent, each with a reason. Our code validates the submitted picks (VINs in the sent set, at most five, a written reason each). That is validation only: an invalid submit is rejected, not repaired, truncated, or padded.
