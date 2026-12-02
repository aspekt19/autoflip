# Lemonless R_SEARCH v4 (created in console)

- Graph id: `gr_556b2ef1f00627a4`
- Console URL: https://console.openserv.ai/graphs?graph=6b0fe4fae160a7cb115e42d9
- Prompt file: `docs/graphs/expansion/r-search-v4.txt`
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_R_SEARCH_ID=gr_556b2ef1f00627a4`. Previous Preview value was `gr_fa6b24236c11538a` (v3).

## Nodes: 12

Plan-first search desk with at most one follow-up batch, then a completion note. Finish branches write completion notes (no `submit_picks`).

1. `prepare_initial_search_evidence`
2. `extract_prior_filter_operands`
3. `check_initial_search_state` (script)
4. `authorize_initial_batch` (decision: search | finish)
5. `execute_initial_batch`
6. `prepare_followup_search_evidence`
7. `check_followup_search_state` (script)
8. `authorize_followup_batch` (decision: search | finish)
9. `execute_followup_batch`
10. `write_after_followup_completion_note`
- Finish branches write completion notes.

## Input schema (Run graph dialog: task string, request string, reply_format string)

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "task": {"type": "string"},
    "request": {"type": "string", "description": "JSON text containing the confirmed brief, search state, capacity, and prior search records."},
    "reply_format": {"type": "string"}
  },
  "required": ["task", "request", "reply_format"]
}
```

Checks: input schema = task/request/reply_format only: PASS.

Our new-run builder (`buildLoopGraphRunInput` for R_SEARCH) sends `request` as JSON text with:

- `confirmed_brief` — string (same class of contract as R_TRIAGE; never an object)
- `search_phase` — search state (max resumes / round trips and the plan-first contract)
- `search_so_far` — counts of searches already tried and unique cars gathered
- `review_capacity` — capacity object
- `attempted_filters` and `tool_history` — prior search records (filters and compact counts, not raw listing tables)

The loop accepts a plain-text completion note as the search finish (no `submit_picks` required) and executes every `function_call` from one pause in parallel.
