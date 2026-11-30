# Decide graph v4 (Find and Resale)

v4 adds two bounded choices to v3 (`gr_28beee6b8bffe5a9`). After the pick, the graph names a **second** and a
**third** car by slot, each with a short reason. For a flip with a buy or negotiate action it also picks an
**offer step**: the asking price, or 3, 5, 8 or 12 percent under it, with a reason. Pick, action, confidence, reason
and the self-review stay exactly as in v3. v3 and v2 (`gr_3d039bd8de63381a`) stay as rollbacks.

## Why this shape (console review, 2026-11-29)

The first v4 prompt asked the graph to "rank every car" and to name an offer in dollars. The console built it as a
draft that could not run (`gr_f51249b030de7823`, do not use), with this finding: selection used three fixed
candidate slots and ranking used three fixed ordering ids; no step mapped slots to keys or produced orderings; and
lists longer than three could not give every car a slot. Console decision nodes choose among a small fixed set of
options. So v4 only asks for choices of that kind:
- The input description now says it outright: at most five cars, each with its own slot `car_1`…`car_5`. The
  slot-to-key mapping is part of the input (each car carries its slot and key), so no step has to produce it.
- The pick, the second and the third are each one choice among those five slots (the same kind of choice v3's
  pick already is), with "none" for the second and third when fewer cars remain. There is no free N-way ordering.
- The offer is one choice among six fixed options (asking price, 3/5/8/12% under, none). The graph does no
  arithmetic. Code turns the step into dollars and checks the bounds.
- Everything else is v3's text, word for word, apart from the role sentence (adds a reseller) and the output
  paragraph. The prompt is still plain paragraphs with no step list and no JSON schema.

## Create

Paste `decide-graph-v4-prompt.txt` (nothing else) into console.openserv.ai → Graphs → New graph. Graphs can only be
created in the console UI; the console API rejects API keys. The generator should keep the v3 input schema
(`src/server/serv/find-decide-graph-input-v3.schema.json`). If it generates a different input schema, copy it next
to the v3 one and add a builder before switching production. `SERV_GRAPH_FIND_DECIDE_INPUT=v3` forces the v3 input
for an unknown id.

## Switch on / roll back

| Env name | Value | Effect |
| --- | --- | --- |
| `SERV_GRAPH_FIND_DECIDE_V4_ID` | v4 `gr_` id | Find uses v4; unset → `SERV_GRAPH_FIND_DECIDE_ID` (v3) |
| `SERV_GRAPH_RESALE_DECIDE_V4_ID` | v4 `gr_` id | Resale and Deal Radar use v4; unset → `SERV_GRAPH_RESALE_DECIDE_ID` (v3) |

Both are unset by default. Removing the v4 name is the whole rollback; no code change is needed.

## Input (v3 schema, plus one requirement line)

The run input is the v3 input (`shopper_requirements`, `permitted_car_keys`, `cars` with slots `car_1`…`car_5`,
`evidence_records`). When the configured id is a v4 id, `shopper_requirements` gains one line:
- Find: once the pick is settled, name the second-best and third-best car by slot (or none), each with a reason.
- Resale: the same for flips, plus the offer step (asking price, 3%, 5%, 8% or 12% under) with its reason. The line
  says that our software turns the step into dollars and drops it if it is above the buyer's maximum price, and that
  the offer is an example, never a seller quote.

v3 input is unchanged when v3 is configured.

## Output

After v3's four lines (`Pick`, `Action`, `Confidence`, `Review`):

```
Second: car_4 — why it is second        (or: Second: none)
Third: car_1 — why it is third          (or: Third: none)
Offer: 5% under — why this step         (asking price | 3% | 5% | 8% | 12% under | none)
<one or two sentences on the pick>
Evidence: <ids>
```

Also read:
- The earlier forms: `Rank n: <slot> — reason` and a whole-dollar `Offer: 14250 — reason`.
- The console's option ids for the offer step (`asking_price`, `5_percent_under`, `five_percent_under`) read as the step they
  name (live Flip 14).
- JSON: `second` / `third` / `runner_up` fields (a slot, or an object with a slot and a reason, or a separate
  `second_reason`), a ranking-like array, and an offer field holding a step or an amount.

Second, third, ranking and offer fields are never read as the pick or its reason. Reader: `src/domain/decide-graph-v4.ts`.

## Partial ranking

The graph ranks only its top three: the validated pick is #1, then Second and Third. Every other car keeps the
search agent's order. The trail's "Ranking" note says so ("The review graph ranked its top 2 of the 5 cars it
compared; the other cars follow the search agent's order."). Each results page has a line over the cards saying the
same (`shownRankingNote`).

## What code checks (graph decides, code validates)

- The pick is validated exactly as in v3. Code never swaps the car and only lowers the action.
- Ranking: every id must be a slot or key from this run's input. One unknown id rejects the whole ranking, the page
  falls back to the search agent's order, and the trail says why. "none" is skipped, and duplicates keep their first
  place. The published car is always shown first.
- Offer (Resale, only when the final action is buy or negotiate): the step must be one of 0/3/5/8/12 percent under,
  and code works out `round(ask × (1 − step/100))`. A dollar amount is also accepted. The result must be above zero,
  not above the asking price, not above the buyer's maximum price, and not under half the ask. Anything outside
  these bounds is rejected, never clamped. When the ask is unknown, a step cannot be turned into dollars. In both
  cases the card shows the profit math's example offer and the trail says why.
- Math stays in code: the card shows the profit range at the graph's offer (only the purchase price and its sales tax
  move; `profitAtOffer`) and the target statement for it.

## Where it shows

- Resale card: "Suggested offer $X (example, not a seller quote): <graph reason>. At this offer, profit after costs
  is about … <target statement>". Alternatives: "Ranked #n by the review: <graph reason>".
- Find cards: the graph's reason for the second and third car.
- Both pages: the line over the cards on what the graph ranked and what follows the search agent's order.
- Decision trail: "Ranking" (where the order came from) and "Offer" (the graph's offer, or why the profit math's
  was used).

## Slot ids never reach the page

The graph answers in slots (`car_1`…`car_5`, in any case). All graph-authored text goes through
`src/domain/graph-slot-names.ts` before display: the pick reason, the decision text, the Second and Third reasons
and the offer reason. That module renders each slot as the car it stands for, using this run's slot map: "the 2022 Honda
Insight". The ask is added only when two cars share year, make and model ("the $18,888 2026 Mitsubishi Outlander
Sport"), and the mileage when they also share the ask. A slot that is not in the map becomes "another car". The input's
slot line also asks the graph to name cars by year, make and model in its sentences.
