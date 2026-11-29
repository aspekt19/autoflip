# Who decides each step (Find, Resale, Deal Radar)

Audit after live round 4 (prod `aff456e`). "SERV agent" is the tool-calling search loop; "graph" is the v3
review graph (`SERV_GRAPH_FIND_DECIDE_ID` / `SERV_GRAPH_RESALE_DECIDE_ID`). Code validates hard limits, does the
math and can only lower an action; it never swaps the car.

| Step | Find | Resale | Deal Radar |
| --- | --- | --- | --- |
| Brief from the shopper's words | SERV agent (`submit_brief`), shopper confirms | SERV agent, shopper confirms | saved watch (shopper) |
| Search planning, filters, widen / stop | SERV agent (`search_listings`, relax hints; code never auto-relaxes; 40-round runaway guard) | SERV agent | code: fixed scheduled scan of the watch |
| Which checks per car | SERV agent calls the tools; code requires each finalist to have been attempted once (evidence gate) | same, plus `get_flip_pnl` | code (no agent loop) |
| Which cars get the deeper market look (extra comps) | — | code budget; **now the agent's picks first**, then code profit rank | code (fewest attempts first) |
| Seller pages | read for the cars sent to the graph; blocked pages stay NOT CHECKED (no bypass) | same | same |
| Shortlist the graph compares, and its order | SERV agent's pick + shortlist in its order; code fills free slots by evidence score; deterministic variety rule (max 2 per decoded model while others exist) | **now the agent's picks in its order** (before: only its top pick, rest code profit rank); code fills free slots | code profit rank (no loop) |
| How confidence and dependability are weighed | graph | **graph, now given each car's profit range, target status and estimate confidence** (before: middle profit only) | graph |
| Self-review (keep / revise) | graph (decide → challenge) | graph | graph |
| Final pick, action, confidence | graph; code caps only (price risk, stop recall, accident, unknown value) | graph; code caps only (no profit, unknown value, price risk, recall) | graph |
| Whether the target is met | — | code math from the published profit range (one `targetOutcome`) | same |
| Offer figure | code math, shown as an example | code math, shown as an example | same |
| Order of the alternatives on the page | graph shortlist first, then the agent's/code's rank | **agent order, then code rank** | code rank |
| Page text about comps, target, sources | one outcome object per car (`comparison-outcome.ts`) feeds the card, the Sources status, the trail line and the graph's input | same | same |

Not moved to SERV, and why:
- The v3 graph's answer contract is pick / action / confidence / reason / review. It does not rank the other cars or
  name an offer, so those stay code math; changing that needs a new graph version in the SERV console.
- Deal Radar runs on a schedule without the agent loop (cost and time per run), so its shortlist is code-ranked;
  the graph still makes the final call.
- The extra-comps budget (how many Auto.dev calls) is a spending cap, not a product decision.

## Facts learned before the graph runs (Nov 29, 2026)

Seller pages are read for the shortlist after the first hard-limit gate. A fact read there, such as a title brand the seller states, now goes through the same hard limits before the graph sees the shortlist. A car that now breaks a limit is set aside, and the shortlist is refilled from the remaining eligible cars in the same order. A car that enters the shortlist this way gets its seller page read once more, so there are at most two rounds of reads. This applies to both Find and Resale.

Before this change, round 6 Flip (`run_e20a360b2f02447f9807`) went wrong. The seller page said the 2022 HR-V had a branded title, the graph was given that car anyway and chose it, and the publish gate then rejected the pick. The whole decision fell back with no car published, even though the C-HR and others were eligible. The graph only ever chooses among cars that may be published; code never swaps the graph's pick.
