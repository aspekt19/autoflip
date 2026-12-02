# Lemonless R_TRIAGE (created in console)

- Graph id: `gr_baeb9e1cad6b2869`
- Console URL: https://console.openserv.ai/graphs?graph=6b0fbf5de160a7cb115e418b
- Agent model: GPT-6-Luna (form default; decision unpinned -> Jev default)
- Status: Ready (generation finished, ~10 min). Never run from console.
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
