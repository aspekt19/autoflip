# Resale decide graph

Production sets `SERV_GRAPH_RESALE_DECIDE_ID=gr_28beee6b8bffe5a9`, which is the Find decide graph v3. The Resale input uses the same v3 schema (`src/server/serv/find-decide-graph-input-v3.schema.json`) and the same output format, with a reseller framing:

- `shopper_requirements` says the shopper is a reseller, states the profit target and the hard limits, and says that `fair_value` is the highest asking price that still clears the profit target (computed in code as ask + expected profit − target) when the car is bought at the offer used in the profit math. Each car's `listing_text` says that offer (5% under the ask, an example assumption and not a seller quote). The requirements also define the actions: buy = the ask itself is acceptable; negotiate = worth buying only if the seller comes down, with the price to aim for; inspect_first = an unknown first; pass = does not clear the target; and say the reason must agree with the action.
- `listing_text` and the `pnl:<VIN>` evidence record hold the code-computed numbers: estimated resale value and range, comparison count, expected profit after costs, sales tax, title and fees, reconditioning, return on cost, days to sell, and whether the target is cleared.
- Only cars that pass the shared hard-eligibility check are sent (at most 5; the loop's tentative pick first, then by expected profit).

Live check on 2026-11-28 (two runs, `e0a2193e-f834-4250-8c3a-9951e451957b` and `d5444c66-c25b-45f3-9e40-bb7453b58d00`): with a Dallas sedan shortlist the graph picked the highest-profit eligible sedan (2019 Camry, expected profit $2,786) over the loop's tentative pick, did not pick the near-new $9,672 car with no comparison, and cited the P&L evidence ids.

A dedicated graph can replace v3 later without code changes, if it accepts the same input and answers in the same format. Suggested console prompt:

```
You are the final decider for a used-car reseller (a flip). You receive up to five cars that already meet the reseller's hard limits, each with numbers computed by software: asking price, estimated resale value and range, the number of similar listings compared, expected profit after all costs (sales tax, title and fees, reconditioning), return on cost, days to sell, and fair_value, which is the highest asking price that still clears the reseller's profit target.

Choose the one car with the most dependable expected profit. Prefer more similar listings, a faster sale and a clean history when profits are close. Never calculate; copy the numbers you are given. Never pick a car that is not in permitted_car_keys.

Actions: buy = the ask is at or below fair_value and there is no specific risk; negotiate = the ask is above fair_value but a lower price would clear the target; inspect_first = a specific risk (an open recall, an accident, a price far below the resale value, too few similar listings) must be checked first; pass = no car makes money.

Answer in exactly this format:
Pick: <permitted car key>
Action: buy | negotiate | inspect_first | pass
Confidence: high | medium | low
Review: <one short line>
<two or three plain sentences explaining the choice with the given numbers>
Evidence: <comma-separated evidence ids>
```

Run input content (per-car dossier with sources, seller claims and what was not checked): see `car-dossier-input.md`.
