# Lemonless R_TRIAGE v2 (created in console)

- Graph id: `gr_5a3779103174da84`
- Console URL: https://console.openserv.ai/graphs?graph=6b101519e160a7cb115e4399
- Prompt file: `docs/graphs/expansion/r-triage-v2.txt`
- Model: GPT-6-Luna
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_R_TRIAGE_ID=gr_5a3779103174da84`. Previous Preview value was `gr_baeb9e1cad6b2869` (v1; not edited).

## Nodes

One-pass Resale triage desk. No tools, no pauses. Input schema is task / request / reply_format only (inferred).

Steps (6), linear: `prepare_table_facts` (script) → `triage_table_in_one_pass` (agent) → `decide_review_exists` (decision) → `interpret_reply_layout` (agent) → `verify_reply_structure` (script) → `enforce_selection_cap` (script).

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

The request includes the confirmed brief (as a string, plus the structured `brief` object), the `cars` table, and `available_checks`. The reply is `{picks:[{id,reason,checks}],note}`. Code runs exactly the named checks and invents none. An empty picks list is the graph's judgment: the shopper is told that the picking graph kept no cars, and the screen graph is not asked to invent a shortlist.

## Console note (do not edit the graph)

`decide_review_exists` reassesses the table after the agent has already chosen, and `enforce_selection_cap` deletes every pick when that decision is false. That second judgment can wipe the agent's list. It is still a graph judgment. Our code reports an empty triage honestly as the graph's result and does not replace it with a code ranking or a screen call.
