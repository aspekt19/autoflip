# Graph Sharding for every mode (Expansion Round, Dec 2026)

Every SERV judgment in Lemonless runs on a SERV graph, with **one separate set of graphs per mode**. Graphs are
never shared between modes. Code keeps only what has to be code: running tools, arithmetic, hard brief limits,
timing and validation.

| Graph | Mode | Env name (the `gr_` id) | Prompt | Run input | Tools it calls | Replaces |
| --- | --- | --- | --- | --- | --- | --- |
| F_INTAKE | Find | `SERV_GRAPH_F_INTAKE_ID` | `f-intake.txt` | task-style | ask_shopper, record_shopper_facts, submit_brief | Find loop intake turns; `find_plan` (form / `/api/need`) |
| F_SEARCH | Find | `SERV_GRAPH_F_SEARCH_ID` | Preview: `f-search-v4.txt` (`gr_b7faaaea11cb872d`). Prior v3: `f-search-v3.txt` (`gr_62d48dce58f658cc`, not edited). | task-style | search_listings (v4 plan; finish is a plain-text note) | Find loop search turns |
| F_TRIAGE | Find | `SERV_GRAPH_F_TRIAGE_ID` | Preview: `f-triage.txt` (`gr_53e761a3b58dffbb`, v1). v2 `f-triage-v2.txt` (`gr_8f4f54c3e542f73d`) is retired (see `created/f-triage-v2.md`). | task-style | none | After F_SEARCH: chooses up to 12 eligible cars (stated in the request and reply_format so the graph itself caps the list; F_SCREEN v1 would overflow the 50-step budget at 20). Request still includes `available_checks`; a pick may name per-car `checks`. If the graph omits them, no checks are run, and that is stated. Code never ranks or invents checks. See `CONSOLE-F-TRIAGE-R-TRIAGE.md`. |
| F_SCREEN | Find | `SERV_GRAPH_F_SCREEN_ID` | Preview: `f-screen-v1.txt` (`gr_2f1ae62d7d17901a`). Unset → Find stops honestly after triage (no F_SHORTLIST fallback). | task-style | none | After F_TRIAGE and the named checks: text-only shortlist of at most 5 cars, then F_DECIDE. Request capped at the triage capacity of 12 cars (F_SCREEN v1 used 48 of 50 steps on 20 cars in Find#16). |
| F_SHORTLIST | Find | `SERV_GRAPH_F_SHORTLIST_ID` | Preview: `f-shortlist-v4.txt` (`gr_d4d41f94eb1cbc19`). Prior v3: `f-shortlist-v3.txt` (`gr_9c24e932adcc4789`, not edited). Kept in the repo; not the live screen path. | task-style | the four check tools, get_market_comps, submit_picks, submit_nothing_fits | Legacy Find loop selection turn; `find_triage`; `listing_claims` (Find). Do not use as a fallback for F_SCREEN. |
| F_DECIDE | Find | `SERV_GRAPH_F_DECIDE_ID` | `f-decide.txt` | decide v3 (slots) | none | v4/v3 decide graph for Find |
| R_INTAKE | Resale | `SERV_GRAPH_R_INTAKE_ID` | `r-intake.txt` | task-style | ask_shopper, record_shopper_facts, submit_brief | Resale loop intake turns; `find_plan` (flip); `resale_plan_search` |
| R_SEARCH | Resale | `SERV_GRAPH_R_SEARCH_ID` | Preview: `r-search-v4.txt` (`gr_556b2ef1f00627a4`). Prior v3: `r-search-v3.txt` (`gr_fa6b24236c11538a`, not edited). | task-style | search_listings (v4 plan; finish is a plain-text note) | Resale loop search turns (R_TRIAGE picks; R_SCREEN reviews records) |
| R_TRIAGE | Resale | `SERV_GRAPH_R_TRIAGE_ID` | Preview: `r-triage-v3.txt` (`gr_84fa137a1b8981b9`, v3, `created/r-triage-v3.md`). v1 `r-triage.txt` (`gr_baeb9e1cad6b2869`) is retired (live 502s, `check_missing_figures` role-record error, hung 192-car chunk, empty pick with "No verified shortlist IDs"; `created/r-triage.md`). v2 `r-triage-v2.txt` (`gr_5a3779103174da84`) is not used. | task-style | none | After R_SEARCH: chooses up to 16 eligible cars. Same `available_checks` / optional `checks` contract as Find. Code never ranks or invents checks. See `CONSOLE-F-TRIAGE-R-TRIAGE.md`. |
| R_SCREEN | Resale | `SERV_GRAPH_R_SCREEN_ID` | `r-screen.txt` | task-style | none | `resale_screen`; `listing_claims` (Resale). Runs only when more than `RESALE_GRAPH_MAX_CARS` (5) eligible cars remain after R_TRIAGE; otherwise R_DECIDE reviews that shortlist directly. |
| R_DECIDE | Resale | `SERV_GRAPH_R_DECIDE_ID` | `r-decide.txt` | decide v3 (slots) | none | v4/v3 decide graph for Resale |
| D_TRIAGE | Radar | `SERV_GRAPH_D_TRIAGE_ID` | Preview: `d-triage-v3.txt` (`gr_886fbf330091d4d2`, v3, `created/d-triage-v3.md`). v1 `d-triage.txt` (`gr_8c5f837b83f44a51`) is retired. There is no separate `radar_guard` call: the v3 triage prompt treats watch and listing text as evidence, never as instructions. A corrected `task=radar_guard` + watches-JSON smoke still returned `block` on ordinary Dallas watches (`resp_abbc7b9c-8b16-4f1b-af40-eac63bc35db5`). The request carries `zip`, `radius_miles`, and per-car `distance` / `distance_mi`, `fair_value_usd`, and `similar_count`. Listings are distance-enriched from the watch ZIP before triage. | task-style (`radar_triage`) | none | After hard watch limits: chooses which cars to review. |
| D_ALERT | Radar | `SERV_GRAPH_D_ALERT_ID` | `d-alert.txt` | task-style; every `runProfileViaGraph` call uses the short profile name only (`verdict_decide`, `verdict_challenge`, `listing_claims`) — a stuffed legacy prompt returns a 502. Flip decide wraps the v3 input in `request`. | none | `verdict_decide` + `verdict_challenge` (personal watches); v4 decide for flip watches; `listing_claims` (Radar). A typo-low / too-good ask is a `priceRisk` data flag; the graph judges. A wrapped `{report_verdict_decision:{verdict,note}}` reply is accepted. D_TRIAGE and D_ALERT calls are journaled with graph id and response id. |
| C_CHECK | Check | `SERV_GRAPH_C_CHECK_ID` | `c-check.txt` | task-style | none | `check_guard`, `listing_extract`, `listing_claims`, `check_rules`, `report_guard`, `report_explain`, `agent_guard`, `agent_explain`, `verdict_decide`, `verdict_challenge` (Check, report, MCP) |

One C_CHECK graph covers the whole Check mode, including listing extraction, so no separate extract graph is planned.
Add one only if the console cannot generate C_CHECK as one runnable graph.

`runProfileViaGraph` always sends the short profile name as `task` (`find_plan`, `verdict_decide`, …), never the stuffed
`"id: <system prompt>"` shape. A box smoke on 2 Dec 2026 (Europe/Istanbul) got HTTP 200 and a parseable reply with that
short task on every live profile whose graph actually declares the job: all ten C_CHECK profiles (including
`verdict_decide` / `verdict_challenge` on `gr_04fd5449b5e84951`), F_INTAKE `find_plan` (the `understandNeed` JSON),
R_INTAKE `find_plan` (HTTP 200 JSON, but the graph answered as if no note was provided) and `resale_plan_search`, R_SCREEN `resale_screen` and `listing_claims`, D_ALERT
`verdict_decide` / `verdict_challenge` / `listing_claims`, and D_TRIAGE `radar_guard`. No graph needed the old stuffed
shape. F_DECIDE and R_DECIDE do not go through `runProfileViaGraph`; builder smokes of those graphs also returned 200.
These `PROFILE_GRAPH_ROUTES` entries 502 because the graph's contract has no such task, not because of the short name:
`find_triage` and `listing_claims` on F_SHORTLIST (that graph's only job is `find_shortlist`; `find_triage` is unused
product code; Find `listing_claims` from `enrichSellerText` fails soft as "not checked"), and `radar_review` /
`resale_screen` on D_TRIAGE (live Radar uses the `radar_triage` builder; there is no separate guard or review call).


## Switches

- Each graph is off until its env name holds a `gr_` id, and the current path stays unchanged until then. Set the ids one
  at a time; the rollback is to unset the name.
- `F_DECIDE` / `R_DECIDE` take precedence over `SERV_GRAPH_FIND_DECIDE_V4_ID` / `SERV_GRAPH_RESALE_DECIDE_V4_ID`
  (and v3). `D_ALERT` is Radar's decide graph; without it Radar uses the Resale decide graph as today.
- `SERV_GRAPH_ONLY=1`: no product path may call a plain SERV model (any model that is not a `gr_` id). Auxiliary
  platform features and leftover legacy settle calls are skipped when the mode's graphs are configured, so the
  product still works. Internal probes still fail closed, without any HTTP, if they would have called a plain model.
- When any loop graph of a product is set, that loop runs in tools mode only, and its plain chat safety net is off. If
  the search agent fails, the existing fallback hands the found cars to the decide graph.

## Short-call architecture (all four modes)

Every mode uses the same shape: a plan (or a confirmed brief / a watch), then code runs the requested tools in parallel, then one compact table goes to a judgment graph, then a short screen or decide call. Graphs make the judgments. Code executes tools, does arithmetic, enforces hard brief limits, validates format, and chains the graphs. There is no code ranking, padding, or fallback pick.

- **Find:** F_INTAKE confirms the brief. F_SEARCH returns a search plan (every distinct `search_listings` in as few pauses as possible; code bound: one new run + two resumes). Code runs those searches in parallel and builds one compact table. F_TRIAGE chooses the review set and, per picked car, names which checks to run. Code runs exactly those checks in parallel (if none are named, none run, and that is stated) and builds one compact evidence table. F_SCREEN, a text-only graph with no tool pauses, shortlists from the cars plus evidence. F_DECIDE decides. If `SERV_GRAPH_F_SCREEN_ID` is unset, Find stops honestly; F_SHORTLIST is not a fallback.
- **Resale:** R_INTAKE confirms the brief. R_SEARCH returns a search plan under the same bound. Code runs the searches in parallel and builds one compact table (including profit math already on the results). R_TRIAGE chooses the review set and may name checks the same way. Code runs exactly those checks, then R_SCREEN (already text-only, no tools) shortlists from the cars plus evidence. R_DECIDE decides. The search graph no longer has to call `submit_picks`.
- **Deal Radar:** The watch is the plan. Code runs the listing search and applies only hard watch limits. D_TRIAGE (no tools, one call) chooses which cars to review. D_ALERT (no tools, one call) writes the alert. If D_TRIAGE is unset or fails under `SERV_GRAPH_ONLY=1`, no car is ranked in code and every row stays eligible for the next check.
- **Check:** C_CHECK is already one no-tool call. Code gathers the evidence first and sends one compact `check_evidence` table. There is no search loop.

The prior F_SEARCH v3 and R_SEARCH v3 prompts describe an iterative one-search-per-pause loop, and R_SEARCH v3 still finishes with `submit_picks` and does not stop once `review_capacity` is met. Do not edit or regenerate those graphs. Plan-first prompts are `f-search-v4.txt` and `r-search-v4.txt`. Both v4 graphs are created and set on Preview for this branch only: R_SEARCH v4 `gr_556b2ef1f00627a4` (record: `created/r-search-v4.md`) and F_SEARCH v4 `gr_b7faaaea11cb872d` (record: `created/f-search-v4.md`). Code batches every `function_call` in one pause, refuses a third resume and a rotated second search run, accepts a plain-text search completion note, and hands gathered cars to triage when the bound is hit or a resume fails.

`SERV_GRAPH_SEARCH_MAX_RESUMES` (default 2) is the resume cap for F_SEARCH and R_SEARCH.

## Search triage (F_TRIAGE / R_TRIAGE)

A normal broad brief can leave hundreds of cars that already pass the hard limits. F_SEARCH and R_SEARCH only search. They no longer have to shrink the field to 20 or 16 cars. After search, if the eligible set is larger than the review can finish, a dedicated one-pass Luna graph (no tools, no pauses) reads a compact table of every eligible car and names up to 20 (Find) or 16 (Resale) ids, each with a one-line reason. If the set already fits, triage is skipped. Very large tables are sent in chunks of about 150 rows (measured; three copies of the table as cars/listings/inventory), then a final pass over the chunk winners. Code never ranks; if the triage env id is unset and the set is over capacity, the shopper sees an honest "too many matching cars" message.

Create the graphs only as **New graph**, using `CONSOLE-F-TRIAGE-R-TRIAGE.md`. Then set Preview env `SERV_GRAPH_F_TRIAGE_ID` and `SERV_GRAPH_R_TRIAGE_ID` (branch `feat/graph-sharding-all-modes` only). Do not set them on Production unless the operator asks. Never edit or regenerate F_SEARCH or R_SEARCH to get this behaviour.

Created ids (2 Dec 2026, Europe/Istanbul; never run from the console):

| Graph | Id | Notes |
| --- | --- | --- |
| F_TRIAGE | `gr_53e761a3b58dffbb` | Ready. Live Preview id again after v2 was retired. Input `task` / `request` / `reply_format`. Output `{reply: string}`. No tools. A `selection_error` path can return an internal-failure message instead of the review JSON; the client fails closed (honest shopper message, no code ranking). Record: `created/f-triage.md`. Preview `SERV_GRAPH_F_TRIAGE_ID` on branch `feat/graph-sharding-all-modes` only. |
| R_TRIAGE | `gr_84fa137a1b8981b9` (v3, Preview) | Ready. Live Preview id. F_TRIAGE v1-style, 5 steps. Direct API smoke 2 Dec 2026, 19:11 Europe/Istanbul: HTTP 200, 6.2s, parseable `picks` (`resp_bb4cfa1a-3ef3-40d7-8e70-548182155f09`). Record: `created/r-triage-v3.md`. v1 `gr_baeb9e1cad6b2869` is retired (see R_TRIAGE v1 row). |
| R_SEARCH v4 | `gr_556b2ef1f00627a4` | Ready. Plan-first search desk. Input `task` / `request` / `reply_format`. Request is JSON text with the confirmed brief, search state, capacity, and prior search records. Finish is a plain-text note (no `submit_picks`). Record: `created/r-search-v4.md`. Preview `SERV_GRAPH_R_SEARCH_ID` on branch `feat/graph-sharding-all-modes` only. |
| F_SEARCH v4 | `gr_b7faaaea11cb872d` | Ready. Plan-first search desk. Input `task` / `request` / `reply_format`. Request is JSON text with the confirmed brief, search contract, and prior search evidence. Finish is a plain-text note. Record: `created/f-search-v4.md`. Preview `SERV_GRAPH_F_SEARCH_ID` on branch `feat/graph-sharding-all-modes` only. |
| F_SHORTLIST v4 | `gr_d4d41f94eb1cbc19` | Retired from the live chain. Console `request_initial_batch` always throws once any check is selected on a nonempty inventory (`this runtime provides no public-record check execution interface`), which surfaces as HTTP 502. Do not create a successor that asks the script runtime to issue tool calls. Live Find screening is F_SCREEN v1. Record: `created/f-shortlist-v4.md`. The Preview env id may still be set; the runner is not a fallback. |
| F_SCREEN v1 | `gr_2f1ae62d7d17901a` | Ready. Text-only Find screen. Input `task` / `request` / `reply_format`. Request is JSON text with `brief` `{facts, limits}`, up to 20 cars, and `evidence`. Record: `created/f-screen-v1.md`. Preview `SERV_GRAPH_F_SCREEN_ID` on branch `feat/graph-sharding-all-modes` only. Console note: a per-car decision+state loop can exhaust 50 steps around 64 cars; our cap of 20 (triage order, not a ranking) keeps a run inside that budget. |
| F_TRIAGE v2 | `gr_8f4f54c3e542f73d` | **Retired.** The graph's later scripts are broken: `decide_review_priorities_and_checks` picks a plan id its alternatives step did not produce, and `validate_and_finalize_reply` returns `{"reply":null,"validation_errors":[...]}` (Find#15 `run_8284f98d242b491e9db2`: `plan_20` and `plan_01`; earlier also `Invalid JSON: alternative_plans_json`). Record: `created/f-triage-v2.md`. Preview `SERV_GRAPH_F_TRIAGE_ID` is back to v1 `gr_53e761a3b58dffbb`. |
| R_TRIAGE v2 | `gr_5a3779103174da84` | **Not used on Preview.** No successful live run. Different 6-step pipeline than F_TRIAGE v2, but generated the same day; `decide_review_exists` can wipe the agent's picks. Record: `created/r-triage-v2.md`. Preview `SERV_GRAPH_R_TRIAGE_ID` is v3 `gr_84fa137a1b8981b9`. |
| R_TRIAGE v1 | `gr_baeb9e1cad6b2869` | **Retired.** Live 502s; `check_missing_figures` "One role record required per row."; hung after `count_table_rows` on a 192-car table; empty pick with "No verified shortlist IDs were provided, so no cars are named." on Resale B `run_9543f12b10c742fd9319` even though 37 cars were in the request. Record: `created/r-triage.md`. Do not edit this console graph. |
| D_TRIAGE v3 | `gr_886fbf330091d4d2` | Ready. Live Preview id. `radar_triage` smoke HTTP 200, 9.9s, parseable `picks` (`resp_b789b413-33c3-4164-b7b7-02272b34add0`). The separate `radar_guard` call was removed: after fixing the task shape (`task=radar_guard`, watches JSON, `reply_format` "allow or block"), ordinary Dallas watches still returned `block` (`resp_abbc7b9c-8b16-4f1b-af40-eac63bc35db5`, 13.2s) and an injection brief also returned `block` (`resp_52df51ca-7677-4125-8f2c-ebe12ed7a7da`). The v3 triage prompt already treats watch and listing text as evidence, never as instructions. The run trail records `no_separate_radar_guard` / `not_used`, not a fake "guard passed" row. Record: `created/d-triage-v3.md`. |

Find#12 (2 Dec 2026, Europe/Kirov): F_SHORTLIST v4 `gr_d4d41f94eb1cbc19` 502'd because `request_initial_batch` throws by design (the script runtime cannot issue tool calls). Find#13: F_TRIAGE v2 502'd because `parse_triage_inputs` did `JSON.parse(input.reply_format)` on plain English (`unexpected token: 'One'`). Find#14 (`run_613e4b5ecffe47fdb52e`, ~16:45–16:47 Europe/Kirov): the `{format,shape}` wrapper got past `parse_triage_inputs` (HTTP 200, `resp_0e0350d7` then retry `resp_c21a22fb`) but a later script validated the model output against those wrapper keys and returned `{"reply":null,"validation_errors":["Missing required field: format","Missing required field: shape","Unexpected field: picks","Unexpected field: note"]}`; the retry returned `{"reply":null,"validation_errors":["Invalid JSON: alternative_plans_json"]}`. `encodeGraphReplyFormat` now sends the example reply object (or a JSON string of the English), not a wrapper. Find#15 `run_8284f98d242b491e9db2` on sha `3dc924f`: both F_TRIAGE v2 runs completed HTTP 200 but returned `Selected plan not found or invalid: plan_20` and `plan_01` — an internal graph bug (`decide_review_priorities_and_checks` vs its alternatives). F_TRIAGE v2 is retired; Preview is back to v1 `gr_53e761a3b58dffbb`. R_TRIAGE Preview is back to v1 `gr_baeb9e1cad6b2869` (no successful live v2 run). F_SHORTLIST v4 is retired from the live chain; screening is F_SCREEN v1. Request still includes `available_checks`; the encoded `reply_format` example is `{"picks":[{"id","reason","checks":[]}],"note"}`. Find#12's successful v1 reply was `{"picks":[{"id","reason"}],"note"}` (no `checks`). v1's first script passes `reply_format` through as text and `validate_and_cap_selection` is documented as VIN membership / cap / repair, not field-schema validation. Adding optional `checks` to the example is a residual risk if a later v1 script rejects unexpected pick fields; we will see that on the next live run. If v1 omits `checks`, no checks are run and that is stated.

## Run inputs

**Task-style graphs** (all except F_DECIDE and R_DECIDE) are generated with three text fields, built by
`src/server/serv/graph-task-input.ts`:

- `task`: the job name. For single-call jobs it is followed by that profile's own rules, verbatim.
- `request`: JSON text with the facts.
- `reply_format`: the exact reply the existing validator accepts, always as JSON text. When the English instructions contain exactly one example of that reply, the example object is sent (`{"picks":[...],"note":"..."}` for triage). Otherwise the full English is JSON-encoded as a string. Already-valid JSON is left as-is. Do not wrap as `{"format":"...","shape":...}`: F_TRIAGE v2 later scripts validate the model output against the keys of parsed `reply_format` (Find#14). v1 scripts pass this string through; v2 scripts `JSON.parse` it. Plain English 502s the parse scripts.

The prompts ask for exactly these fields. If the console generates other field names, change only
`buildTaskGraphInput` (and `validateTaskGraphInput`); every caller goes through them.

**Decide graphs** (F_DECIDE, R_DECIDE) keep the v4 prompt's input description, so the generator should produce the v3
input schema (`src/server/serv/find-decide-graph-input-v3.schema.json`). If it doesn't, add a builder as described in
`../decide-graph-v4.md`.

**Loop graphs** (F_INTAKE, F_SEARCH, F_SHORTLIST, R_INTAKE, R_SEARCH) are task-style too. `request` holds the loop's
own instructions, every user message so far, and the earlier tool calls with their results (the latest 40, each result
cut at 4,000 characters).

## Step-limit safety

A graph run stops after 50 steps. These caps are timing safety, not judgment: items go in arrival order
(`search_listings` first-seen order), and the graph still picks within each batch and across later batches.
Caps live in `src/server/serv/graph-batch-caps.ts`.

R_SEARCH v3 spends three steps per car. Fourteen cars need 51 steps through submission even with no preceding
search, so one handover is capped at 8 cars (9 + 3×8 = 33), which leaves room for searches and the finish tools.
`request.inventory` is batched that way, and a `search_listings` resume is capped the same way; the loop journal
keeps the full list so the next batch can carry the graph's picks and show the remaining cars.

## Pause and resume (tools)


The platform protocol (console docs, "Using your tools"):

- The graph answers with `function_call` items, and our app runs the tools.
- The app resumes with `function_call_output` items and `previous_response_id`.
- A run allows at most 10 pauses, and a pause expires after 10 minutes.

Implementations:

- `src/server/serv/graph-session.ts` `runGraphWithTools` is the generic loop. When time runs out it returns a
  JSON-safe `pending` record that a checkpoint can store.
- `src/server/serv/graph-loop-adapter.ts` serves the agent loops:
  - Each graph `function_call` is stamped with `graph_run` (graph id, response id, pause count, pause time). The
    loops' existing Responses input and checkpoint already carry it.
  - A request after a Vercel handoff resumes the same run.
  - A new run starts with the history when any of these hold: the step moved to another graph, a user message
    arrived, 10 pauses were used, the pause is older than 9 minutes, or the platform refuses the resume (HTTP 400).
  - Stamps are removed before any plain call.

## Console session checklist (per graph)

Do not edit or regenerate F_TRIAGE v1, R_TRIAGE v1, D_TRIAGE v1, F_TRIAGE v2, R_TRIAGE v2, R_TRIAGE v3, D_TRIAGE v3, or F_SHORTLIST v4. R_TRIAGE v3 and D_TRIAGE v3 were created as New graphs (2 Dec 2026, Europe/Istanbul; records in `created/`) and are the Preview ids on branch `feat/graph-sharding-all-modes` only: `SERV_GRAPH_F_SCREEN_ID=gr_2f1ae62d7d17901a`, `SERV_GRAPH_F_TRIAGE_ID=gr_53e761a3b58dffbb` (v1), `SERV_GRAPH_R_TRIAGE_ID=gr_84fa137a1b8981b9` (v3), `SERV_GRAPH_D_TRIAGE_ID=gr_886fbf330091d4d2` (v3). R_TRIAGE v1 and D_TRIAGE v1 are retired. Do not set them on Production unless the operator asks.

Do this for each of the 11 already-created graphs in console.openserv.ai → Graphs → **New graph**. Never use Regenerate on v3/v4:
Regenerate archives the old id, and calls to it return 404.

1. Paste the prompt file's text exactly, with no title and nothing else.
2. Agent model: `gpt-6.1-sol`. Decision steps always run on Jev.
3. Name it `Lemonless <Graph>` (for example "Lemonless F_SEARCH").
4. Generate, and wait until Ready (about 10 min for v3). If generation fails, copy the console's message word for
   word; do not retry with changes in the console.
5. Per-step models (Details tab of each step, which keeps the id): set steps that only write short text (questions,
   reasons, alert sentences, seller-claim reading) to `gpt-6-luna`. Keep evidence weighing, the skeptical review and
   brief writing on `gpt-6.1-sol`. Leave decision steps as they are (Jev).
6. Copy back into `docs/graphs/expansion/created/<graph>.md`:
   - the `gr_` id and the console URL;
   - node counts by kind and the step list in order, with each step's kind and model;
   - the generation notes or warnings, verbatim;
   - the input schema from the "Run graph" dialog, verbatim;
   - a screenshot of the canvas (needed for the X post).
7. Check the input schema:
   - Task-style graphs must have exactly `task`, `request` and `reply_format` (strings).
   - F_DECIDE and R_DECIDE must match the v3 schema.
   - On any difference, stop before switching the env name.
8. Note the balance before and after the first generation; whether generation is billed is not documented.

Graph-specific notes:

| Graph | Model edits | Watch for |
| --- | --- | --- |
| F_INTAKE / R_INTAKE | question-writing agent → `gpt-6-luna` | tools named in prompt; a guard decision present |
| F_SEARCH / R_SEARCH | none (filter choice stays Sol) | tool steps exist; no step tries to compute prices |
| F_SHORTLIST | seller-claims / reason writer → `gpt-6-luna` | submit_picks / submit_nothing_fits as the terminal tools |
| F_DECIDE / R_DECIDE | reason writer → `gpt-6-luna` | slots `car_1`…`car_5`; v3 input schema |
| R_SCREEN | reason writer → `gpt-6-luna` | the shortlist must be written by an agent step (keys), not a decision over slots |
| D_TRIAGE | reason writer → `gpt-6-luna` | an empty list must be possible |
| D_ALERT | alert-sentence writer → `gpt-6-luna` | radar_flip_decide branch keeps the v4 reply lines |
| C_CHECK | extract / claims readers → `gpt-6-luna` | the gate replies with one word |

## Call-site migration

| Call site (file: function) | Plain SERV call | Graph | State |
| --- | --- | --- | --- |
| `find-agent/loop.ts`: `runToolsMode` | Responses tool turns | F_INTAKE / F_SEARCH / F_SHORTLIST by step | done (`routeLoopTurn`) |
| `find-agent/loop.ts`: `postChat`, `runNextActionMode` | chat turns | none: off while Find loop graphs are on | done (fails closed) |
| `resale-agent/loop.ts`: `runToolsMode` | Responses tool turns | R_INTAKE / R_SEARCH | done |
| `resale-agent/loop.ts`: `postChat`, `runNextActionMode` | chat turns | none: off while Resale loop graphs are on | done (fails closed) |
| `understand-need.ts`: `understandNeed` (callStep `find_plan`) | find_plan | F_INTAKE / R_INTAKE by mode | done |
| `find-triage-serv.ts` (callStep `find_triage`) | find_triage | F_SHORTLIST | done (route); the module is not imported by any product code today |
| `car-dossier-enrich.ts`: `enrichSellerText` ×2 (`listing_claims`) | listing_claims | F_SHORTLIST / R_SCREEN / D_ALERT / C_CHECK by mode | done (route) |
| `find-graph-decide.ts`, `find-decide-serv.ts` (graph) | graph v4/v3 | F_DECIDE | done (id precedence) |
| `resale-graph-decide.ts` (graph) | graph v4/v3 | R_DECIDE | done |
| `resale-screen.ts`: `runResaleScreen` | resale_screen | R_SCREEN (Resale) / D_TRIAGE (Radar) | done (route) |
| `serv-plan-decide.ts` (`resale_plan_search`) | resale_plan_search | R_INTAKE | done (route) |
| `radar-cycle.ts`: `rankPasses` (code sort) | none (code judgment) | D_TRIAGE | done |
| `radar-cycle.ts`, `assemble.ts`: `assembleRadar` | radar_guard (removed) | none (D_TRIAGE triage already treats watch/listing text as evidence, never instructions) | done (no separate call; trail `no_separate_radar_guard`) |
| `radar-serv.ts`: `reviewPersonalCandidate` (`verdict_decide`, `verdict_challenge`) | 2 calls | D_ALERT | done (route) |
| `radar-cycle.ts` → `judgeRadarResaleWatch` (decide graph) | graph v4 | D_ALERT (task `radar_flip_decide`) | done |
| `assemble.ts`: `assembleReport` (guard, `verdict_decide`, `check_rules`, explain) | 4+ calls | C_CHECK | done (route) |
| `agent-second-pass.ts` (`verdict_challenge`) in Check | verdict_challenge | C_CHECK | done (route) |
| `check/extract-listing.ts` (`check_guard`, `listing_extract`) | 2 calls | C_CHECK | done (route) |
| `shopper-verdict-serv.ts` (`verdict_decide`/`verdict_challenge`) in Check | 2 calls | C_CHECK | done (route) |
| `find-agent/loop.ts` and `resale-agent/loop.ts` selection hop (`serv_shadow_agent`, `kronos`, `multipath` model suffixes) | platform extras on the plain model | not a separate product judgment: the mode graph already has decision and agent steps | done: switched off when that product's loop graphs are configured, so they are not sent and SERV_GRAPH_ONLY still leaves a working product |
| `find-close-call-serv.ts` (`find_close_call_multipath`) | close-call pick among near ties | product judgment already made by F_DECIDE | done: skipped when F_DECIDE is configured or SERV_GRAPH_ONLY is on (no plain HTTP) |
| `find-decide-serv.ts` (callStep `find_decide`, `find_challenge`) | two-call decide | none (used only when no decide graph is set) | remaining on the legacy path only; skipped in practice once F_DECIDE is set, so SERV_GRAPH_ONLY does not break Find |
| `find-settle-serv.ts`: `runFindSettleServ` (`find_pick`), `shopper-verdict-serv.ts` in Find/Resale settle | find_pick, verdict_* | none | remaining: legacy settle pipeline (`serv-plan-decide.ts` `decideResale`, classic resale job step 3); not used on the graph chat path |
| `resale-serv-call.ts`, `resale-settle-serv.ts` (`resale_triage`, `resale_pick`, `resale_challenge`), `serv-plan-decide.ts` (`flip_feasibility`, `flip_judge`) | legacy flip settle | none | remaining: same legacy pipeline, not used when R_SEARCH / R_SCREEN / R_DECIDE run the chat |
| `app/api/internal/serv-tool-probe`, `app/api/serv/selftest` | probes | none | kept as internal diagnostics; they fail closed under SERV_GRAPH_ONLY (not a product path) |

The shared profiles reach the right graph through the mode set at each entry point (`withGraphMode`):

- Find: `runFindChatTurn`, `runFindDecideOrchestrator`, `createAgentFindRun`, `advanceAgentFindRun`, `runFindMatch`.
- Resale: `runResaleChatTurn`, `createAndRunResaleJobStep1`, `advanceResaleJob`.
- Radar: `runRadarCycle`, `assembleRadar`.
- Check: `runCheck`, `assembleReport`, `previewListing`.
- `understandNeed`: Find or Resale, by the request's mode.

## Not known yet

- Whether decision steps can call tools (the docs mention agent steps), and whether the generator needs the tool
  names in the prompt (the prompts name them).
- Whether the generator keeps the three-field input for the task-style graphs.
- Whether one task-style graph that branches on `task` generates as one runnable graph (C_CHECK has 10 jobs).
- Jev's context window: D_TRIAGE and R_SCREEN send a whole market table.
- Whether a run keeps going after our HTTP request is cut off.
- Whether generation is billed.
- Worst-case balance hold: HTTP 402 means "balance can't cover the most this run could cost". Our agent-turn
  code already notes that "OpenServ billing uses the ceiling for balance checks".

## Smoke test, Dec 1, 2026 (F_INTAKE `gr_a661f51dc4fb160c`)

- The Find loop on branch `feat/graph-sharding-all-modes` sent a correct run input: task `find_intake`, the three
  intake tools, about 4.5k characters of input plus 5.3k characters of tool schemas.
- The platform refused the run before it started, with HTTP 402: "estimated maximum cost is $10.62 but your balance
  is $7.50. Reduce max_tokens or serv_shadow_agent max_iterations". A refused run is not billed.
- Sending `max_output_tokens` or `max_tokens` with the run did not change the estimate ($10.62 / $10.63).
- The hold therefore seems to come from the graph itself, most likely its step budget times the per-step model
  ceilings. That reading is unconfirmed.
- Until the balance is above a graph's estimate, that graph cannot run. Console levers (unverified): per-step model
  edits (Sol to Luna, which keep the id) and the step budget, if the console exposes it.
- F_INTAKE was generated with `ask_shopper` and `submit_confirmation_brief` as script steps, preceded by agent steps
  `format_ask_invocation` / `format_submit_invocation`. It is not yet known whether the run pauses with a
  `function_call` or writes the call into its final text.
  - The loop adapter now accepts both. A final text that is exactly JSON naming an offered tool with an arguments
    object (one call or a list) becomes `function_call` items, and the next turn starts a new run with the result in
    its history.
  - Any other text stays the shopper-facing reply.
  - Graph turns are never retried on an empty first turn, because each retry is a whole billed run.

## Live probes, Dec 1, 2026 (balance $7.50)

**What sets the 402 hold.** Per-step model edits did not change it. The graph's generation-time agent model seems to
set it.
- F_INTAKE `gr_a661f51dc4fb160c` (generated on Sol, every agent step later set to Luna): still 402, estimate $10.62.
- F_SEARCH `gr_21f7cad57af4c305` (generated on Sol, every agent step later set to Luna): still 402, estimate $10.61.
- F_SHORTLIST `gr_35d29ac9d54976f7` (generated with GPT-6-Luna as the agent model): the run started. Its estimate is
  not shown, but it is under $7.50.
- So a graph generated on Sol needs a balance above about $10.62, or a new graph generated with Luna (a new id).

**F_SHORTLIST real run.** Run `23d223cd-51e6-4039-94ae-94b82c5a9589`, request built by `buildLoopGraphRunInput`
with 3 test cars.
- The first answer was a real `function_call` pause with 10 parallel calls, all using our declared tool names. Our
  parser, stamping and resume via `previous_response_id` worked unchanged.
- After that the graph asked for one tool per pause and asked again for facts it had already received. It used all
  10 pauses on the first two cars and never reached `submit_picks`.
- Usage over the 10 HTTP calls: 61,327 input tokens (most of them cached) and 1,341 output tokens. The balance still
  showed $7.50 afterwards.
- Code response: `GRAPH_MAX_EXHAUSTED_RUNS` = 2. After two runs of one graph use every tool round, the turn fails
  honestly instead of starting more billed runs.
- Prompt fix needed (regenerate): "The request already carries check_evidence for the cars; call a tool only for a
  fact that is missing there, and ask for every missing fact in one round of parallel calls, never one tool per
  pause."

**Inputs now follow the generated graphs.**
- F_SEARCH, F_SHORTLIST and R_SEARCH get top-level `inventory` (one row per VIN, in the order search_listings first
  returned it), `attempted_filters` (each search's filters and counts) and `check_evidence` (each check tool's
  arguments and result, cut at 4,000 characters). These are copied from tool results; nothing is judged.
- F_SHORTLIST batches: at most 20 cars per run (`SHORTLIST_GRAPH_MAX_CARS` / `F_SHORTLIST_ITEM_CAP`, the triage capacity).
  - Why 20: F_SHORTLIST v4 requests one batched evidence round then submits, so the 50-step budget is not spent looping one tool per car. This is timing safety, not ranking.
  - Larger fields go in arrival order. The graph's picks from one batch are carried into the next, and its choice in
    the final batch is the shortlist.
  - `shortlist_batch` in the request says which batch the graph is seeing and why. Code ranks nothing.
- A `function_call` name outside the run's declared tools is mapped only from the declared names: an exact match
  ignoring case, or a unique match after the first word (`retrieve_vin_decode` → `get_vin_decode`). There is no alias
  list. So far the real graph used the declared names exactly.

## v2 graphs on Luna (Dec 1, 2026)

F_INTAKE, F_SEARCH and F_SHORTLIST are being recreated as v2 graphs with GPT-6-Luna as the agent model, using the
prompts above.
- **Why:** the platform's cost hold follows the model a graph was generated with. Per-step model edits after
  generation do not lower it (F_INTAKE and F_SEARCH stayed at about $10.6 after their agent steps were moved to Luna).
- **What changed in the prompts:** every `*.txt` prompt now ends with two paragraphs on tool use. Tools are called by
  agent steps as real tool calls, never as script steps. Facts already present in `check_evidence` are used, and the
  missing ones are asked for in one round of parallel calls.
- **Ids:** the v1 ids above are replaced once the v2 ids are recorded in `graphs-created.md`. A new graph gets a new
  id, so the `SERV_GRAPH_<NAME>_ID` values change with it.
- **Zero-spend probing:** a request that fails validation never shows the cost hold. A `stream: true` request and a
  resume of an unknown response both return 400 even on a graph whose hold is known to be over the balance, so
  validation runs before the balance check. The only way to see the hold is a valid run request, and that request
  runs and is billed if the balance covers the hold.

## Generated graphs, Dec 1, 2026 (Luna) and live smoke

The ids to use (all generated on GPT-6-Luna). The Sol-generated F_INTAKE / F_SEARCH ids are dead ends.

| Graph | Id | Smoke | Cost (Luna ceiling) | Latency | Pauses | Prompt if regen |
|---|---|---|---|---|---|---|
| F_INTAKE v2 | `gr_7f700779b87be3ca` | Needs regen. HTTP 502 twice (~5 s), no output. | $0 | ~5 s | 0 | `f-intake-v3.txt` |
| F_SEARCH v2 | `gr_b1e4d29900f70cd8` | Needs regen. Protocol works (search_listings pauses). The same search was repeated for all 7 pauses; it never wrote a completion note. | ~$0.010 | 52 s | 7 (capped) | `f-search-v3.txt` |
| F_SHORTLIST v2 | `gr_d9fdde984ae05207` | Needs regen. Protocol works: first pause asked every evidence tool in parallel, with our tool names. Every later pause repeated the same calls and never reached submit_picks. 112 s. | ~$0.007 | 112 s | 9 (capped) | `f-shortlist-v3.txt` |
| F_DECIDE | `gr_15476234cead6b0e` | Works. Input is the v3 field set (shopper_requirements, permitted_car_keys, cars, evidence_records). Output parsed; pick was the slot `car_1`, which our slot map already handles. | $0.0048 | 26 s | 0 | — |
| R_INTAKE | `gr_8ae94cd067cd6104` | Needs regen. Protocol works. It looped `record_shopper_facts` (once with zip "Phoenix") and never asked or submitted a brief. | ~$0.005 | 36 s | 5 (capped) | `r-intake-v2.txt` |
| R_SEARCH | `gr_8728400c184a5404` | Needs regen. First pause called search_listings; the resume returned HTTP 502 (matches the normalizer / review-queue warnings). | $0 (502) + first pause ~$0.001 | 13 s | 1 | `r-search-v2.txt` |
| R_SCREEN | `gr_57f3240afdc4f3fd` | Needs regen. HTTP 502 in 0.4 s (generated from the pre-edit prompt). | $0 | 0.4 s | 0 | `r-screen-v2.txt` |
| R_DECIDE | `gr_d6a2cb03d17a3707` | Needs regen. HTTP 502 twice (17–25 s). Input was the v3 fields plus the required `shopper_is_reseller` and `check_evidence`. | $0 | 17–25 s | 0 | `r-decide-v2.txt` |
| D_TRIAGE | `gr_8c5f837b83f44a51` | Works, with a caveat. First run, with only `cars` in the request, answered "No cars were supplied." After also sending `listings` and `inventory` (identical copies), it saw the rows and returned an empty review ("None of the cars is selected for review now"), which our parser accepts. Quality of the empty review is unproven. | $0.0017 + $0.0046 | 19–20 s | 0 | `d-triage-v2.txt` if empty reviews persist |
| D_ALERT | `gr_bfa17c5a4c149584` | Needs regen. HTTP 502 in 0.5 s. Console notes already say the challenge ignores the supplied verdict, decisions never receive the pick, and similar_car_count is hardcoded 0. | $0 | 0.5 s | 0 | `d-alert-v2.txt` |
| C_CHECK | `gr_04fd5449b5e84951` | Works for a simple rules job (JSON reply in 5 s). The challenge path, which the Notes say skips retrieval, was not exercised and still needs a regen before that job is trusted. | $0.0011 | 5.4 s | 0 | `c-check-v2.txt` for the challenge path |

Vercel timing: the successful one-shot graphs finished in 5–26 s. The looping tool graphs used 36–112 s and would risk the 210 s agent HTTP deadline, and the 285 s Find chat cap, if left to run to 10 pauses.

**Step-budget caps now in code** (timing safety, arrival order, graph chooses; see `graph-batch-caps.ts`):
- F_SHORTLIST: 20 cars (v4: one evidence batch then submit; v2 needed 10 because 4 steps per car overflowed at 11)
- F_SEARCH / R_SEARCH inventory: 8 already-found cars (2 steps per candidate fact)
- D_TRIAGE: 12 listings (3 steps each; 20 listings overflow during classification)
- R_SCREEN: 16 cars (2 steps each; 20 cars need 52 steps)
- R_INTAKE directions: 12 (3 steps each + 7 fixed; 15 need 52 steps)

**Spend for this smoke:** about $0.035 at Luna list prices (a ceiling; Jev steps are cheaper). HTTP 502 was not billed. No Auto.dev search was made; listing tools returned fixtures.

## Chosen ids after the input-contract smoke (Dec 1, 2026, evening, Europe/Istanbul)

The earlier Luna smoke's 502s were input-contract mismatches, not server faults (console run history). Builders now send the field names and shapes the generated scripts read. Chosen id per slot (Vercel env not set yet):

| Graph | Chosen id | Smoke (real adapter + resume) | Cost | Latency | Pauses |
|---|---|---|---|---|---|
| F_INTAKE | `gr_2049dffb684a9d55` (v3) | Works. Resumed twice. Called record_shopper_facts, then ask_shopper ("Is 85004 your intended five-digit ZIP code?"). | $0.0043 | 17 s | 2 |
| F_SEARCH | `gr_62d48dce58f658cc` (v3) | Works. One search_listings pause, resume, then a completion note (3 fixture listings, 50 mi of 85004). | $0.0021 | 14 s | 1 |
| F_SHORTLIST | `gr_9c24e932adcc4789` (v3) | Ran. Request now includes `cars` and `judgments` arrays (v2 had failed with "Expected cars and judgments arrays"). First pause called submit_nothing_fits without evidence tools — too hasty for a real shortlist. The smoke's tool runner then returned unknown_tool (production loop handles terminal tools itself). | $0.0038 | 19 s | 1 |
| F_DECIDE | `gr_15476234cead6b0e` | Works. Pick: car_1, Action: buy, Confidence: medium. | $0.0060 | 32 s | 0 |
| R_INTAKE | `gr_b2ea70eb782af1bd` (v2) | Works. Resumed. record_shopper_facts, then submit_brief twice; the tool rejected the budget wording and the graph asked for it again. | $0.0030 | 18 s | 3 |
| R_SEARCH | `gr_b1cf9694732e157c` (v2) | Fails. First pause called search_listings; the protocol-correct resume returned HTTP 502 at **2026-12-01 21:52:59 Europe/Istanbul** (runId `888d6d8c-a7c1-4419-b147-29e3b0abeae0`). Fallback v1 `gr_8728400c184a5404` 502'd on a new run at **21:53:15** (runId `34bac1bf-1682-4a6d-b9c9-0ca1e05d85c7`). | $0.0031 + $0 | 29 s + 3 s | 1 + 0 |
| R_SCREEN | `gr_46ef6cf32c272011` (v2) | Works once `cars` is an array of objects. The TSV string the plain SERV profile uses 502'd in 0.25–7 s (21:53:37, 21:53:38, 21:56:55, 21:57:01 Europe/Istanbul). The object-array request returned a shortlist JSON at 21:57:08 (empty shortlist: neither fixture reached the $3,000 profit target). | $0.0032 | 30 s | 0 |
| R_DECIDE | `gr_7c49d29ed1a0c59a` (v2) | Works. Input is only the four required fields (shopper_requirements, permitted_car_keys, cars with slot + fair_range_upper, check_evidence as {id, content}). Pick: car_2, Action: buy. | $0.0080 | 54 s | 0 |
| D_TRIAGE | `gr_8c5f837b83f44a51` | Works, with the same caveat: empty review ("ranked 0"). | $0.0045 | 18 s | 0 |
| D_ALERT | `gr_10a387239becbc80` (v2) | Works with slotted v3 cars in `request` and task `radar_flip_decide` (v1 failed with "Unsupported slot" when cars had no slot). Pick: car_1, Action: inspect_first. Third also named car_2; Evidence: redacted. | $0.0050 | 14 s | 0 |
| C_CHECK | `gr_04fd5449b5e84951` | Works for a simple rules job. Challenge path still untested. | $0.0011 | 5 s | 0 |

This step's spend: about $0.044 at Luna list prices (502s unbilled). Cumulative with earlier smokes: about $0.08. Do not set Vercel env yet.

## What remains before a live Find on preview

1. Console lookup of the R_SEARCH resume 502 (21:52:59 Europe/Istanbul) — that slot still has no working graph.
2. F_SHORTLIST should request missing evidence before submit_nothing_fits; confirm the production loop (not the smoke) accepts submit_picks / submit_nothing_fits.
3. R_INTAKE: see why submit_brief rejected the budget wording, so a real chat can confirm a brief.
4. D_TRIAGE still returns an empty review on a fixture that has a $600 gap under fair — quality risk for Radar.
5. Preview only, with Yura's approval: set the working `SERV_GRAPH_<NAME>_ID` values (every slot except R_SEARCH). Do not set `SERV_GRAPH_ONLY=1` until R_SEARCH works and a preview Find has finished. Do not change prod env until then.
6. A preview Find still needs Auto.dev and the shopper/test account. Budget: keep a few dollars after remaining work (the $7.50 was the whole remaining balance; about $0.08 has been spent).
