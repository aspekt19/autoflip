# Lemonless F_TRIAGE v2 (created in console)

- Graph id: `gr_8f4f54c3e542f73d`
- Console URL: https://console.openserv.ai/graphs?graph=6b101509e160a7cb115e4398
- Prompt file: `docs/graphs/expansion/f-triage-v2.txt`
- Model: GPT-6-Luna
- Status: **Retired from the live Preview chain.** Never run from the console. Never edit or regenerate this graph.
- Preview env (branch `feat/graph-sharding-all-modes` only, not Production) is back to v1 `SERV_GRAPH_F_TRIAGE_ID=gr_53e761a3b58dffbb`. This v2 id is not set on Production.

## Why it was retired (2 Dec 2026, Europe/Kirov)

The graph itself is broken. After our request/reply_format were accepted, a later script (`validate_and_finalize_reply`) still returned `reply: null` with `validation_errors`. Its decision step (`decide_review_priorities_and_checks`) picks a plan id that its own alternatives step did not produce.

- Find#15 `run_8284f98d242b491e9db2` on sha `3dc924f`: both completed runs failed this way.
  - `resp_3043f13b-8b51-4337-9e60-d432714275f8` (trail_3): `{"reply":null,"validation_errors":["Selected plan not found or invalid: plan_20"]}`
  - `resp_32fb7b19-1330-4d93-a31b-24d7e77c7091` (trail_4): `{"reply":null,"validation_errors":["Selected plan not found or invalid: plan_01"]}`
- Find#14 `run_613e4b5ecffe47fdb52e` retry `resp_c21a22fb-a842-4494-83dc-abb399442bad`: `{"reply":null,"validation_errors":["Invalid JSON: alternative_plans_json"]}`
- Find#13 / earlier: `parse_triage_inputs` 502'd on plain-English `reply_format` (`unexpected token: 'One'`). That part was fixed on our side; these later failures are inside the graph.

Do not create a successor that uses the same plan/alternatives decision + `validate_and_finalize_reply` pattern. Live Find triage is v1 `gr_53e761a3b58dffbb`, which returned `{picks:[{id,reason}],note}` on Find#12 (`resp_d01f8f0d-a386-4f0d-8d57-2b4f98f5f943`).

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
