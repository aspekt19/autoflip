# Lemonless

**Lemonless is an OpenServ SERV-powered vehicle decision agent.** It turns a natural-language buyer brief into a validated search, gathers vehicle-level evidence, compares candidates, and returns a specific next action with an auditable decision trail.

**Naming:** the product is Lemonless; **autoflip** is the original working name (GitHub repo, `autoflip-umber.vercel.app` domain, and internal ids such as `af_` API keys).

[**Live application**](https://autoflip-umber.vercel.app/) · [**Proof of AI**](https://autoflip-umber.vercel.app/proof) · [**Where SERV runs**](https://autoflip-umber.vercel.app/where-serv-runs) · [**Recorded Find trail**](docs/serv-decision-trail-2026-11-13.md) · [**Agent API**](https://autoflip-umber.vercel.app/developers) · [**OpenAPI**](https://autoflip-umber.vercel.app/openapi.json) · [**Expansion demo thread**](https://x.com/gerassyk/status/2128435395708715093)

[![CI](https://github.com/aspekt19/autoflip/actions/workflows/ci.yml/badge.svg)](https://github.com/aspekt19/autoflip/actions/workflows/ci.yml)

Built for **OpenServ SERV Hackathon Edition 02 — Open Track**, and entered in the **[Expansion Round](https://openserv.ai/hackathon-2-expansion-round)** (1–15 December 2026) with Graph Sharding.

---

## Review in 60 seconds

No login required:

1. [Proof of AI](https://autoflip-umber.vercel.app/proof) — a recorded Denver Find run vs Gemini Auto from 13 November 2026, **before** Graph Sharding. It is a real artifact of that earlier path, not a current production graph run.
2. [Where SERV runs](https://autoflip-umber.vercel.app/where-serv-runs) — runtime integration view.
3. [Recorded Find trail](docs/serv-decision-trail-2026-11-13.md) — what the committed Proof JSON actually stores (and what it does not).
4. [Graph Sharding](#serv-graph-sharding) — the live path: one SERV graph set per product mode, and the split between code and graph decisions.
5. [Expansion demo thread](https://x.com/gerassyk/status/2128435395708715093) — the published walkthrough, including the demo video.

Files that describe the live path:

- [`src/server/serv/graph-registry.ts`](https://github.com/aspekt19/autoflip/blob/main/src/server/serv/graph-registry.ts) — per-mode graph names and `SERV_GRAPH_<NAME>_ID` env mapping; `SERV_GRAPH_ONLY=1` fails closed on plain (non-`gr_`) models.
- [`src/server/find-chat.ts`](https://github.com/aspekt19/autoflip/blob/main/src/server/find-chat.ts) and [`src/server/find-agent/screen-once.ts`](https://github.com/aspekt19/autoflip/blob/main/src/server/find-agent/screen-once.ts) — Find chain: intake → search → triage → code-run checks → text-only `F_SCREEN` → `F_DECIDE`. `F_SHORTLIST` is not a fallback when `F_SCREEN` is unset.
- [`src/server/resale-graph-decide.ts`](https://github.com/aspekt19/autoflip/blob/main/src/server/resale-graph-decide.ts) — Resale decide and the R_SCREEN threshold (`RESALE_GRAPH_MAX_CARS` = 5).
- [`src/server/serv/graph-loop-adapter.ts`](https://github.com/aspekt19/autoflip/blob/main/src/server/serv/graph-loop-adapter.ts) — which tools intake and search graphs may call, and how a graph run is paused and resumed.

The older agent-loop files (`src/server/find-agent/loop.ts`, `src/server/resale-agent/loop.ts`, `src/server/serv/agent-serv-features.ts`, `src/server/serv/agent-tool-loop-protocol.ts`) remain in the tree. They are not the production decision path when the mode graphs and `SERV_GRAPH_ONLY=1` are set.

**Graphs decide** how to read the brief, which search to try next, which eligible cars deserve a closer look, and the published pick, action, and confidence — or an honest nothing-fits / no-alert result. **Code** runs tools, does arithmetic, enforces hard limits from the confirmed brief, applies step/time caps, validates graph answers, and chains one graph to the next. Find needs sign-in because of abuse limits: **2 Find/Resale sessions per non-admin account** in the current test configuration (combined, not 2 each), plus credit gating on paid paths. Extra sessions can be granted on the Account admin panel.

## Hackathon window

This repository was started **4 November 2026** (initial commit `bd30cb3`) and built during **SERV Hackathon Edition 02 (2–15 November 2026)**.

The last commit before the original deadline (**15 November 2026, 23:59 UTC**) is:

- **`91a120e`** — `fix: publish current SERV execution evidence` (commit time 2026-11-15 20:03:19 UTC)
- Git tag: [`hackathon-deadline-nov15-91a120e`](https://github.com/aspekt19/autoflip/releases/tag/hackathon-deadline-nov15-91a120e)

The Expansion Round work (Graph Sharding on every product mode) merged to `main` in [#289](https://github.com/aspekt19/autoflip/pull/289) as `032d265` (2 December 2026). `main` at the 6 December audit was **`efd6588`**; it includes [#301](https://github.com/aspekt19/autoflip/pull/301) (merged 3 December 2026, 08:31 Europe/Istanbul): each run records graph usage as the API returned it, plus auto.dev call counts, and keeps each review round's own written reasons. Production [`https://autoflip-umber.vercel.app`](https://autoflip-umber.vercel.app) tracks this `main` line with `SERV_GRAPH_ONLY=1` and the graph ids in the table below. There is no public version endpoint; this README was last audited against `efd6588` (6 December 2026).

## Start here

1. Open the [live application](https://autoflip-umber.vercel.app/) and visit **Find** (sign-in required for a live session; see the abuse-limit note above). Production runs the Graph Sharding split (landed in [#289](https://github.com/aspekt19/autoflip/pull/289); current `main` is [#301](https://github.com/aspekt19/autoflip/pull/301), `4d2e43e`).
2. Submit a natural-language request. The intake graph turns it into a structured brief; the shopper confirms the brief before inventory search begins.
3. Follow the live trail: the search graph chooses filters, code fetches inventory and applies hard limits, triage and screen graphs narrow the field, and the decide graph submits a terminal recommendation or a reasoned no-fit result.
4. Open [Proof of AI](https://autoflip-umber.vercel.app/proof) for the recorded 13 November 2026 Find case (pre-graph path), including the exact listing, supporting evidence, offer, confidence, SERV/tool counts, and the Gemini comparison.
5. Open the [Graph Sharding](#serv-graph-sharding) section for the live graph ids, the code-vs-graph split, and measured cost. Then inspect the implementation paths below.

On the live Find path, after `F_TRIAGE` **code** runs the named evidence checks (`get_recalls_complaints`, `get_safety_ratings`, `get_vin_decode`, `get_fuel_economy`, `get_market_comps`) on the cars triage selected. Then one text-only `F_SCREEN` run shortlists, and `F_DECIDE` publishes the pick. Empty, error, or unavailable tool results still count as attempted checks. The graphs still choose how to search, which eligible cars to review, and whether to pick a car or return nothing-fits.

The most important source files for the live SERV integration are:

- `src/server/serv/graph-registry.ts`, `graph.ts`, and `graph-loop-adapter.ts` — graph ids, transport (`POST {SERV_BASE_URL}/responses` with `model` set to a `gr_…` id), and the intake/search tool allowlists.
- `src/server/find-chat.ts` and `src/server/find-agent/screen-once.ts` — the live Find chain, including the code-run evidence round between triage and screen.
- `src/server/resale-chat.ts` and `src/server/resale-graph-decide.ts` — the live Resale chain.
- `src/server/find-agent/tools.ts` and `src/server/resale-agent/tools.ts` — application-owned tools the intake and search graphs may call, and that code also runs directly.
- `src/server/serv/proof.ts` and `src/domain/decision-proof-record.ts` — the structured execution and evidence trail.
- `src/domain/run-usage.ts` — per-run graph usage as returned by the API, and auto.dev call counts ([#301](https://github.com/aspekt19/autoflip/pull/301)).

The profile registry (`src/server/serv/profiles.ts`) and the per-step Prompt Guard / Kronos / Multipath / Shadow Agent policy (`agent-serv-features.ts`) still exist for the optional plain-model path. Production product modes do not use that path when their graphs are configured and `SERV_GRAPH_ONLY=1`.

See [SERV architecture](docs/SERV_ARCHITECTURE.md) and the [tool catalog](docs/TOOL_CATALOG.md) for the broader implementation map. The live graph table in this README is the source of truth for which graphs production calls.

## What Lemonless does

| Product surface | What it does |
|---|---|
| **Find** | Converts a buyer's natural-language request into a confirmed brief, searches live dealer inventory, gathers vehicle evidence, and returns a ranked shortlist with a specific recommendation and offer. |
| **Check** | Evaluates a VIN, listing URL, or pasted listing. Code computes the vehicle and price facts; the Check graph interprets the evidence and supports the decision. |
| **Resale** | Searches for purchase-to-resale opportunities. Code computes acquisition costs, fees, tax, reconditioning, expected resale, and risk-adjusted profit; the Resale graphs choose how to act on the resulting candidates. |
| **Deal Radar** | Tracks saved Find or Resale criteria, checks for new or changed inventory, and creates alerts after the configured graph review. Telegram can deliver an optional copy of an in-app alert. |

## Why SERV is central to the product

Lemonless separates graph judgment from deterministic execution:

- **Graphs decide.** They interpret buyer intent, ask clarifying questions, propose a structured brief, choose the next search filters, pick which eligible cars deserve a closer look, and produce the final recommendation — or an honest nothing-fits / no-alert result.
- **TypeScript executes and verifies.** It fetches inventory and public records, normalizes VIN data, calculates distance and price context, computes all financial figures, tracks source provenance, enforces hard constraints from the confirmed brief, validates graph-selected VINs and evidence IDs, caps run length, and commits credits only after successful delivery of a graph-chosen listing.
- **Code, not a free tool loop, runs the evidence tools after triage.** Intake and search graphs may call a bounded tool set (see below). After triage, code runs the named checks and then calls the next graph.

This is a chain of small graphs, not a one-shot prompt that asks a model to write a car-buying answer. State, tool outputs, VIN map, P&L facts, pending shopper question, confirmed brief, and the decision journal are serialized into a checkpoint so the run can continue across HTTP requests.

The live flowchart is in [SERV Graph Sharding](#serv-graph-sharding).

## OpenServ SERV integration

The production integration uses the OpenAI-compatible SERV Reasoning API at `SERV_BASE_URL` (default `https://inference-api.openserv.ai/v1`) with `SERV_API_KEY`. Every product path on production calls that API through Graph Sharding: `POST {SERV_BASE_URL}/responses` with `model` set to a `gr_…` graph id, and the run input in `instructions`.

The app does not pick a model per inner graph step; the console graph does. `BASE_MODEL` in `src/server/serv/profiles.ts` is `gpt-6.1-sol`. That value, and the optional `SERV_MODEL` override, apply to the plain (non-`gr_`) SERV profile path. Production product modes do not take that path when `SERV_GRAPH_ONLY=1`.

Lemonless still maintains a task-specific profile registry for that optional path. A profile defines its purpose, system instruction, model feature, endpoint, reasoning effort, output format, timeout, and code-computed facts. The profile feature table below describes that path, not the live graph chain.

### SERV features used by the implementation

These features are wired on the optional plain-model profile path (`src/server/serv/agent-serv-features.ts` and `profiles.ts`). They are not a description of what each production graph step uses; those models are pinned in the OpenServ console and are not selected by this repo.

| SERV capability | How the profile path applies it |
|---|---|
| **Prompt Guard** | Adds the SERV input-gate marker to the first turn of an agent conversation and to protected one-shot lookups. User text and fetched listing content are treated as untrusted input. |
| **Kronos** | Adds a rules-audit/repair pass to selected planning and decision steps. On the profile path, Find's final agent selection uses the combined Kronos + Multipath model route. |
| **Multipath** | Adds alternative reasoning paths for decisions where comparing price, risk, or total cost from different angles is useful. On the profile path, Find's final selection uses Kronos + Multipath; Resale's final selection uses Multipath. |
| **Shadow Agent** | Adds a separate validation pass with a task-specific hint. On the profile path, Find and Resale use it on the dedicated final selection hop; the configured iteration ceiling is two. |
| **Strict JSON Schema** | Constrains machine-consumed plans and decisions to explicit fields and enums. Server code validates the returned values again before publishing them. |
| **Reasoning effort** | Profiles select supported low or medium effort. Agent steps set bounded output-token ceilings appropriate to intake, search, and verdict work. |
| **Prompt caching** | Uses SERV's default prompt-cache behavior with stable system instructions and variable shopper facts in the input. |
| **Content filter** | Leaves the SERV content filter enabled by default. |
| **Responses API reasoning state** | Function-tool calls use `/v1/responses`; prior reasoning and function-call items are preserved with one result for every function-call ID on the next turn. Intake and search graphs use the same pause/resume contract. |
| **Application tools** | Report explanation profiles can force `read_computed_facts`, returning the exact numbers computed by Lemonless for the explanation. |
| **Usage and Proof** | Captures response IDs, requested/reported model, profile or graph id, features, tool names, latency, status, usage when available, and decision-proof records. From [#301](https://github.com/aspekt19/autoflip/pull/301), a run also stores graph usage as returned and auto.dev call counts. The API typically returns tokens, not a dollar cost. |

SERV's built-in markers and Lemonless application tools are intentionally distinct:

- `serv_prompt_guard` and `serv_shadow_agent` are SERV feature markers on the profile path.
- `search_listings`, `get_vin_decode`, `get_market_comps`, and other named business functions are Lemonless application tools. They call application-owned providers and code.
- `read_computed_facts` is a Lemonless application tool used by the report-explanation profiles to read the already-computed fact set.

The implementation and profile matrix are documented in [SERV architecture](docs/SERV_ARCHITECTURE.md). OpenServ's overview is available at [SERV Reasoning](https://docs.openserv.ai/serv-reasoning).

### Why the Responses tool protocol matters

Intake and search graphs, and the older agent loops, use SERV's Responses function tools. Each turn can contain reasoning items and one or more function calls. The next turn replays the original input prefix, preserves the relevant reasoning/function-call items, and appends a `function_call_output` for every `call_id`. Parallel calls are handled as a set; no function call is intentionally left without an output.

The Chat Completions path is used for profile-driven structured decisions and as a schema-only next-action path. Function tools are not attached to that fallback path for the production agent model. The transport rules are implemented in `agent-chat-turn.ts`, `agent-tool-loop-protocol.ts`, `graph-loop-adapter.ts`, and `graph-session.ts`.


### SERV Graph Sharding

On `main` and production, every product path calls SERV through [Graph Sharding](https://openserv.ai/hackathon-2-expansion-round): `POST {SERV_BASE_URL}/responses` with `model` set to a `gr_…` graph id, and the run input in `instructions`. There is one graph set per mode. Graphs are never shared across modes. When a mode's graphs are configured, that mode does not fall back to a plain (non-`gr_`) SERV model (`SERV_GRAPH_ONLY=1` on production). The registry and transport are in `src/server/serv/graph-registry.ts`, `graph.ts`, and `graph-loop-adapter.ts`.

The ids below are the graphs production calls. They match the Production Config list and the chosen-id table in [`docs/graphs/expansion/README.md`](docs/graphs/expansion/README.md). Earlier generations of the same slots are recorded there and are not used.

| Mode | Graph | Id | Console |
|---|---|---|---|
| Find | F_INTAKE (v3) | `gr_2049dffb684a9d55` | [open](https://console.openserv.ai/graphs?graph=6b0f0fa9e160a7cb115e3e34) |
| Find | F_SEARCH (v4) | `gr_b7faaaea11cb872d` | [open](https://console.openserv.ai/graphs?graph=6b0fe84ae160a7cb115e42e3) |
| Find | F_TRIAGE (v1) | `gr_53e761a3b58dffbb` | [open](https://console.openserv.ai/graphs?graph=6b0fbde0e160a7cb115e4186) |
| Find | F_SCREEN (v1) | `gr_2f1ae62d7d17901a` | [open](https://console.openserv.ai/graphs?graph=6b1014eee160a7cb115e4395) |
| Find | F_DECIDE | `gr_15476234cead6b0e` | [open](https://console.openserv.ai/graphs?graph=6b0f0212e160a7cb115e3de4) |
| Find | F_SHORTLIST (v4; env kept, not the live screen path) | `gr_d4d41f94eb1cbc19` | [open](https://console.openserv.ai/graphs?graph=6b100a66e160a7cb115e4373) |
| Resale | R_INTAKE (v2) | `gr_b2ea70eb782af1bd` | [open](https://console.openserv.ai/graphs?graph=6b0f0fc6e160a7cb115e3e37) |
| Resale | R_SEARCH (v4) | `gr_556b2ef1f00627a4` | [open](https://console.openserv.ai/graphs?graph=6b0fe4fae160a7cb115e42d9) |
| Resale | R_TRIAGE (v3) | `gr_84fa137a1b8981b9` | [open](https://console.openserv.ai/graphs?graph=6b103f77e160a7cb115e4552) |
| Resale | R_SCREEN (v3 Luna) | `gr_d2eddafaa82bf024` | no console URL is recorded in-repo for this graph; live v2 was `gr_46ef6cf32c272011` (unused) |
| Resale | R_DECIDE (v2) | `gr_7c49d29ed1a0c59a` | [open](https://console.openserv.ai/graphs?graph=6b0f0fd7e160a7cb115e3e3a) |
| Deal Radar | D_TRIAGE (v3) | `gr_886fbf330091d4d2` | [open](https://console.openserv.ai/graphs?graph=6b103f92e160a7cb115e4553) |
| Deal Radar | D_ALERT (v2) | `gr_10a387239becbc80` | [open](https://console.openserv.ai/graphs?graph=6b0f0fdae160a7cb115e3e3b) |
| Check | C_CHECK | `gr_04fd5449b5e84951` | [open](https://console.openserv.ai/graphs?graph=6b0f03ece160a7cb115e3dfb) |

A later C_CHECK v3 id (`gr_71d772677cf38e37`) is in the creation log; the id production calls is the one in the table above.

Each graph is a mix of script steps (no model), decision steps, and agent steps. The app does not pick a model per inner step; the console graph does. The app only chooses which graph to call for the current mode and phase (intake, search, triage, screen, decide, alert, or check).

#### What code does, and what the graphs decide

Code runs where a result must be a tool, a number, a hard rule, a time or step limit, or a validity check. The graphs own the judgments.

| Code does (no ranking, no per-make rules) | Graphs decide |
|---|---|
| Call inventory and public-record tools (Auto.dev, NHTSA, FuelEconomy.gov) and return structured results | How to interpret the shopper's request, which clarifying question to ask, and when the brief is ready (`F_INTAKE`, `R_INTAKE`) |
| Arithmetic: distance, asking-price context, fees, tax, reconditioning, expected resale, profit, ROI | Which search filters to try next, and when to search again (`F_SEARCH`, `R_SEARCH`) |
| Hard limits from the *confirmed* brief only (budget, miles, radius, year, body, title and accident limits when those are confirmed) | How to narrow a field that is still too large for the review to finish in time — the graph chooses among sort, a narrower radius, years, a price band, or specific models |
| Count how many listings meet those hard limits, compare that count to a review capacity (10 cars for Find, 16 for Resale; timing and cost safety), and tell the search graph the number | Which eligible cars are worth a closer look (`F_TRIAGE` then `F_SCREEN`; `R_TRIAGE`, then `R_SCREEN` only when more than 5 remain) |
| Batch size and pause/time budgets (50-step graph cap, 10 pauses, 10-minute run expiry, in-request chain budget); checkpoint and continue a run across HTTP requests | The published pick, action, and confidence, or an honest nothing-fits / no-alert result (`F_DECIDE`, `R_DECIDE`, `D_ALERT`, `C_CHECK`) |
| Validate graph answers (permitted VIN/key, evidence ids, action caps such as no flip without positive mid-profit). A failed, timed-out, or invalid graph answer is journaled; the product does not invent a substitute judgment | Deal Radar triage (whether a new or changed listing is worth an alert) and the Check verdict from the code-computed facts |

If a graph cannot run or its answer does not validate, the journal records the reason. When `SERV_GRAPH_ONLY=1`, the mode does not fall back to a plain SERV model, and the product does not invent a substitute judgment. Credits are charged only when a SERV-chosen listing is delivered.

#### Flow

```mermaid
flowchart TD
  S[Shopper request] --> M{Mode}

  M -->|Find| FI[F_INTAKE]
  FI --> FC[Shopper confirms the brief]
  FC --> FS[F_SEARCH]
  FS --> CAP{Eligible count vs review capacity}
  CAP -->|Over 10| FT[F_TRIAGE]
  CAP -->|Fits, triage skipped| FSC[F_SCREEN]
  FT --> FSC
  FSC --> FD[F_DECIDE]
  FD --> OUT[Validated report]

  M -->|Resale| RI[R_INTAKE]
  RI --> RC[Shopper confirms the brief]
  RC --> RS[R_SEARCH]
  RS --> RCAP{Eligible count vs review capacity}
  RCAP -->|Over 16| RT[R_TRIAGE]
  RCAP -->|Fits, triage skipped| RTH{Cars left vs R_SCREEN threshold}
  RT --> RTH
  RTH -->|Over 5| RSC[R_SCREEN]
  RTH -->|At most 5| RD[R_DECIDE]
  RSC --> RD
  RD --> OUT

  M -->|Deal Radar| DT[D_TRIAGE]
  DT --> DA[D_ALERT]
  DA --> OUT

  M -->|Check| CC[C_CHECK]
  CC --> OUT

  subgraph code [Code, around every graph call]
    T[Tools and arithmetic]
    H[Hard limits from the confirmed brief]
    N[review_capacity count]
    V[Timing, checkpoints, validation]
  end
  FS -.-> N
  RS -.-> N
  FI -.-> T
  OUT -.-> V
  H -.-> CAP
  H -.-> RCAP
```

The search graph is told the eligible count and the capacity and may refine its own filters. When more cars than the capacity still pass the confirmed hard limits, the triage graph (F_TRIAGE or R_TRIAGE) picks which cars go on, reading the table in arrival order; it is skipped when the set already fits. Code does not rank or drop cars to make the set fit. If the triage graph is not configured or does not answer, the run fails closed instead of picking by code.

#### Live-run evidence

Recorded runs only. Ids that were not written down are left incomplete rather than guessed. A complete Deal Radar watch-to-alert run is not in this table. Times are Europe/Kirov unless noted.

OpenServ dollar cost is not in the API response (tokens only; a numeric cost is stored only when the API sends one, which it typically does not — see [#301](https://github.com/aspekt19/autoflip/pull/301)). One full live Resale run was measured from the OpenServ console balance: `run_8cfb37859bc34578805e`, **$0.0602** OpenServ spend, 9 graph calls, 424,518 tokens, about 2 minutes 40 seconds. Data-provider fees are excluded. Find, Check, and Deal Radar costs have not been measured the same way.

| Mode | Run id | Graph / response ids | What happened |
|---|---|---|---|
| Find | `run_1ec6e45207c6436eb709` | F_DECIDE `gr_15476234cead6b0e` run `ec388507-1b53-4f5c-b90b-295332d21b16` | Preview `f1c7145` (17:52–17:54 Europe/Kirov). Pick: 2026 Chevrolet TrailBlazer LT `KL79MPSL5TB155192`, $19,744, Buy, medium; rough fair $24,794 from 13 same-model listings; `/verify` checks out. Chain: F_INTAKE `resp_e44fcb1b…_3`; F_SEARCH `resp_06523f95`; F_TRIAGE v1 `resp_974c8337`; F_SCREEN v1 `resp_ccde5f61` (42 of 50 steps, 12 cars — the later screen cap is 10). |
| Resale | `run_816f6677f7fe407bacf7` | R_DECIDE `gr_7c49d29ed1a0c59a` run `38bde8fb-ffc5-454e-9999-8a93f13e17c5` | Preview `daea461`. Pick: 2026 Hyundai Elantra SE `KMHLL4DG1TU207203`, $19,100, Buy, Medium; profit $31–$285, mid $127, from 9 comps; `/verify` checks out; chat and run-page counts agree. Chain: R_INTAKE `b417d2e1`; R_SEARCH `affb2670`; R_TRIAGE v3 `e85a4848` (5 steps, picked 3). R_SCREEN did not run: 3 cars is at most `RESALE_GRAPH_MAX_CARS` (5), so R_DECIDE reviewed them directly (23 steps, 75s). |
| Check | `run_9c8e82cabd94450fa770` | C_CHECK `gr_04fd5449b5e84951` | Same VIN as the Find run above (`KL79MPSL5TB155192`). Console runs completed in 4 and 8 steps (no failure). Decide `resp_6ea12edf-eadf-4f99-a436-8be52278810b`; challenge `resp_6b37bf8b-5133-43ad-89e6-57c2c944499d`. Verdict: needs inspection, Low, because of a recall campaign with unknown repair status. On `f1c7145`, `/verify` returned 404 because this path did not seal a decision; sealing landed in a later sha. |
| Production smoke | not a shopper run | F_INTAKE `gr_2049dffb684a9d55` `resp_0d81460c-b66c-482a-be2c-b08dcc2759f4` | 2 December 2026, after production was on merge `032d265`. Direct `POST` to SERV `/responses` with the Production Config graph id and a short-task `find_plan` body (Toyota RAV4 under $20,000 near Atlanta). HTTP 200, status completed, 5.4s. This is not an end-to-end signed-in Find on the production site. |
| Find (earlier) | `run_e2719de446fa41f09da5` | F_DECIDE `gr_15476234cead6b0e` run `a6318503-9b33-4a71-baa3-8cef54d08bdc` | Find#16, Preview `d41e11f` (17:17–17:20 Europe/Kirov). Pick: 2027 Honda HR-V LX `3CZRZ1H34VM717937`, $26,795, negotiate, medium; `/verify` checks out. Chain: F_INTAKE run `27f3b320-1a69-48d0-8c30-5fd97d9c9a06` (`resp_…_2`); F_SEARCH `resp_ec3e1fc5-36d5-4a92-a714-20e0ba929150`; F_TRIAGE v1 `resp_d59a4219-0b65-4331-a1b0-4f2dc373192c` (20 picks, 16 s); F_SCREEN v1 `resp_a7e7ebb3-266c-4e71-9c89-5a73fbb3859d` (5-car shortlist). |
| Resale (earlier) | `run_9543f12b10c742fd9319` | R_TRIAGE v1 run `39651c21` | Honest no-pick on Preview `f1c7145`. R_INTAKE `bdd2f392`, R_SEARCH `4517ba77`, R_TRIAGE v1 kept 0 of 37. The graph's raw note was: "No verified shortlist IDs were provided, so no cars are named." R_SCREEN and R_DECIDE were not invoked. `/verify` checks out. Later Resale work used R_TRIAGE v3; see `run_816f6677f7fe407bacf7` above. |
| Deal Radar | not recorded | not recorded | No complete watch-to-alert run id is on file. |

A November Find-decide graph evaluation (a single decide graph, before the per-mode split) is in [`docs/graphs/graph-eval-2026-11-27.md`](docs/graphs/graph-eval-2026-11-27.md). That document is about `gr_28beee6b8bffe5a9` and is not a substitute for the table above.


### Resale decision

Resale uses the same architecture as Find (`src/server/resale-graph-decide.ts`, called by both `resale-chat.ts` and `resale-job.ts`):

1. Hard limits (body style, budget, year, mileage, radius, make, placeholder prices) are checked with the shared `findHardConstraintRejection` on the graph input, on the graph's pick and again before publishing. Cars that fail are never sent, published or listed as alternatives.
2. Code computes the P&L for every eligible car the loop saw, not only the ones the loop priced (a car with fewer than 3 similar listings gets its costs and an explicit "resale value unknown, profit unknown", never a guess). The P&L covers resale band, sales tax, title fees, recon, expected profit, ROI and days to sell; code also computes the highest ask that still clears the profit target. The graph gets these numbers in the v3 input schema (`fair_value` = that highest ask) and chooses the car and the action.
   - **Real profit numbers (`src/server/resale-comps.ts`).** Before the graph, code takes the top eligible cars that still have no profit (same order the graph sees), groups them by make/model/year band (at most 4 groups) and fetches same-model, ±2-year comps from Auto.dev through the existing `get_market_comps` path (same query and distance enrich). At most 4 searches (hard cap 5 billed calls incl. a ZIP lookup) per run, each reserved against the 900/month stop and cached 24 h by make/model/year window/ZIP (`resale:comps:v1:*` in KV). The comps are pricing data only (never candidates), the same estimator recomputes resale value and profit, and the card shows "Similar listings used: N". Under 3 comps (or comps priced too far apart) the value stays unknown and the unknown-profit cap still applies.
3. Code checks that the pick is one of the permitted eligible cars and never swaps it. It caps the action: no positive expected profit → no flip; a too-good-to-be-true price (`priceRiskFor`) or a stop-driving recall → inspect first.
4. If the graph is off, fails, times out, or answers with an invalid pick, the journal records the reason. When `SERV_GRAPH_ONLY=1` (production), the mode does not fall back to a plain SERV model, and code does not invent a substitute judgment. When the search finishes too late in a request, the graph runs on the next hop instead of being skipped. An empty eligible pool is recorded as a fact (`decidedBy: "fact"`), not as a replacement pick.

### Body style

Body limits use canonical classes (`sedan`, `coupe`, `hatchback`, `wagon`, `suv`, `pickup`, `van`, `convertible`) from `src/domain/body-style.ts`, shared by Find, Resale, Radar and the search funnel. A feed `Car` + `Coupe`/`Hatchback`/`Wagon` is not a sedan. A listing whose class is unknown (bare `Car`, nothing else) is settled from the decoded VIN's body class or a short single-body model table when possible; otherwise it does not pass a specific body limit (`body_unknown`).

### Production boundary

The product calls SERV through the dedicated HTTP transport layer in `src/server/serv/`. The OpenServ SDK is a development dependency for tooling; it is not part of the production dependency tree or the deployed Next.js server bundle. CI checks both the production dependency graph and the built `.next/server` output for this boundary.

## Application tools and data

The tool definitions are schemas presented to intake and search graphs (and still present on the older agent-loop path). Their implementations are server-owned TypeScript functions. The application validates arguments, executes the provider lookup or calculation, journals the result, and returns structured output.

On the live path, `F_INTAKE` / `R_INTAKE` may call `ask_shopper`, `record_shopper_facts`, and `submit_brief`. `F_SEARCH` may call `search_listings` and the public-record / comps tools. `R_SEARCH` may call `search_listings` and `get_flip_pnl` (the v4 search graphs are planned to finish with a plain-text note, not a pick). After triage, **code** runs the named evidence checks; `F_SCREEN`, `F_DECIDE`, `R_TRIAGE`, `R_SCREEN`, `R_DECIDE`, `D_TRIAGE`, `D_ALERT`, and `C_CHECK` are not free tool-loop graphs. `F_SHORTLIST` still exists in the repo as a tool-calling screen graph and is not on the live path.

### Find tool set

| Tool | Purpose |
|---|---|
| `ask_shopper` | Pause the run with one clarifying question and wait for the shopper's reply. |
| `record_shopper_facts` | Store stated budget, ZIP, and radius as structured context for subsequent checks. |
| `submit_brief` | Submit the search brief for shopper confirmation before any inventory request. |
| `search_listings` | Query Auto.dev dealer inventory with explicit filters and pagination. Returns provider rows and a diagnostic funnel; SERV can choose a new search direction or a shopper-approved relaxation. |
| `get_recalls_complaints` | Retrieve NHTSA recall-campaign and complaint context for a make/model/year. |
| `get_safety_ratings` | Retrieve available NHTSA / NCAP safety ratings. |
| `get_vin_decode` | Batch-decode finalist VINs through NHTSA vPIC and compare the decoded identity with the listing. |
| `get_fuel_economy` | Batch-retrieve FuelEconomy.gov estimates for finalist configurations. |
| `get_market_comps` | Compare active asking prices for the same model in the requested area; produces a price context from asking-price listings. |
| `submit_picks` | Submit the terminal shortlist, selected VIN, action, evidence-backed reasons, opening offer, and walk-away price. |
| `submit_nothing_fits` | Submit a terminal no-fit result with candidate-specific rejection reasons. |

### Resale tool set

Resale shares the shopper-intake and inventory/evidence tools, with Resale-specific brief and terminal schemas. It adds:

- `get_flip_pnl` — calculates the candidate's acquisition-to-resale economics in TypeScript, including purchase price, negotiation scenario, taxes/fees, title fee, reconditioning, expected resale, and profit.
- Resale `submit_brief` — confirms a budget-first or constraint-specific flip-search brief.
- Resale `submit_picks` — publishes only candidates with a valid code-computed P&L and a supported action. A buy/negotiation action requires positive code-computed mid-profit.
- Resale `submit_nothing_fits` — explains why the current search did not produce a suitable flip.

### Data and validation

- **Auto.dev** supplies dealer inventory and asking-price listing data.
- **NHTSA vPIC** supports VIN decoding.
- **NHTSA** supplies available recall, complaint, and NCAP safety information.
- **FuelEconomy.gov** supplies fuel-economy estimates.
- **Lemonless code** normalizes sources per VIN, preserves source provenance, calculates distance, market context, offers, fees, and P&L, and enforces the business constraints.

For exact arguments, output fields, and validation rules, see the [tool catalog](docs/TOOL_CATALOG.md).

## Proof of AI: an inspectable Find run

The public [Proof page](https://autoflip-umber.vercel.app/proof) contains a recorded comparison from **13 November 2026**, on the pre-Graph-Sharding Find agent loop, using the same buyer request:

> I'm in Denver 80202, budget $25k all-in, need an AWD SUV for mountain winters and a 40-mile daily commute. Two kids, so safety matters most. Under 100k miles, no accident or salvage history, low fuel cost. Within 75 miles. Which one should I buy and what should I offer?

The recorded Lemonless Find run selected a specific **2021 Subaru Forester Premium AWD**:

| Field | Recorded value |
|---|---|
| VIN | `JF2SKAJC5MH423912` |
| Asking price | $20,197 |
| Mileage | 89,215 miles |
| Location | Longmont, Colorado |
| Distance | About 28 miles from ZIP 80202 |
| Verdict | Needs inspection |
| Confidence | Medium |
| Opening offer | $19,000 before taxes and fees |
| Vehicle-price walk-away | $20,000 |
| Shopper's all-in ceiling | $25,000 |

**Run record:** 13 November 2026, 20:29:50 UTC · 47.5 seconds · 8 SERV calls · 13 application-tool calls · 12 tool rounds.

The run used the same server-side Find workflow as the product route, with isolated in-memory test state. Its recorded result includes the shortlist, source lookups, SERV decisions, confidence, structured offer, and candidate-level decision trail. The Gemini Chat · Auto answer and its original shared conversation are also linked on Proof: [Gemini comparison](https://share.gemini.google/zr44XVFu8UNW).

This is a concrete end-to-end example from the earlier path: a natural-language request becomes a local listing recommendation with vehicle evidence, market context, a structured offer, and a reviewable execution record. It is not a run of the current production graph chain. Live graph-run evidence is in [SERV Graph Sharding](#serv-graph-sharding).

## External AI-agent access

Lemonless exposes agent discovery metadata and a paid API:

- [Agent card](https://autoflip-umber.vercel.app/.well-known/agent.json)
- [OpenAPI](https://autoflip-umber.vercel.app/openapi.json)
- [llms.txt](https://autoflip-umber.vercel.app/llms.txt)
- [Developer guide](https://autoflip-umber.vercel.app/developers)
- MCP over JSON-RPC HTTP: `POST /api/mcp`

### MCP tools

The MCP server exposes the following tools:

| Tool | Description |
|---|---|
| `get_payment_info` | Public onboarding and payment instructions; no API key required. |
| `check_car` | Check a listing URL, VIN, or pasted listing. |
| `find_cars` | Start an asynchronous Find run. |
| `find_cars_status` / `find_cars_result` | Poll and retrieve the Find result. |
| `resale_search` | Start an asynchronous Resale job. |
| `resale_status` / `resale_result` | Poll and retrieve the Resale result. |
| `deal_radar` | Run a direct Radar scan when the global test-mode gate permits it. |
| `radar_watches` | List the caller's saved watches. |
| `radar_save_watch` | Save a Find or Resale watch. |
| `radar_check_now` | Check enabled watches now, when permitted by the Radar test gate. |
| `radar_feed` | Retrieve recent alerts. |
| `full_report` | Generate a full VIN-scoped report. |

Agent REST routes are under `/api/v1`:

- `POST /api/v1/check`
- `POST /api/v1/find`, `GET /api/v1/find/:runId/status`, `GET /api/v1/find/:runId`
- `POST /api/v1/resale`, `GET /api/v1/resale/:jobId/status`, `GET /api/v1/resale/:jobId`
- `GET/POST /api/v1/radar/*`
- `POST /api/v1/report`
- `GET /api/v1/receipts` and `GET /api/v1/receipts/:receiptId`

Agent keys use the `af_` prefix and the `Authorization: Bearer af_…` header. Keys are scoped (`read`, `check`, `find`), rate-limited, and associated with a verified account owner. See [MCP authentication](docs/agents/OPENSERV_MCP_AUTH.md).

### x402 payments

The agent payment layer **implements** x402 v2 exact payments in USDC on Base Mainnet. On the current deployment it is **implemented, currently disabled**: `GET /api/agents/payment-info` returns `"available": false` (verified against [https://autoflip-umber.vercel.app/api/agents/payment-info](https://autoflip-umber.vercel.app/api/agents/payment-info)).

When enabled, the configured rail is:

- Network: `eip155:8453`
- Asset: Base USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`)
- Default receiver: `0x250aC40Ab38E4f023c33C1c3DFD0Cd07357Fbf79`
- Facilitator: Coinbase CDP hosted x402 facilitator by default.

| Agent action | Endpoint | Amount |
|---|---|---:|
| Register an agent and receive an `af_` key | `POST /api/agents/register` | $0.01 USDC |
| Run one direct full report | `POST /api/v1/report` | $3.00 USDC |
| Buy 3 report credits | `POST /api/agents/billing/credits` · `pack_3` | $9 USDC |
| Buy 10 report credits | Same endpoint · `pack_10` | $25 USDC |
| Radar · 1 saved watch / up to 300 monthly reviews | `POST /api/agents/billing/plans` · `radar` | $100 USDC / 30 days |
| Radar Pro · 3 saved watches / up to 900 monthly reviews | Same endpoint · `radar_pro` | $250 USDC / 30 days |

x402 becomes available when CDP facilitator credentials are configured and the readiness endpoint reports `"available": true`. The receiving wallet's private key is not stored in Lemonless. Human browser checkout is separate and remains in Stripe **Test Mode**.

## Architecture map

| Area | Implementation |
|---|---|
| Graph registry, transport, and intake/search adapter | `src/server/serv/graph-registry.ts`, `graph.ts`, `graph-loop-adapter.ts`, `graph-session.ts` |
| Live Find chain | `src/server/find-chat.ts`, `src/server/find-agent/screen-once.ts` |
| Live Resale chain | `src/server/resale-chat.ts`, `src/server/resale-graph-decide.ts` |
| Check pipeline | `src/server/check/` |
| Deal Radar cycle and graph reviews | `src/server/radar-cycle.ts`, `src/server/radar-triage-graph.ts`, `src/server/radar-serv.ts` |
| Application tools (inventory, evidence, P&L) | `src/server/find-agent/tools.ts`, `src/server/resale-agent/tools.ts` |
| Optional plain-model profile path (not the production graph chain) | `src/server/serv/profiles.ts`, `agent-serv-features.ts`, `src/server/find-agent/loop.ts`, `src/server/resale-agent/loop.ts` |
| SERV and application decision records | `src/server/serv/proof.ts`, `src/domain/decision-proof-record.ts`, `src/domain/run-usage.ts` |
| Vehicle normalization and evidence provenance | `src/domain/normalized-vehicle.ts` |
| Pricing, verdict, and guardrail calculations | `src/domain/` |
| MCP tool definitions and JSON-RPC server | `src/server/mcp.ts`, `src/app/api/mcp/route.ts` |
| Agent authentication, scopes, and payments | `src/server/agent-auth.ts`, `src/server/x402-payments.ts` |
| Automated tests and acceptance suite | `src/**/*.test.ts`, `e2e/`, `test/` |
| SERV evaluation artifacts | `eval/` |

For a system-level diagram and the responsibilities of the main layers, see [Architecture](docs/ARCHITECTURE.md).

## Run locally

Requires **Node.js 22**.

~~~bash
npm ci
cp .env.example .env.local
npm run dev
~~~

The UI starts at `http://localhost:3000`. For live Find/Resale runs, configure `SERV_API_KEY`, `AUTODEV_API_KEY`, and a persistent store. For local tests, the test suite uses controlled fixtures and stub upstreams.

### Core verification

~~~bash
npm run typecheck
npm test
npm run golden
npm run test:acceptance:find-radar-serv
npm run test:e2e:find-radar-http
npm run test:e2e
npm run build
npm run boundary:source
npm run boundary:next
~~~

CI runs the same type, import-boundary, unit, golden replay, Find/Radar acceptance, HTTP e2e, Playwright, production build, and production bundle checks. The production dependency audit is a merge gate.

### SERV evaluation commands

~~~bash
npm run eval:serv
npm run eval:trace
npm run eval:verdict
npm run eval:comparison
npm run eval:graph-vs-baseline
~~~

- `eval:serv` runs the profile evaluation against SERV and requires `SERV_API_KEY`.
- `eval:trace` runs a fixed SERV fixture and writes a redacted Proof of AI trace; it requires `SERV_API_KEY`.
- `eval:verdict` measures the verdict decision fixture set against the SERV profile; it requires `SERV_API_KEY`.
- `eval:graph-vs-baseline` still compares frozen Find cases across earlier decide arms (`two_call`, `graph`, `loop_second_check`, and `graph_primary` where a decide graph is the final decider and the loop pick is a frozen stand-in). That harness is not a full-chain Find (intake → search → triage → screen → decide). It reports validator pass rate, fallback rate, decision agreement, repeat consistency, latency and provider-returned usage. It is a dry run by default; `--live` needs `EVAL_GRAPH_ALLOW_PAID=1`, `SERV_API_KEY` and `SERV_GRAPH_FIND_DECIDE_ID`.
- `eval:comparison` runs the configured comparison harness. Review its safety and provider gates before enabling live runs.

The committed evaluation artifacts are in `eval/results/`. A missing API key is never treated as a measured success.

## Environment configuration

See [.env.example](.env.example) for the complete list. Important variables:

| Variable | Purpose |
|---|---|
| `SERV_API_KEY` | OpenServ SERV Reasoning API key. |
| `SERV_BASE_URL` | SERV API base URL; defaults to `https://inference-api.openserv.ai/v1`. |
| `SERV_GRAPH_ONLY` | Set to `1` on production. When a mode's graphs are configured, that mode does not fall back to a plain (non-`gr_`) SERV model. |
| `SERV_GRAPH_F_INTAKE_ID`, `SERV_GRAPH_F_SEARCH_ID`, `SERV_GRAPH_F_TRIAGE_ID`, `SERV_GRAPH_F_SCREEN_ID`, `SERV_GRAPH_F_DECIDE_ID` | Live Find graph ids (`gr_…`). See the table in [SERV Graph Sharding](#serv-graph-sharding). |
| `SERV_GRAPH_F_SHORTLIST_ID` | Optional. Still set in some environments; **not** on the live Find screen path (`F_SCREEN` replaced it). |
| `SERV_GRAPH_R_INTAKE_ID`, `SERV_GRAPH_R_SEARCH_ID`, `SERV_GRAPH_R_TRIAGE_ID`, `SERV_GRAPH_R_SCREEN_ID`, `SERV_GRAPH_R_DECIDE_ID` | Live Resale graph ids. |
| `SERV_GRAPH_D_TRIAGE_ID`, `SERV_GRAPH_D_ALERT_ID` | Live Deal Radar graph ids. |
| `SERV_GRAPH_C_CHECK_ID` | Live Check graph id. |
| `SERV_GRAPH_FIND_DECIDE_ID`, `SERV_GRAPH_RESALE_DECIDE_ID` | Legacy aliases. Used only when the per-mode `SERV_GRAPH_F_DECIDE_ID` / `SERV_GRAPH_R_DECIDE_ID` is unset. Production uses the per-mode ids, not a shared Find decide graph. |
| `SERV_MODEL` | Optional override for the plain-model profile path. `BASE_MODEL` in code is `gpt-6.1-sol`. Unused by production product modes when `SERV_GRAPH_ONLY=1`; graphs pin their own models in the OpenServ console. |
| `SERV_PROFILE_MODEL_<PROFILE>` | Optional profile-level model override on the plain-model path; model allowlisting is enforced. |
| `AUTODEV_API_KEY` | Auto.dev inventory access. |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Shared persistent state for deployed sessions, quotas, credits, watches, and checkpoints. |
| `AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | Auth.js and Google sign-in. |
| `NEXT_PUBLIC_FIREBASE_*` | Firebase email-link sign-in configuration. |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | Human checkout. The server accepts Stripe test keys only. |
| `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` | Coinbase CDP facilitator credentials for x402. |
| `X402_PAY_TO_ADDRESS` | Optional USDC receiver override. |
| `RADAR_CRON_SECRET` | Bearer secret used by the scheduled Radar route. |
| `RADAR_TEST_MODE` | Controls the bounded one-notification Radar test mode. On Vercel, test mode is enabled by default unless set to `0`. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET` | Optional Telegram delivery of an in-app Deal Radar alert. |
| `RESALE_EVALUATE_ENABLED`, `DEAL_RADAR_UI_ENABLED` | Product surface flags. Defaults: Resale on, Deal Radar on. Set to `false` to hide `/resale` or `/radar`. |
| `LEMONLESS_ADMIN_EMAILS` | Comma-separated allowlist of verified administrator emails. |

Use Upstash for shared production state. The Vercel runtime is multi-instance; spend-sensitive and Radar safety paths fail closed when shared state cannot be verified.

## Current test and release configuration

- Stripe human checkout remains in **Test Mode**.
- The deployed Deal Radar is in bounded one-notification test mode by default: one project-wide watch, one uncached inventory lookup and one candidate review per cycle, with a three-cycle ceiling. After the first notification, all new monitoring checks are globally paused. An administrator can re-arm the test; set `RADAR_TEST_MODE=0` to run normal Radar operation.
- Find and Resale share the temporary two-session test limit per non-admin account. The verified administrator allowlist bypasses that limit; the Account admin panel can grant additional combined Find/Resale sessions to a verified user.
- Agent x402 checkout is implemented in code and currently disabled on the live deployment (`available: false` on `GET /api/agents/payment-info`).
- The daily Radar schedule is configured in `vercel.json` at 14:00 UTC.

## Limitations and what we learned about SERV

- **Published Proof is a summary, not a full per-turn journal.** The committed Nov 13 Find artifact (pre-graph path) records response IDs, token counts, tool-round totals, the selected listing, and high-level evidence notes. It does not store an ordered per-turn list of tool name → inputs → result → rejected candidates. See [the recorded Find trail](docs/serv-decision-trail-2026-11-13.md).
- **Graphs, not a single agent loop, now make the judgments.** Search strategy, triage, screening, and the terminal pick-or-no-fit call belong to the per-mode graphs. After Find triage, code runs the named evidence checks; it does not invent a pick.
- **API usage is not the same as dollar cost.** [#301](https://github.com/aspekt19/autoflip/pull/301) records graph usage as returned (typically tokens, not dollars). The one measured OpenServ spend figure in this README came from the console balance, not from the API. Find, Check, and Deal Radar spend have not been measured that way.
- **Responses tool protocol is strict.** Every `function_call` needs a matching `function_call_output` on the next turn; a missing output fails the hop. Intake and search graphs use the same contract (`graph-loop-adapter.ts`, `graph-session.ts`).
- **Live inventory moves.** A recorded run is reproducible as an artifact, not as a guarantee that the same VDP is still listed tomorrow.
- **Some eval files are historical or noisy.** They stay in the tree for provenance; [eval/results/README.md](eval/results/README.md) marks which ones are archived. The Nov 13 Proof page and the profile-feature policy are in that historical set relative to the live graph chain.

## License

MIT. See [LICENSE](LICENSE).
