# Lemonless F_SEARCH v4 (created in console)

- Graph id: `gr_b7faaaea11cb872d`
- Console URL: https://console.openserv.ai/graphs?graph=6b0fe84ae160a7cb115e42e3
- Prompt file: `docs/graphs/expansion/f-search-v4.txt`
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_F_SEARCH_ID=gr_b7faaaea11cb872d`. Previous Preview value was `gr_62d48dce58f658cc` (v3).

## Nodes: 7

Plan-first search desk. A decision either runs a search batch and returns to the allowance check, or finishes with a summary note.

1. `interpret_search_evidence`
2. `check_search_allowance` (script)
3. `prepare_search_candidates`
4. `check_exact_search_repetition` (script)
5. `decide_search_or_finish` (decision: search → `execute_search_batch` → back to `check_search_allowance` | finish → `write_search_summary`)

## Input schema (Run graph dialog: task string, request string, reply_format string)

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "task": {"type": "string"},
    "request": {"type": "string", "description": "JSON text containing the confirmed brief, search contract, and prior search evidence."},
    "reply_format": {"type": "string"}
  },
  "required": ["task", "request", "reply_format"]
}
```

Checks: input schema = task/request/reply_format only: PASS.

Our new-run builder (`buildLoopGraphRunInput` for F_SEARCH) sends `request` as JSON text with:

- `confirmed_brief` — string (same class of contract as R_TRIAGE; never an object)
- `search_phase` — search contract (max resumes / round trips and the plan-first contract; this is also the allowance the code enforces)
- `search_so_far` — counts of searches already tried and unique cars gathered
- `attempted_filters` and `tool_history` — prior search evidence (filters and compact counts, not raw listing tables)

The loop accepts a plain-text completion note as the search finish and executes every `function_call` from one pause in parallel.
