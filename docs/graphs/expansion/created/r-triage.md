# Lemonless R_TRIAGE (created in console)

- Graph id: `gr_baeb9e1cad6b2869`
- Console URL: https://console.openserv.ai/graphs?graph=6b0fbf5de160a7cb115e418b
- Agent model: GPT-6-Luna (form default; decision unpinned -> Jev default)
- Status: **Retired.** Ready (generation finished, ~10 min) but no longer the Preview id as of 2 Dec 2026. Replaced by R_TRIAGE v3 `gr_84fa137a1b8981b9`. Never run from console. Never edit or regenerate this graph.
- Screenshot: /workspace/screenshots-lemonless/graph-r_triage.png

## Node counts: 9 (+Start): 4 script, 4 agent, 1 decision. No tool steps, no pause/resume loop.
Per-node model not shown on canvas; agents inherit GPT-6-Luna, decision unpinned (Jev).
1. SCRIPT count_table_rows
2. AGENT extract_figure_roles
3. SCRIPT check_missing_figures
4. AGENT assess_review_evidence (three alternative whole-table plans a/b/c)
5. DECISION select_review_candidates
6. SCRIPT apply_review_limit (cut at sixteen; routes empty/nonempty)
7. AGENT write_empty_triage_reply (empty branch)
8. SCRIPT verify_shortlist_identifiers (nonempty branch)
9. AGENT write_triage_reply

## Generation notes
None shown (no Notes tab on this graph).

## Input schema (Run graph dialog: task string, request string, reply_format string)
```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "task": {"type": "string", "description": "Requested task name."},
    "request": {"type": "string", "description": "JSON text containing the confirmed brief and car table."},
    "reply_format": {"type": "string", "description": "Exact JSON reply format accepted by the software."}
  },
  "required": ["task", "request", "reply_format"]
}
```
Checks: input schema = task/request/reply_format only: PASS. No application tools: PASS.

## Live Resale B (run_9543f12b10c742fd9319, Preview `f1c7145`) — payload vs F_TRIAGE

The shared builder (`buildSearchTriageInput`) sent the same candidate shape as the working F_TRIAGE v1 call on Find#17 (`run_1ec6e45207c6436eb709`). Console graphs were not edited.

| | F_TRIAGE v1 (`gr_53e761a3b58dffbb`, Find#17) | R_TRIAGE v1 (`gr_baeb9e1cad6b2869`, Resale B) |
|---|---|---|
| `task` | `find_triage` | `resale_triage` |
| Request fields (io log) | `brief:object{facts,limits}`, `confirmed_brief:string:452`, `cars:array:120[object]`, `capacity`, `cars_total`, `available_checks:array:5[object]` | `brief:object{facts,limits}`, `confirmed_brief:string:423`, `cars:array:37[object]`, `capacity`, `cars_total`, `available_checks:array:5[object]` |
| `cars[].id` | VIN string (builder) | VIN string (same builder) |
| `reply_format` | JSON example only, 111 chars | JSON example only, 111 chars |
| Outer `request_size` | 31,988 chars, `cars=120` | 11,177 chars, `cars=37` |
| First script | `parse_and_count_table` (does not require `confirmed_brief` to be a string; requires `cars[].id`) | `count_table_rows` (requires string `confirmed_brief` and `cars` array with string `id`) |
| Result | HTTP 200, 12.8s, named more than 12 (code kept 12 of 120) | HTTP 200, 8 steps, 37.9s, `picks:[]`, note "No verified shortlist IDs were provided, so no cars are named." |

`count_table_rows` accepted the 37-row table: a missing or non-array `cars` or a non-string `confirmed_brief` fails that script in a few milliseconds (earlier console inspect). This run completed 8 steps. R_TRIAGE's empty path is 7 steps (`write_empty_triage_reply`); the nonempty path is 8 (`apply_review_limit` → `verify_shortlist_identifiers` → `write_triage_reply`). The note is the wording of that later path when `verified_shortlist_ids` is empty. F_TRIAGE v1 has no `verify_shortlist_identifiers` node. The candidates were in the request; the graph did not name them. Do not edit this console graph.

## Successor and retirement reason

R_TRIAGE v3 `gr_84fa137a1b8981b9` (`created/r-triage-v3.md`, prompt `r-triage-v3.txt`) is the replacement: F_TRIAGE v1-style, one pass, no `check_missing_figures` / `verify_shortlist_identifiers` scripts.

Why v1 should be retired once v3 is on Preview: on live Resale $20k / 75201 it returned HTTP 502 twice; console run `0cadc90a` failed at step 3 `check_missing_figures` (`script_error`: "One role record required per row."); a later run hung after `count_table_rows` "150 of 192 cars, chunk 1 of 2"; an earlier completed run returned `picks: []` with "No verified shortlist IDs were provided, so no cars are named." even when the request already contained the cars (Resale B, `run_9543f12b10c742fd9319`). Do not edit this console graph.

As of 2 Dec 2026, Preview `SERV_GRAPH_R_TRIAGE_ID` on branch `feat/graph-sharding-all-modes` is v3 `gr_84fa137a1b8981b9`. This v1 id is retired.
