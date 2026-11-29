# Decide graph v4 (Find and Resale)

v4 adds two decisions to v3 (`gr_28beee6b8bffe5a9`): the graph ranks every car it was given, with a short reason
per car, and for a flip it proposes the example opening offer for the chosen car, with its reason. Pick, action,
confidence, reason and the self-review stay exactly as in v3. v3 and v2 (`gr_3d039bd8de63381a`) stay as rollbacks.

## Create

Paste `decide-graph-v4-prompt.txt` (nothing else) into console.openserv.ai → Graphs → New graph. Graphs can only be
created in the console UI; the console API rejects API keys. The prompt keeps the v3 shape (plain paragraphs, no step
list, no JSON schema) and the v3 input description, so the generator should keep the v3 input schema
(`src/server/serv/find-decide-graph-input-v3.schema.json`). If the console generates a different input schema, copy
it next to the v3 one and add a builder before switching production; `SERV_GRAPH_FIND_DECIDE_INPUT=v3` forces the
v3 input for an unknown id.

## Switch on / roll back

| Env name | Value | Effect |
| --- | --- | --- |
| `SERV_GRAPH_FIND_DECIDE_V4_ID` | v4 `gr_` id | Find uses v4; unset → `SERV_GRAPH_FIND_DECIDE_ID` (v3) |
| `SERV_GRAPH_RESALE_DECIDE_V4_ID` | v4 `gr_` id | Resale and Deal Radar use v4; unset → `SERV_GRAPH_RESALE_DECIDE_ID` (v3) |

Removing the v4 name is the whole rollback; no code change.

## Input (v3 schema, plus one requirement line)

The run input is the v3 input (`shopper_requirements`, `permitted_car_keys`, `cars` with slots `car_1`…`car_5`,
`evidence_records`). When the configured id is a v4 id, `shopper_requirements` gains one line:
- Find: rank every car best to worst, each with a short reason.
- Resale: the same, plus "for a buy or negotiate, propose an example opening offer in whole dollars with its reason;
  not above the asking price or the buyer's maximum price; an example, never a seller quote; our software computes
  the profit at your offer".

v3 input is unchanged when v3 is configured.

## Output

After v3's four lines (`Pick`, `Action`, `Confidence`, `Review`):

```
Rank 1: car_2 — why it leads
Rank 2: car_4 — why it is second
…
Offer: 14250 — why this opening offer        (or: Offer: none — why)
<one or two sentences on the pick>
Evidence: <ids>
```

A JSON reply is also read: an array under a ranking-like key (`ranking`, `alternatives`, `order`…) whose items carry a
key or slot and a reason, and an offer-like field (`offer`, `offer_usd`…) with an offer reason. Ranking and offer
fields are never read as the pick. Reader: `src/domain/decide-graph-v4.ts`.

## What code checks (graph decides, code validates)

- The pick is validated exactly as in v3; code never swaps the car and only lowers the action.
- Ranking: every id must be a slot or key from this run's input. One unknown id rejects the whole ranking; the page
  then lists the other cars in the search agent's order and the trail says why. Duplicates keep their first place.
  The published car is always shown first.
- Offer (Resale, only when the final action is buy or negotiate): a whole-dollar amount above zero, not above the
  asking price, not above the buyer's maximum price, not under half the ask. Outside these bounds it is rejected,
  never clamped; the card then shows the profit math's example offer and the trail says why.
- Math stays in code: the card shows the profit range at the graph's offer (the purchase price and its sales tax
  move, nothing else; `profitAtOffer`) and the target statement for it.

## Where it shows

- Resale card: "Suggested offer $X (example, not a seller quote): <graph reason>. At this offer, profit after costs
  is about … <target statement>". Alternatives: "Ranked #n by the review: <graph reason>", in the graph's order.
- Find cards: in the graph's order, each with the graph's reason for that car.
- Decision trail: "Ranking" (where the order came from) and "Offer" (graph's offer, or why the profit math's was used).
