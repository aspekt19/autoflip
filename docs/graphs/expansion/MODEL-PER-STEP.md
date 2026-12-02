# Right model for each step: new graph versions (plan, 2 Dec 2026)

Status: **created and smoke-tested 3 Dec 2026.** R_SCREEN v3 Luna `gr_d2eddafaa82bf024` is the live `SERV_GRAPH_R_SCREEN_ID` (code enforces a confirmed `profit_target_usd` as a hard limit on the shortlist; see `created/model-per-step-smoke.md`). The other eight graphs are not wired. The nine graphs exist. The console operator creates each graph with **New graph**; existing
graphs are never opened for editing, regenerated, archived, run or "doctored".

## Why

The console screenshots (2 Dec 2026) show every agent step in every live graph on the graph default, GPT-6-Luna
("Platform default"). Decision steps run on Jev, which the console fixes for decisions. The prompts already say which
work needs a large model (weighing a whole table) and which a small one (short reasons, questions, claim reading), but
generation ignored it and set one model for the whole graph. The console docs say a step's **Details** tab sets its
model and reasoning effort without regenerating. Our rule forbids changing existing graphs, so the pins go on new
versions.

Note for Yura: pinning in place on the existing graphs keeps their ids and needs no code or env change. It is the
console's own feature, but our rule ("never edit existing graphs") forbids it. If that rule is relaxed for model pins
only, the table below can be applied in place instead, with no new ids and no re-smoke of contracts.

## Model rule by step role

| Step role (generated names vary) | Model | Effort |
| --- | --- | --- |
| Reads a whole table or evidence set and chooses cars, a pick, a verdict or an action (e.g. `assess_table_evidence`, screening, review, challenge) | `GPT-6.1 Sol` | medium |
| Writes the reply, short reasons, an alert sentence, or a shopper question; reads seller claims | `GPT-6-Luna` | low |
| Plans a search or calls our tools in a loop (intake, search) | `GPT-6-Luna` | low (tool calls, no table weighing) |
| Decision steps | Jev (console fixed) | — |
| Script steps | none | — |

## What to create (priority order)

Each row: Graphs → **New graph** → name → paste the **entire** prompt file → generate on `gpt-6-luna` → when Ready,
open each agent step's **Details** and pin the model by the rule above → record in `created/<file>.md` (id, URL, steps
with kind and pinned model, generation notes verbatim, input schema, canvas screenshot). Never run from the console.

| # | Name | Prompt file | Replaces (live id) | Why now | Env name |
| --- | --- | --- | --- | --- | --- |
| 1 | `Lemonless R_SCREEN v3` | `r-screen-v3.txt` (new) | `gr_46ef6cf32c272011` (v2) | Live Resale `run_81d82c7cb1374d3e8ebd`: v2 answered `shortlist: []` (resp_5ac1b7c0, 2026-12-02 20:10:11Z) citing an internal "required count of 1" validator and a profit-target check with no target; one of four direct smokes later returned the literal text `redacted`; another kept 1 of 8 cars saying "the target check is false". v2's prompt also told it to call tools while saying it calls none. | `SERV_GRAPH_R_SCREEN_ID` |
| 2 | `Lemonless R_TRIAGE v4` | `r-triage-v3.txt` (unchanged) | `gr_84fa137a1b8981b9` | Whole-table selection on Luna. Live triage worked (picked 8 of 56, resp_1fb4e6bc), so only the model pin changes. | `SERV_GRAPH_R_TRIAGE_ID` |
| 3 | `Lemonless F_TRIAGE v3` | `f-triage.txt` (the v1 prompt that works; not v2, which 502'd) | `gr_53e761a3b58dffbb` | Same as R_TRIAGE. | `SERV_GRAPH_F_TRIAGE_ID` |
| 4 | `Lemonless F_SCREEN v2` | `f-screen-v1.txt` (unchanged) | `gr_2f1ae62d7d17901a` | Screening judgment on Luna; also loops per car (42 of 50 steps at 12 cars). | `SERV_GRAPH_F_SCREEN_ID` |
| 5 | `Lemonless R_DECIDE v3` | `r-decide-v2.txt` (unchanged) | `gr_7c49d29ed1a0c59a` | Final pick/offer judgment on Luna. | `SERV_GRAPH_R_DECIDE_ID` |
| 6 | `Lemonless F_DECIDE v2` | `f-decide.txt` (unchanged) | `gr_15476234cead6b0e` | Final pick judgment on Luna. | `SERV_GRAPH_F_DECIDE_ID` |
| 7 | `Lemonless C_CHECK v4` | `c-check-v3.txt` (unchanged) | `gr_04fd5449b5e84951` | Verdict and challenge on Luna. | `SERV_GRAPH_C_CHECK_ID` |
| 8 | `Lemonless D_TRIAGE v4` | `d-triage-v3.txt` (unchanged) | `gr_886fbf330091d4d2` | Watch-table judgment on Luna. | `SERV_GRAPH_D_TRIAGE_ID` |
| 9 | `Lemonless D_ALERT v3` | `d-alert-v2.txt` (unchanged) | `gr_10a387239becbc80` | Alert judgment on Luna. | `SERV_GRAPH_D_ALERT_ID` |

Not re-created: F_INTAKE, R_INTAKE, F_SEARCH, R_SEARCH. Their agent steps ask one question or call our tools; Luna is
the right model there, and they work live.

## Before any env change (per graph)

1. Input schema is exactly `task`, `request`, `reply_format` (strings), except F_DECIDE / R_DECIDE, which must match
   their current v3 field set. No application tools (DECIDE/SCREEN/TRIAGE/CHECK/ALERT call none).
2. Direct API smoke with the **builder's own output** on recorded data (not a hand-written body):
   - R_SCREEN v3: `buildResaleScreenInput` on the eight eligible cars of `run_81d82c7cb1374d3e8ebd`, with and without
     `check_evidence`, plus one `profit_target_usd` = 1500 case. Pass: parseable JSON, every key from `cars`, no
     `redacted`, a non-empty shortlist for the no-target case, the target honoured in the 1500 case. Three runs each.
   - Others: replay the request recorded for the live run listed in the README "live runs" table for that graph.
3. Record cost and step count per smoke from the console run (read-only "Show runs").
4. Only then set the env name on Preview, run one live session in that mode, then Production.

R_SCREEN v3 also lets the step cap rise (one judgment step instead of two per car); keep `R_SCREEN_ITEM_CAP` at 16
until the console run shows the step count.

## R_SCREEN v2 direct smokes behind row 1 (2 Dec 2026, 23:23–23:25 Europe/Kirov)

Eight eligible cars of `run_81d82c7cb1374d3e8ebd` (facts from its run page), no `check_evidence`, `gr_46ef6cf32c272011`:

| Request | Response | Result |
| --- | --- | --- |
| as production sent it (80-char `shopper`, evidence twice) | `resp_a193ab65-7c3a-4bf9-833f-e8face06154a` | 1 car |
| with `confirmed_brief` + `profit_target_usd: null`, evidence once | `resp_3fdf0ada-d1e8-4c99-bd23-ef46c1da1653` | 5 cars |
| same | `resp_34da515d-396e-479d-a5c8-fc5b4eba7285` | the literal text `redacted` |
| same | `resp_17f695a5-5a92-4c72-a564-9794094bc7c0` | 1 car, "the target check is false" |

The brief fields are now sent (code fix), but v2's own answer is not stable, so a new version is needed.
