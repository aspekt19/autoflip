# Lemonless F_TRIAGE v2 (created in console)

- Graph id: `gr_8f4f54c3e542f73d`
- Console URL: https://console.openserv.ai/graphs?graph=6b101509e160a7cb115e4398
- Prompt file: `docs/graphs/expansion/f-triage-v2.txt`
- Model: GPT-6-Luna
- Status: Ready. Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production): `SERV_GRAPH_F_TRIAGE_ID=gr_8f4f54c3e542f73d`. Previous Preview value was `gr_53e761a3b58dffbb` (v1; not edited).

## Nodes

One-pass Find triage desk. No tools, no pauses. Input schema is task / request / reply_format only (inferred).

Steps (5), linear: `parse_triage_inputs` (script) → `assess_table_and_check_evidence` (agent) → `decide_review_priorities_and_checks` (decision) → `write_triage_reply` (agent) → `validate_and_finalize_reply` (script).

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

The request includes the confirmed brief, the `cars` table, and `available_checks` (the public-record tools with one-line descriptions). The reply is `{picks:[{id,reason,checks}],note}`. `checks` is an array of names from `available_checks` for that car; empty or omitted means no checks are run for that car. Code runs exactly the named checks and invents none. An empty picks list means no car deserves a review; the shopper is told that this was the triage graph's result, and F_SCREEN is not called.

## Console notes

None (no Notes tab shown).
