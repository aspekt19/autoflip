# Console: create F_TRIAGE and R_TRIAGE (computerUse)

These are two **new** graphs. Do **not** open, edit, archive, delete, or click **Regenerate** on any existing graph (F_INTAKE, F_SEARCH, F_SHORTLIST, F_DECIDE, R_INTAKE, R_SEARCH, R_SCREEN, R_DECIDE, D_TRIAGE, D_ALERT, C_CHECK, or any earlier id). Regenerate archives the old id and later calls 404.

Work in [console.openserv.ai](https://console.openserv.ai) → **Graphs** → **New graph**. Create F_TRIAGE first, then R_TRIAGE, one at a time. After each graph, write down what you see before starting the next. If generation fails, copy the console message word for word and stop; do not retry with a changed prompt in the console.

## Shared settings

- **Agent model:** `gpt-6-luna` (Luna) for the whole graph, including generation if the form asks for a model up front. This desk is one pass over a table and a short JSON reply, not a tool-using search.
- **Decision steps:** leave as the console default (Jev) if the form requires a decision model; do not invent another model.
- **Tools:** none. If the generator adds tool steps or a pause-and-resume loop, record that in the notes and **do not** switch the env name on; tell the operator. The client sends no tools and expects one structured reply.
- **Input schema** must be exactly the three task-style strings: `task`, `request`, `reply_format`. If the Run-graph dialog shows any other field names, stop before switching the env name.
- Never run the graph from the console.

## F_TRIAGE

1. Graphs → **New graph**.
2. Name it exactly: `Lemonless F_TRIAGE`.
3. Open the prompt file `docs/graphs/expansion/f-triage.txt` on disk. Copy its **entire** text. Paste it into the prompt box with no title, no heading, and nothing added or removed (including the last line).
4. Set the agent model to `gpt-6-luna`.
5. Generate, and wait until the graph is **Ready**. Do not refresh into a different graph, and do not click Regenerate.
6. Record, in `docs/graphs/expansion/created/f-triage.md` (create that folder file; do not invent an id if generation did not finish):
   - the `gr_` id and the console URL;
   - node counts by kind and the step list in order, with each step's kind and model;
   - any generation notes or warnings, verbatim;
   - the input schema from the "Run graph" dialog, verbatim;
   - a screenshot of the canvas.
7. Confirm the input schema is only `task`, `request`, `reply_format` (strings), and that there are no application tools. If either check fails, leave `SERV_GRAPH_F_TRIAGE_ID` unset and stop.
8. If the checks pass, the env name to set later (Preview only, never Production, unless the operator says otherwise) is `SERV_GRAPH_F_TRIAGE_ID` = the new `gr_` id. Do not create or change GitHub secrets from this note; give the id to the operator.

## R_TRIAGE

Repeat the same steps with:

- Name: `Lemonless R_TRIAGE`
- Prompt file: `docs/graphs/expansion/r-triage.txt` (entire text, nothing else)
- Record file: `docs/graphs/expansion/created/r-triage.md`
- Env name: `SERV_GRAPH_R_TRIAGE_ID`

Do not edit F_TRIAGE after it is Ready in order to make R_TRIAGE. Always **New graph**.

## What this graph is for (so you can spot a bad generation)

The client will send a confirmed brief and a compact table of cars that already passed hard limits (up to about 150 rows per call; a later call may send only the winners of earlier chunks). The graph must answer once, with no tool pause, as JSON: a list of at most 12 (Find) or 16 (Resale) car ids from that table, a one-line reason each, and a short note on what it prioritised. It must not search, must not compute prices, and must not invent ids.
