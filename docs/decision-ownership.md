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

## Flip: the graph reviews every eligible car (Nov 30, 2026)

The decide graph has five slots per call (car_1..car_5), and no new console graph is needed. Before this change, the graph only saw the first five eligible cars in the search agent's order. The rest were listed in the agent's order without the graph ever looking at them. In round 7 Flip (`run_273ff1f986a74159902c`), 8 cars passed the hard limits and the graph saw 5 of them.

Now a Flip search (chat and job; Deal Radar is unchanged) runs a two-level knockout with the same graph (`src/domain/graph-review-plan.ts`, `decideResalePick({ reviewAll: true })`):

| Step | Who |
| --- | --- |
| Which cars are eligible | code hard limits, including facts read from seller pages (one parallel read of every car under review) |
| Split into groups | code, by a general rule: the agent's order, dealt round-robin into groups of at most 5, so the agent's strongest cars land in different groups |
| Group winners | graph, one call per group, run in parallel; every answer goes through the same checks as v4 (an unknown or ineligible pick is rejected, never replaced) |
| Final pick, action, confidence, second, third, offer | graph, in a final call between the group winners |
| Caps on the action, profit math, offer dollars | code, as before |

Limits and timing:
- At most 25 cars are reviewed: 5 groups of 5 give 5 winners, which is exactly one final call. That means at most 6 graph calls per Flip instead of 1. Cars past the cap are counted and named as not reviewed.
- Prod functions have a 300 s `maxDuration` (chat hop cap 285 s). The graph timeout is 90 s. Live v4 calls took 12–65 s.
- (Superseded by "Live Flip 10" below: a Flip decision is now always parked.) The full review needed `RESALE_REVIEW_ALL_MIN_MS` (about 175 s) left: 30 s for comps, 40 s for seller pages, two rounds of at least 45 s each, and a 15 s safety margin. With less time left after the search, the chat and the job park the decision for the next hop (the existing `pendingDecide` path), which starts with the full budget.
- Each group round gets min(90 s, half the remaining time); the final round gets what is left, up to 90 s. If a group round would get less than 45 s, only the first five cars get one round, and the note says so.

Explicit degradation:
- A group that times out or gives an unusable answer is named on the page and in the trail, for example "Group 2 (4 cars) was not reviewed: the graph timed out." Its cars are not counted as reviewed. The final runs on the other winners.
- If only one group answers, that group's answer is the decision, and the note says so.
- If no group answers, the decision is an explicit fallback ("no group round of the review graph returned a usable answer").
- If the final round fails, the decision is the usual fallback, with every group round still in the trail.

What the page and the run show:
- A "Graph review" line: "The review graph reviewed N of M eligible cars: G group rounds of up to 5 cars, then a final round between the W group winners."
- Each card says whether it was ranked in the final, reviewed only in its group round, or not reviewed.
- Every round is its own SERV step ("Review graph group k of G") with its own response id. The run record's "Choose a car" step keeps all of them (`responseIds`).

Find still sends one shortlist of five to the graph. Its decide path is separate code (`find-graph-decide.ts`). The plan module is shared and generic, so Find can use the same knockout in its own change.

## Flip review: retries, exact failure reasons, as many rounds as the cars need (Nov 30, 2026)

Round 8 Flip (`run_0eb9643973a240919000`) had 32 eligible cars. The graph decided: C-HR XLE 2021, final round response `843ab35d-…`. But group 5 (5 cars, response `1e119825-…`) shows "the graph did not answer", and 7 cars were past the 25-car cap. The cause of group 5 cannot be proved from what was stored, because the code kept only that phrase:
- SERV answered with a request id, so the call reached SERV and got HTTP headers back.
- "Did not answer" (not "timed out") meant one of these: an HTTP error status, a pause for a tool call, an empty answer, or a timeout while the body was still arriving. `runServGraph` swallowed an abort during the body read and reported it as an empty answer.
- The run's status, time and SERV error text were thrown away. Vercel runtime logs for that request stop at 22:28:54 UTC (loop searches only), and the graph path logged nothing.
- The same SERV run is visible in the OpenServ console Runs panel under that id.

Changes:
- **Exact reasons.** A failed round now records and shows the class, HTTP status, time taken and SERV's own error text, for example "SERV rejected the call (HTTP 429, after 1.2 s: …)" or "the graph timed out after 90.0 s (limit 90.0 s)". Each round also writes one `[resale_decide] graph_round …` log line. A timeout during the body read is reported as a timeout.
- **One retry.** A failed round (any round, the final included) is retried once when the time left still covers the retry and every later round at their minimum. The trail keeps the failed first attempt as its own step with its response id, and the note says "Group 5 failed at first (…) and answered on the retry" or "… was not reviewed: … (also on the retry)".
- **More coverage.** The knockout now runs as many rounds as the cars need: 1 round for up to 5 cars, 2 for up to 25, 3 for up to 125 (the cap). Every round of groups runs in parallel and gets an equal share of the time left, at most 90 s and at least 45 s. If the time left cannot give every round its minimum, the review covers the most cars that fit in fewer rounds (125 → 25 → 5), and the note says how many were left out and why. For round 8's 32 cars: 7 groups, then 2 second-round groups, then a final, which is 10 graph calls.
- **Parking the decision.** (Superseded by "Live Flip 10" below: always parked; the constant is gone.) The full review parked the decision for the next hop unless `RESALE_REVIEW_ALL_MIN_MS` (about 220 s) was left: 30 s for comps, 40 s for seller pages, three 45 s rounds and a 15 s safety margin. The next hop starts with the full 285 s.

The knockout runner (`runGraphKnockout` in `src/domain/graph-review-plan.ts`) is generic: Find can call it with its own round function.

## Flip coverage and per-round audit (round 9 fixes, Nov 30, 2026)

Round 9 Flip (`run_d3dbbc6a157c4dd0ab05`) made one search for several makes and got 20 + 19 = 39 rows, because the provider returns at most 20 rows per call even when asked for 50. 28 of them were comps above the budget, so only 8 cars were eligible. Round 8 made 4 searches, one per make, and had 32 eligible. Coverage depended on how the agent phrased its search.

**A. Search coverage is structural (shared by Find and Flip).**
- `search_listings` (`src/server/find-agent/tools.ts`) calls `autodevSearchCoverage` (`src/io/autodev.ts`). It splits a list of makes into one request per make. Each make is searched with both sorts, and pages continue while the provider returns a full page of 20. A slice stops on a short page, on a page with no new VINs (this also covers a provider that ignores `page`), at 3 pages, at the call cap, or when the deadline is near.
- Inventory is requested only up to the budget. Comps above the budget (up to 5% over) come from one separate page per make, so they no longer take shortlist rows. The hard-limit filter (`find-hard-eligibility.ts`) is unchanged.
- Bounds: at most 24 provider calls per tool call and 48 per request hop, up to 8 calls at once, and a deadline check before each wave. The decision is always parked for its own request (see "Live Flip 10" below).
- The result has a `coverage` block (makes, provider calls, rows per page, `page_limit_hit`) and a note. The note says "Page limit hit…" when a slice stopped on a cap, so the agent knows it can narrow its search or ask for the next page.
- The VIN identity decode is still capped at 300 VINs per run, and very large markets can still hit the call caps. When that happens, `page_limit_hit` says so.

**B. One audit step per graph round.**
- Every group round adds its own `review_round` journal step. The step records the response id, the cars it saw, its outcome, how long it took, and any retries. A failed first attempt is kept with its own response id. The seal therefore covers every round, not only the final one.
- The saved review (`agentVerdict.review.rounds`) keeps each round's fields: id, status, cars, winner, failure reason, first failure, attempts, duration and per-attempt times.
- The `n=` log counter is taken before the call is awaited, so parallel rounds no longer share a number.

**C. The page says what the graph decided.**
- When the graph makes no offer, the card shows the profit math only: "Profit math: buy price ~$X (assumed N% under the ask; not an offer)" and "Highest asking price that still reaches your $T profit target: $M". It no longer shows "Offer ~$…".
- The run page heading follows the graph's action. An inspect-first pick is "Pick · Inspect first" (as on the chat card), never "No flip worth it here". The run page also shows the review coverage note and the target line.
- The brief is shown as readable sentences (Budget, Where, Must have, Nice to have, Things to know), not raw `Hard: make=…`.
- `second_pass` is "agreed" only when the graph chose the search agent's car and action. Otherwise the record now says what differed, for example: "It chose the same car as the search agent but changed the action from Buy to Inspect first." In round 9 the cars were the same and only the action changed, so "disagreed" was correct, but the record did not say why.

## Live Flip 10: the model screens every car, the graph decides on its shortlist (Nov 30, 2026)

Run `run_2bb9fa7c6adc4800a796` (after #272) found 718 cars; 194 broke a hard limit (187 accident or title, 7 over
budget), so 524 were eligible. The graph reviewed none of them. The final round timed out after 68.1 s, and the
search loop's pick was published as a fallback.

Root cause. These are timings from the request records (UTC+3):
- Request 1 (10:20:19–10:21:20) ran the search and paused at about 62 s, because a SERV call must not start with
  less than 210 s left.
- Request 2 started at 10:21:20. Its final loop call began at 10:21:36. The log is then silent until 10:24:06.
  The CPU spent that time pricing the comparisons (see below), after a VIN decode of up to 72 s.
- Comps were looked up at 10:24:06 (4 calls). Seller pages were then read for 129 cars from 10:24:07 to 10:24:42.
- The graph started at 10:24:42 with 68.1 s left in the 285 s step, and it timed out.

The "is there time to park?" check ran right after the loop, when about 220 s still seemed to be left. Enrichment
inside the decision then used about 200 s. The knockout cap shrank to one round of 5, and that round starved.

What changed:
- **The model chooses freely and writes down why (owner t755u).** If more cars are eligible than one graph call
  takes, one SERV call (`resale_screen`, the shared BASE_MODEL, 1M context, strict JSON, 90 s) gets every eligible
  car. They arrive as a compact table, one line per car:
  - id, year, make, model and trim
  - ask, miles and distance
  - profit low, mid and high
  - the number of similar cars compared
  - accidents, owners and title
  - drivetrain
  - the VIN decode's body class, curb weight, wheelbase, seats and weight class

  The call also gets the shopper's own words. It returns a shortlist of 5 to 10 cars, with a reason for each, and a
  note on why the others were left out. Code builds the table from computed facts and does not rank or filter the
  table. Code checks only that each key is one of the table's cars. A key that is not is ignored and named in the
  journal, never replaced. The table is capped at 1,500 cars, and the note gives the count left out.
- **Slow facts only for the shortlist.** Seller pages, at most 10 cars in 2 batches, are read after the screening.
  The hard limits run again on what the pages say. A car that breaks one is set aside before the graph sees it.
- **The graph decides with the v4 contract.** One call takes a shortlist of up to 5 cars. A shortlist of 6 to 10
  needs two groups and a final, which is 3 calls.
- **Why not one graph call over all cars.** The console builds decision nodes that choose among a fixed set of
  options (`decide-graph-v4.md`), and v4 has five slots, `car_1` to `car_5`. A screening graph would need the
  input described above, a free-length list of keys copied from the input with a reason each, and a note on the
  rest. The console cannot do that today, so the screening runs as a SERV profile call. If the console can build
  such a graph, create it in the console UI and point the screening at its id.
- **Search and enrichment cannot starve the decision.** A Flip decision is always parked after the search, so it
  starts in its own request with the full 285 s. The screening starts only with its full 90 s; otherwise it runs at
  the start of the next request. Every graph call of the review starts only with its full 90 s, retries included;
  otherwise it carries over to the next request. Progress travels with the parked search, which is stored
  gzip-compressed (`pendingDecide`, `review`). Twelve requests is a safety stop, not a budget: past it the run
  closes as an explicit fallback.
- **Fallback when the screening fails.** If the call fails, times out or names no valid car, the graph's own knockout
  reviews every eligible car across requests. That is 10 calls at once, with seller pages only for the cars still
  in the running, and a cap of 625 cars (5^4). At 524 cars that is 132 graph calls (105 + 21 + 5 + 1), and the
  review note says why the screening was not used.
- **The pricing was quadratic.** The comparison ladder estimated every comparable against every other one just to
  read the subject's own row, and the comparable pool was scanned for every car. Now only the subject's row is
  computed (`estimateFlipFor`), and the pool is indexed once by the same comparable rule (`comparablesIndex`). The
  results are the same, and the existing tests pass unchanged. In the 524-car test, pricing went from 71.8 s per
  request to well under a second.
- **Compact is not a code rule.** The search keeps every SUV. The decode gives no size class, only weight,
  wheelbase and seats. The shopper's words now reach the screening and the graph (`shopperWordsForGraph`), and
  they weigh size from those facts. Run 10's 524 cars, decoded again with vPIC, included:
  - Pilot 39, with 7 to 8 seats and a 111 in wheelbase
  - Sorento 37
  - Highlander 33, with a 109.8 in wheelbase
  - Santa Fe 27, plus 2 Santa Fe Sport
  - Telluride 20
  - 4Runner 11
  - Sequoia 10
  - Palisade 9
- **The chat shows the same cars as the run page.** The chat card no longer cuts the list to 8. The decision's
  shown list (the pick and 8 alternatives) is the only limit.
- **The trail says why a fallback decided.** A step that finished now carries a note on the run page: the
  fallback's reason, such as a timeout with its seconds and limit, and what the screening chose.
- **Journal and seal.** The screening is its own journal step (`triage`, model `serv:resale_screen`). It holds the
  response id, the time, every shortlisted car with its reason, the note on the others, and any ignored ids. The
  graph rounds follow, then the deciding step, and all of it is sealed with the decision.
- **Credit (observation, no change).** Run 10 was charged 1 credit for a published fallback pick
  (`shouldCharge = Boolean(best)`). Only a fallback that publishes no car is free, so the charge matches the
  written policy, even though the graph did not decide.


## Live Flip 11: the screening's documented choice is shown, and profit is at the graph's offer (Nov 30, 2026)

Run `run_6a2fed562720486c94d3` (PR #273 in prod). The screening model (`serv:resale_screen`, response
`chatcmpl-EprDZCt5OcGUEyIMgvxQfxpwg5cAn`) read all 527 eligible cars of 720 in one call (24.2 s) and chose 5, each
with a reason, plus a note on the rest; 0 ids ignored, all 5 keys are eligible VINs. Seller pages were read for the
shortlist only; one shortlisted car (an HR-V) was set aside on its page for accident/title history. Graph v4 run
`3cabb686-40fa-4ae8-813b-d2748d90786a` reviewed the 4 remaining cars in one round (66.1 s of 90 s), ranked the
Sportage #1, offered the $11,995 ask and said Buy / Low; that is published unchanged (no code cap).

Roots fixed (no per-model rules; code still decides nothing):

1. **The screening's reasons were invisible on the page.** The verdict now carries each shortlisted car's name
   with its reason (`review.screen.shortlist[].car`), and both the chat and the run page show a "How the cars were
   chosen" block in the main body: the coverage note, every shortlisted car with the screening's reason, and its note
   on the cars it left out (stored on the run as `screening`). The trail names set-aside cars from the search's
   listings instead of "no car".
2. **Cars the screening left out were labelled "Not reviewed by the graph (past the review cap…)".** The per-car line
   is now derived from the review's structure in one shared function (`resaleCarReviewNote`, chat and run page):
   ranked by the graph; not shortlisted by the screening (with its note); shortlisted then set aside; compared but
   unranked. The old coverage lines remain for runs with no screening.
3. **Profit was at an assumed 5% discount while the graph offered the ask.** Headline profit, the target check, the
   trail's "Profit target" and the run page summary are now at one price (`resaleProfitBasis`): the graph's checked
   offer when it gave one, otherwise the ask. The assumed discount is a second line labelled as an assumption. The
   graph (and the screening table) now read profit at the asking price, the base of every offer step, so its
   explanation and our math use the same figures. `fair_value` is now the highest buy price at which the middle
   estimate still reaches the target (`negotiated + (profit − target) / (1 + tax rate)`); the old figure
   (`ask + profit − target`) mixed the ask with discounted profit and was too high.
4. **The run page had no coverage line in its body** (only a hint under Sources) and lost its target line (the settle
   step dropped a summary its reason repeated). Both fixed; the page now says what the chat says.

## Live Flip 12: one price basis for profit and confidence (Nov 30, 2026)

Run `run_438d88a8081d4499936b` (PR #274): the screening read all 527 eligible cars, the graph decided, no fallback.
Left over: the per-car confidence said "Lowered from High: conservative (low-end) profit $1,406 misses the $1,500
flip target" on the CR-V while its profit line at the ask said low $574 (Sportage at $12,398: $919 vs $274).

Root: `buildResaleCandidatePnl` computed every profit, the sales tax and the low-end confidence cap at an assumed
5% discount (`negotiatedOfferUsd`); #274 only restated profit at the ask on the card, so every other reader of the
row (the confidence cap, Radar alerts, the search agent's P&L card, the settle report's all-in) still used the
discounted figure. Fix at the source: the row's profit, ranking profit, ROI, sales tax and confidence cap are at the
asking price; `profitAtOffer` moves them from the ask to any other price (the graph's offer, or the assumed discount
for the labelled secondary line). The cap sentence names its price ("… at the $16,500 asking price …"), and the card
restates it at the graph's offer when the graph offered less (`confidenceBasisAt`; the label is never raised).

## Live Flip 13 (run_4f08fcfabd664b328712)

- **The display follows the screening's documented judgment.** Each car gets a role from the screening output
  (`resaleReviewRole`: pick / shortlisted / not shortlisted). Cars the screening left out are listed apart under
  "Not shortlisted by the screening model", with no profit headline, and are not counted in the header
  ("1 pick and N shortlisted alternatives"). Alternatives are ordered by graph rank, then shortlist order
  (`orderByReview`), never by profit. Saved runs derive the roles from `run.screening.picks`. This is display only;
  the decision is unchanged.
- **A car set aside between rounds is named.** `prepareRows` records the car, the hard limit, and the late fact with its
  source (the seller page's quoted title claim and host, or the feed's accident count/title brand) in
  `agentVerdict.review.setAside`. The chat and the run page show it in the coverage block. Saved runs that predate
  this name the car and say that the exact fact and its source were not recorded.
- **Trim and year identity come from the VIN decode.** When the listing has an NHTSA vPIC decode, confidence is lowered
  only when the decode contradicts the feed (`vinIdentityCheck`). The page address text no longer lowers it. Each
  source's value is listed as a risk line. The old page-address check remains only for cars without a decode.

## Live Flip 14 (run_f711eb55129c44c99ebe)

- **Money labels have one meaning, and quoted figures are checked.** The shared v4 graph prompt compares the ask with
  "fair value". In the Resale input, `fair_value` is the maximum buy price for the profit target, but nothing in the text
  the graph reads said so. The graph called the $14,600 resale estimate the car's "fair value", and the shopper wording
  then turned that into "maximum buy price ($14,600)" (the computed figure is $11,261). Now the listing text says that the
  fair value for a flip is the maximum buy price, and that the resale estimate is not a fair value. The evidence record
  is `max_buy:<key>`, and the requirements ask the graph to quote each figure with its label.
- **Number check (`prose-money-check.ts`).** Every dollar figure whose words name a computed figure (asking price, maximum
  buy price, resale estimate, profit, target, costs) is compared with the computed figures. This covers the graph's
  verdict, its ranking reasons, its offer reason, and the screening reasons. When the time left covers a full round, a
  mismatch gets one more graph call with the mismatch pointed out, and the graph's second answer is used. Any mismatch
  that remains is shown in "How the cars were chosen" and in the trail, with both numbers. The model's text is never
  rewritten, and a figure whose meaning the words do not name is not judged. Who decides is unchanged.
- **Offer option ids.** The console answers `Offer: asking_price`. The reader now normalizes option ids (`_`, number
  words) to the step they name. Previously it fell back to "the graph's offer was not a number".
- **Links come only from the car's own listing, and only real listing pages are read.** At ingest, a feed link is kept
  only if it is an absolute http(s) URL (the feed sent `#-7373939429309324991`). The seller-page reader opens only a
  direct listing page of the car (`sellerPageLink`). A Carfax history page, an aggregator search page or a non-URL is
  not read, and the reason is recorded. Each reason now carries a count (`unreadCounts`). Previously the three-reason
  list hid the timeout. Chat and run-page cards share `carListingLink`: a Carfax page is never presented as the car's
  listing. Joins that fell back to the first row (run-sync offer subject, single-car claims) now join on the car only.

## Live Flip 14 follow-up: hard limits come only from the confirmed brief's structured fields (Nov 30, 2026)

- **E. "No title problems" became an accident ban.** `briefForbidsAccidents` matched `/title/` plus `/no/` in the brief's free-text rows, and `findHardConstraintRejection` then dropped every car with `accidentCount > 0` (184 cars in run 14). Root cause: code derived hard limits from the brief's words. Now `submit_brief` (Find and Resale) has a required `limits` object (`src/domain/brief-limits.ts`): `excludeTitleBrands`, `excludeAccidents`, `makes`, `bodyStyle`, `milesMax`, `yearMin`, `yearMax`, `minProfitUsd`, `radiusWidened`. It is validated at the boundary, and the brief card the shopper confirms shows it as "Hard limits we enforce". The card always states both history limits. Code enforces only these fields; the free-text rows are the shopper's words for the model and the graph.
- **Same class, also moved:** body, mileage, year and make limits were read from row key names plus number parsing (`BODY_KEYS`, `MILES_KEYS`, `firstNumber`, `splitConstraintList` on a make sentence). The profit target was a `/profit|margin/` key plus a dollar regex (`briefTargetProfitUsd`). The radius widen was a `/radius|distance|nationwide|widen/` regex over agreed relaxations, in both loops. The run page's pick check was `carViolatesNoAccidentBrief` over the run note. The search spec's `titleClean` rule rejected accident cars. All of them now read the structured limits, or the run's stored `inputs.limits`. Explicit form fields still win over the brief.
- Accident history of a car the brief does not exclude stays data. The screening table and the graph's dossier show it; it is not a filter. Breaking a limit is now one of two separate reasons, `accident` or `title_brand`, instead of one `history` reason.
- Briefs and runs saved before this change have no `limits`, so code enforces none of their old word-derived limits. The graph still sees their words.
- **"Relaxed: search_1/2".** When the model listed no relaxations, code wrote every `search_listings` call up as a relaxation (`synthesizeRelaxedConditionsFromSearches`). Removed: only the model's own relaxations are kept, and searches are journaled on their own.
- **serv_spend said 5 calls; the run made 7.** It was set when the search loop finished and never updated after the screening and the graph. The decide step now recomputes it from the final journal: loop, screening and graph, the number-check retry, and seller-page readings.
- **C, offer.** The console graph returns free text, and its output cannot be changed outside the console UI. So the offer is now a closed option set read at the boundary: `asking_price`, `3_percent_under`, `5_percent_under`, `8_percent_under`, `12_percent_under`, `none`, or the console prompt's own words for the same options. The input's requirements ask for the ids. Anything else is reported as written ("… is not one of the offer options"); the list of spelled-out numbers was removed. A structured offer field in the graph's own output would need a console edit.

## Live Flip 15 (run_013ae374a2644e9e8ab2): code intervenes only where it must (Nov 30, 2026)

**What happened.** The run stopped within a minute of Confirm with "no car met the hard limits". The brief's limits
were not the cause ("compact SUV" mapped to SUV, makes were a list, the profit target was not a filter). The listing
provider refused every search with HTTP 429 (Auto.dev free-tier monthly quota exhausted), and the pipeline told that
as an empty market: the decision's fallback said "no car met the hard limits", the search step was marked ok
(`run.ts`, any query count = ok), and the page showed "We compared the cars that came back" and "We chose a car" for
cars that never existed. The brief card also showed raw field names ("Hard: makes=…", "Min profit usd: …").

**Root fixes.**
- `domain/search-outcome.ts` counts what the search produced from the loop's journal: searches, provider refusals,
  cars found, cars left out per hard limit. A provider that refused every search is "no cars were searched: the
  listing provider refused all N searches (HTTP 429: …)", never "no car met the hard limits". The provider's text is
  read from its body's `error` field only (emails removed). The run's search step is `failed` (`search_failed`), the
  page shows the counts, and a run with no car shows no compare or choose step.
- Code intervenes only where it must (Yura): tools, arithmetic, explicit objective limits, timing/budget safety and
  output shape. `brief-limits.ts` types every limit as `objective` (makes, miles, years, title brand, accidents,
  radius agreement; budget and radius are on the brief), `judged` (body, size, use: "compact SUV") or `decision` (the
  profit target, weighed after the P&L). Hard eligibility reads only `ObjectiveLimits`.
- Removed places where code decided instead of SERV:
  - body as a code filter (`find-hard-eligibility`, the brief's `bodyStyle` limit, the job form's body field, the
    Deal Radar watch's body filter): body fit is judged by the screening model and the graph;
  - `capResaleDecision` overriding the graph's action/confidence (price risk, unknown profit, profit ≤ 0, park-it
    recall) and unpublishing a loss: these are now warnings shown next to SERV's decision ("Check before buying");
  - Find: `publishFindDecideConfidence` and the accident cap rewriting the graph's action/confidence, and the same
    guard on the loop's own pick: the facts are added as reasons, the action stands;
  - `validateFindSubmitPicks` sending the loop back to search another body family: what to search is SERV's choice.
- Kept, and why: the shape check that a pick is one of the cars given; the objective hard limits and the publish
  gate that re-checks them; placeholder prices (an ask under $1,000 or far below the market is not a real price, so
  no P&L can be computed from it); the P&L's own estimate dependability label (arithmetic about the data, shown to
  the graph as input); Deal Radar's profit threshold (the watch's explicit alert setting, applied only to Radar
  runs to spend no graph call when no car can alert; Flip and Find never pass it); timing and call budgets.

## Live Flip 16 (run_1349a02992f04922984b): the roots behind "profit unknown" (Dec 1, 2026)

**What happened.** 831 eligible cars, 5 shortlisted, 4 reviewed; the pick (2017 Kia Sportage SX, $12,713, Inspect
first, Low) and almost every card showed "profit unknown" and "0 similar listings", although the scan held other
Sportages and 35 2010–2016 CR-Vs.

**Root fixes.**
1. *Comps coverage.* The comps are matched on the VIN decode only, and the run's resolver stopped after 6 vPIC POSTs
   (300 VINs). Every VIN past that got no answer, and the decide step stamped those as "does not decode" (`null`),
   so they had no comparison and counted for no one else. The decoder is not the limit: re-decoding the run's 830
   eligible VINs, all 830 decode. Fix: a Flip run's resolver (`flipVinIdentityResolver`) decodes the whole scan
   (up to 40 POSTs = 2,000 VINs, 4 at a time, inside 30 s; vPIC is free), a listing already decoded at search time
   is not asked again, and a VIN that got no answer keeps "not looked up" (never `null`). Coverage on the saved run:
   before, 526 of 830 cars had a value (63%); after, 782 of 830 (94%) have at least 3 same-decode cars within 3 model
   years in the same scan (an upper bound: the ladder still drops bait asks and implausible rows). The ladder, the
   year windows and the trims are unchanged; no model-name rule was added.
2. *Title.* No VIN-level title source (NMVTIS) is connected; code can only leave out a brand the listing or the
   seller's page states. The brief card now says so, the graph is told that every unstated title is UNKNOWN (not
   clean), and the result carries a "Title" note counting the cars shown whose title is unknown.
3. *Number check.* The flagged "$14,495 as the expected profit" was the checker's misreading of the screening's
   correct sentence ("at an asking price of $14495 and a distance of 18 miles, but profit … unknown"): it took the
   label after the figure over the nearer one before it. The nearer label now names the figure. No graph retry ran
   because the line was the screening's reason, not the graph's (`retry: "none"`), and it was a false alarm.
4. *Search loop's tentative pick.* The note now says where that car went (left out by a hard limit, set aside, not
   shortlisted by the screening, or compared and not chosen), from the decision's own records, and the loop's own
   journal step shows the loop's pick and words instead of the graph's.
5. *Recalls.* The loop's `get_recalls_complaints` answer for a car's model year is carried onto that car's row
   (`domain/loop-recalls.ts`), so the risk line and the sources line read the same fact. A car nobody looked up is
   "not checked", a lookup that did not answer is "unavailable"; the dossier is authoritative for recalls on Flip.
6. *Deal Radar box.* The offer under a Flip result says what the pick showed: unknown profit is "unknown", not "no
   car reached"; Radar's threshold logic itself stays in Radar.
7. *Progress.* The in-search progress line carries the journal's counts (searches, provider failures, cars seen,
   evidence lookups), updated in place; "Search finished" names the cars and searches; the chat shows the elapsed
   time while SERV works.
- The job/API Flip path (`/api/resale/search/step`) now passes the search counts to the run page, like the chat.

## Live Flip 17 (run_508a79ce886c4428a59d): fewer code overrides, one meaning per word (Dec 1, 2026)

Pick: 2020 Honda CR-V EX AWD at $13,999, Negotiate, Medium; 856 cars seen, all 9 shown cars with comps. Roots of the
remaining defects (tests: `src/server/flip17-roots.test.ts`):

1. *Number check: redesigned, not patched.* The screening wrote "its $1257 mid after-cost profit trails the target
   despite a $1725 high estimate" (the car's mid and high profit) and the checker flagged "$1,725 as the profit
   target". Flip 16 had the same kind of false alarm. Attaching a label to a dollar figure by word distance cannot be
   reliable in free prose: "high estimate" is not a label, so the nearest one ("target") won. Options weighed:
   - *Better label rules.* Every fix covers one phrasing and breaks another; false alarms stay structural.
   - *Structured citation* (the model names the field for every figure). The v4 graph prompt is fixed in the
     console and answers in its own line format; code cannot require cited fields from it without changing
     who writes the prompt, and the screening's reasons would need a new format too.
   - *Chosen: membership.* A quoted figure is flagged only when it is none of the figures our software computed
     for any car in the review (ask, resale low/mid/high, profit low/mid/high, max buy price, target, tax, fees,
     repairs, all-in, the offer options' dollar amounts) nor a run figure (budget, target). A round figure is
     compared within the rounding it shows ("$1.3k", "$1,600" → half its unit); "$3.9k" is now read with its
     decimals. The contract tells the model to copy figures, never calculate, so a figure outside this set is
     invented or calculated, which is exactly what the check is for. False alarms on correctly copied figures are
     impossible by construction. What it no longer catches is a real figure under the wrong word (Flip 14's
     "$14,600 fair value"): that is a wording problem, handled where it starts (the input contract, root 3), and
     every card shows each figure next to its own label. The line now reads "the text quotes $X, which is not any
     figure our software computed for the cars in this review"; the one retry of the graph is unchanged.
2. *RAV4 "Lowered from High … misses the $1,500 flip target".* Code did it: `resale-pnl` capped the estimate's
   confidence when the low-end profit missed the target (and `clampResalePublishedConfidence` did the same on the
   job path). The target is the reseller's judgment, which SERV weighs; the cap and its helpers are removed. The
   miss is still stated on the card's own profit-target line. The card now says who set each confidence: "(our
   profit math's data check)" for the estimate's label, "(the review graph's rating for this pick)" for the pick.
3. *"A fair-value figure was not provided".* `fair_value` (the max buy price, $16,313 here) was in the input,
   but our requirements said "fair_value is not a market value … Never call the maximum buy price a fair value",
   while the fixed v4 prompt decides Buy/Negotiate by comparing the ask with "fair value". The graph resolved the
   contradiction by saying no fair value was given. The requirements now say that every "fair value" in the
   graph's instructions means the `fair_value` field (the max buy price for the profit target), that it must
   compare the ask with it, and never call it missing when it has a number; in prose it names it "maximum buy
   price for the profit target". No offer is forced in code.
4. *Run page frame.* The verdict heading used the Find word table (`negotiate` → "Fair price"); every car's summary
   used the price-gap sentence ("Priced below similar listings by $X (after costs)") for a profit number. The run
   page now uses the chat card's words (`resaleActionWord`: Buy, Negotiate, Inspect first, Skip) and the chat
   card's profit line (`resaleProfitLine`) at the same price basis, followed by the same profit-target line.
5. *HR-V "before the review" vs "between rounds".* The hard-limits note counted every dropped car "before the
   review", including cars the journal records as set aside late; the review note called every late set-aside
   "between rounds", including the ones set aside right after the shortlist. Each late set-aside now carries its
   stage from the journal (`after_shortlist` or `between_rounds`), and the hard-limits line, the review note and
   the per-car line all use `setAsideWhen(stage)`.
6. *Progress during decide.* Cheap, so added: the decision reports its real steps (hard-limit/VIN check started,
   screening done N of M, seller pages read N of M, review-graph round N started) to a separate KV key; the chat
   polls a read-only `peek` on `/api/resale/chat` every 5 s (owner only, never runs a turn) and shows the latest
   line under the timer. The key is cleared when the decide step returns. Find chat does not poll.

## Live Flip 18 (run_04472bb6578949cf91b2): the trail, the run page and the status say what the journal says (Dec 1, 2026)

Pick: 2022 Kia Sportage LX at $11,995, Buy, Low (the review graph's rating; a low end under the target is SERV's
judgment and stays). No number-check false alarm; set-aside stages consistent. Roots (tests:
`src/server/flip18-roots.test.tsx`):

1. *"The search looked through the listings and did not settle on a car to flip" next to a Buy.* The trail worded
   the search loop's own first pass (`Agentic Resale loop · pass`) as if it were the outcome. Each step is now
   rendered with what the journal records after it: when a later step is the final decision ("Decided by the
   review graph" or a labelled fallback), the loop step says "The search loop's first pass suggested no car (or a
   car). That was only a suggestion: the review graph made the final decision below."
2. *No profit line on the run page's pick.* `runReportModel` passed the whole card text, including our own profit
   line, through the prose offer alignment (`alignRenderedOfferMessage`), which drops sentences naming an offer
   whose amount is not in the offer label. "Profit after costs at the review graph's offer of $11,995: …" was
   dropped for the pick only (alternatives are at the ask). Only model prose is aligned now; the profit line and
   the target line are now stored as separate sentences (with a closing period) for new runs.
3. *Not-shortlisted links "with empty text".* Re-rendering run 18's stored cars shows a label for every host
   ("View listing on autonation.com", atlantabestusedcars.com, cobbluxurycars.com, vipkars.com); the list sits in a
   closed `<details>`, whose links have no rendered text until it is opened. No derivation change was needed.
4. *Progress lines.* "Screening done: X of Y" and "Seller pages read: N of M" were written, but the next start line
   ("Reading N seller pages…", "Review graph round 1 started") replaced them within milliseconds, so a 5 s poll
   never saw them. The last finished step now stays on the line next to the running one.

## Live Find 19 (run_3a86ed4a122e4ef4a689): Find and Flip share one evidence stage (Dec 1, 2026)

Pick: 2018 Toyota Prius at $12,995, Negotiate, Low, decided by the review graph. Roots (tests:
`src/server/find19-roots.test.tsx`, `src/server/find19-chat.test.ts`):

1. *VIN decode "Not checked" and "0 of 5 cars valued".* Find's tools built a run resolver capped at 6 vPIC POSTs
   (300 VINs) while Flip's decodes the whole scan; Find never decoded the scan again at decision time and never
   fetched extra same-model listings. The Prius VINs were never decoded (none in the VIN cache), so the pick had no
   identity, and the scan held one other Prius. Find and Flip now run the same stage (`src/server/scan-evidence.ts`):
   one whole-scan resolver per turn (`scanVinIdentityResolver`; `runVinIdentityResolver` has the same caps),
   `decodeScanIdentity` before the decision (picks first; a VIN with no answer stays "not looked up"), and
   `topUpSameModelComps` through Flip's comps fetcher for the cars a shopper may be shown (the search agent's
   shortlist and the first eight ranked) that have fewer than 5 similar listings. Extra listings are pricing data
   only (`compsPool`), never candidates. The loop's recall, complaint and crash-rating answers now ride on Find's
   cars (`loopGovFacts`, the Find counterpart of Flip's loop recalls), so the dossier no longer says "not checked"
   for lookups the loop made. Seller pages were already shared (`productionSellerTextEnricher`). Where the modes
   differ is only the goal: Flip prices resale, Find prices the purchase.
2. *Transparency: screen-all or not.* Decision: Find does **not** adopt Flip's screen-every-car step. In Find the
   SERV search agent reads the search results itself and names its shortlist; the review graph then compares at most
   five cars (its own input limit), the agent's picks first, the rest by code's evidence order (price against
   similar listings, mileage, history), at most two of one model while others exist. A separate screening pass
   would add SERV calls and minutes for a purchase decision the agent already made from the same results. What
   changed is honesty: the trail no longer says "Sent the top 5 of 101 shortlisted cars" but "The review graph
   compared 5 of the 101 cars that passed your hard limits …, the search agent's 2 picks went first …", and every
   Find run carries the journal's counts (`searchCountsFrom`: searches, cars found, passed the hard limits, left
   out by each limit), shown on the run page and in the trail's "Search" line. Revisit if live runs show the agent
   missing good cars it saw.
3. *Raw progress lines and two "submit_brief rejected: mismatch".* `progressFromJournal` pushed the tools' internal
   summaries into the chat; it is gone. Progress is the journal-derived line Flip uses ("Still searching — N
   searches so far, M cars seen …", updated in place; "Search finished: …"). The two rejections were code's: SERV
   quoted "around 15 grand" for $15,000 and the digits check only knew "15000", "15,000" and "15k". The check is now
   objective: the quote must be verbatim (unchanged), and a number in it must be the amount or the amount in
   thousands; reading words is SERV's job and the shopper confirms the number on the card.
4. *get_fuel_economy ok=0 empty=2.* Not a broken call: EPA lists the Prius as model "Prius", fuel "Regular
   Gasoline", and says hybrid only in `atvType`, which was not read, so the strict powertrain match dropped both
   rows. `atvType` is now parsed and decides first (shared with Flip).
5. *Run page "Fair price" over a Negotiate; "Hard yearMin=2015".* The run page's verdict word for `negotiate` is now
   "Negotiate" (the chat card's word); brief lines use the card's own wording (`shopperConstraintText`: "You asked
   for: 2015 or newer", "Nice to have: hybrid preferred").
6. *No status for 90 s.* Find now has Flip's status poll: the turn writes its real step to
   `find:chat:progress:v1:<session>` (search counts after each tool round, then decoding, similar listings, the
   review graph), `/api/find/chat` answers `peek`, and the Find chat polls it.
7. *Enter did not send.* The shared chat box had no key handler; Enter now sends, Shift+Enter adds a line.

## Live Find 20 (run_5e6b852f162e438cb505): one comparison pool, one word per fact (Dec 1, 2026)

Pick: 2017 Toyota Prius at $14,390, Negotiate, Low, decided by the review graph. Evidence is from the saved session
and run (no live runs). Roots (test: `src/server/find20-roots.test.tsx`):

1. *"0 of 5 cars valued" while SERV quoted "Local 2017–18 asking comps range $9,900–$15,487, median $14,390".* Two
   computations disagreed. SERV's range came from the search loop's own `get_market_comps` call. Those listings were
   remembered in the loop's `listingsByVin`, but code priced every card, the run page's offers and the graph input from
   `offerPool`, the 40-row, model-varied display pool (the saved pool held one Prius). The whole-scan VIN decode did run
   (the pick decoded as TOYOTA Prius 2017, trim "One/Two"). The same-model top-up was triggered for 2 groups, but the
   brief named only "Phoenix" (`confirmedBrief.zip` and `shopperFacts.zip` were null). The fetcher failed both groups with
   "no search ZIP" and made 0 Auto.dev calls ("0 listings … 2 lookups did not return data"). Fixes:
   - The comparison pool is now every car the search saw, the loop's comps included (`scanComparisonListings`), plus the
     top-up, as one `compsPool`. The cards, the run page offers (`listingsFromBestDeal`) and the graph input all read it.
   - The top-up uses the search's resolved centre (`searchCenter`, now on the loop result) when the brief has no ZIP.
   - The fetcher's failure reason is kept in the report and in the trail's "Similar listings" line.
2. *Complaints: "Not checked" in chat, "queried with data" on the run page, "complaints unavailable" in SERV's text.*
   NHTSA answered recalls but not complaints (`complaintsAvailable: false`). `loopGovFacts` dropped that answer, so the
   dossier said "not checked", and the run page's split copied the recalls row's status onto complaints. Now:
   - The unanswered lookup is carried through (`complaintsUnavailable`), and the dossier fact is "unknown" ("NHTSA did not
     answer the complaints lookup."). The card shows it under "Looked up, no result" (wording since Find 21).
   - The recalls_complaints row carries each half's status (`parts`) when they differ. The chat and the run page both
     print "Recalls (checked) · Complaints (unavailable)".
3. *"Inspect first" under a Negotiate verdict.* The chat's closing message was the search loop's summary, written before
   the graph decided ("Inspect these two hybrids before buying…"). The trail note "(inspect first)" stood alone. When the
   graph decides, the closing message is now the graph's ("The review graph chose the …: Negotiate, low confidence."). The
   trail names the loop's suggestion as the loop's, next to the graph's decision. `plainDecisionAction` spells every
   action the same way everywhere ("Inspect first", "Pass").
4. *Fuel economy "(queried with data)" / "(not attempted)".* The loop called `get_fuel_economy` for 2 of the 5 cars, so the
   statuses were true. The wording was not shared: the run page now prints the chat's words (`sourceStatusWord`:
   "checked", "not checked"), and "too few" stays apart from "empty" on both pages.
5. *Fusion card text "also listed as a hybrid, but…".* The graph writes "Second: car_2 — why it is second", so the reason
   is the tail of that sentence. Reasons now start like a sentence: a plain lowercase first word is capitalised, while ids
   and words like "xDrive" are left as written.
6. *"2017 Toyota Prius Two".* "Two" was the listing feed's trim, the VIN decode said "One/Two" and the seller said "Base".
   A VIN decode that lists several trims cannot confirm one of them, so the car shows the decode's options ("One or
   Two"); a listing trim the decode does not name stays the listing's word (`honestTrim`).

The "Technical details" provenance section (graph id, tool rounds, run id) is intentional and unchanged.

## Live Find 21 (run_6673d30df1804000b42d): one card for the chat and the run page (Dec 1, 2026)

The 2018 Toyota Camry (VIN decode "SE/XLE Hybrid", $14,999, 149k miles, Inspect first, Medium) read differently in the
two views: the chat showed a $15,280 fair value from 10 listings, 1 reported accident, 1 owner, fuel economy checked and
8 model-year recall campaigns; the run page said "no fair value", "accident history remains unknown", "FuelEconomy.gov no
match, MPG unverified", gave a $13,250 / $14,000 offer the chat did not show, used the listing's trim "XLE", and put a
Ford Fusion first with "A cleaner, lower-mileage car that also fits is the one to look at first."

One root: two renderers over two sources. The chat built its cards from the review graph's structured result (comps,
dossier, sources). The run page printed the search loop's `submit_picks` note per car, written while it searched, before
the evidence stage, with the loop's offer and the listing trim. The graph's input already carried the verified facts
(accidents, owners, recalls, fair value); the loop's note never saw them. Fixes:

1. *One card model* (`src/domain/find-car-card.ts`, `FindCarCardView`). The server builds one card per shown car from the
   verified evidence (listing feed, vehicle history, VIN decode, FuelEconomy.gov, the price comparison) and stores it on
   the result (`cards`) and on each run listing (`card`). The chat and the run page render the same component, so the
   text is identical; the run page's static HTML prints the same lines (`findCarCardLines`).
2. *The loop's words are its note, checked against the facts* (`src/domain/prose-fact-check.ts`). The card keeps the
   search agent's note as written ("written while searching, before the checks above") and lists each place it calls a
   verified fact unknown: accidents, owners, fair value, fuel economy. Like the number check, nothing is rewritten or
   decided from it. The loop's offer is labelled "Search agent's suggested offer".
3. *Trim.* The title uses `honestTrim`; when the listing's trim and the VIN decode's differ, the card says both, with
   their source ("The listing says XLE; the VIN decodes to SE/XLE Hybrid.").
4. *The Fusion sentence came from code, not SERV.* `settlePublishedRun` sorted the cars by a code band (accident or
   160k+ miles) and, when the decided car fell in a worse band, moved the pick and appended that template line; a VIN
   flag in prose also moved it. A decided run now keeps the decider's pick and order. Only a run with no decision is
   ordered cleaner-first, and the soft `rank-clean` check covers only those. Hard limits, do-not-drive hiding and text
   scrubbing are unchanged. (The resale "still a pass" prose rule is untouched.)
5. *Fuel economy "no match" for a decoded hybrid.* EPA lists the 2018 Camry hybrid only as "Camry Hybrid LE" and "Camry
   Hybrid XLE/SE"; "Camry Hybrid" has no options and "Camry" is gas only. The make-menu alias step ran only when nothing
   matched at all, so the gas rows were dropped by the powertrain check and the car came back "no match". The alias step
   now also runs when no collected row names the wanted powertrain (generic, no model names in code; fixtures recorded
   from the public API in `fixtures/fueleconomy/camry-2018-*`).
6. *Per-VIN sources.* `get_fuel_economy` and `get_vin_decode` take a batch of VINs; the evidence index stamped the
   call's status on every VIN. It now reads each VIN's own answer.
7. *Fuel economy reaches the decider.* The loop's answer per VIN (`loopFuelFacts`) is a dossier fact ("Fuel economy
   (EPA)", Find only), so it is in the graph input, the card and the sources line.
8. *Recalls wording.* One label everywhere: "Recall campaigns for this model year (not VIN-specific)".

Tests: `src/server/find21-roots.test.tsx`.

## Live Find 22 (run_58bda89bf418443e8a10): honest fair value, equal evidence, who chose each car (Dec 1, 2026)

"Reliable fuel-efficient commuter car near Phoenix AZ 85004, under $15,000, newer than 2015." The review graph picked a
2020 Honda Civic Sport ($14,999, 37k mi, Buy, medium) on "its $14,999 asking price is below its $21,800 fair value",
while the card said "Trim was not adjusted where the name was missing, so this estimate is rough" and the search agent
had noted "Auto.dev comps included Type R/Si and other mismatched trims". The other four compared cars (Kia Soul, BMW X2,
Kia Seltos, 2017 Porsche Cayenne Platinum) had fuel economy "not checked" and recalls "unavailable".

Roots and fixes:

1. *Fair value from other configurations, shown as firm.* Comps were matched on decoded make and model only; trim
   differences were adjusted by an equipment step (4% per step, capped), so Si and Type R listings stayed in the pool,
   and a comp whose trim could not be lined up only added a note while the label still said "Good price". The graph's
   fact sheet carried the number with no word on how firm it was.
   - The VIN decode now keeps vPIC's drive type, displacement, cylinders, turbo, engine model, fuel and electrification
     (`VehicleConfig`; cache key `vin:identity:v3:`). `configurationDifference` leaves out same-model listings whose
     decodes publish a different series, body, drive or engine, generically (no model or trim names in code). The set
     records how many were left out and why (`leftOut`), and the method note says it.
   - Rough when a comp's trim cannot be lined up (no equipment step on both sides and not the same name): the label is
     "Below / Near / Above a rough estimate" and the fair value reads "$X (rough)". Wording only: the tone, ranking and
     Radar's hand-off to SERV are unchanged (no new code-side verdict rule or confidence cap; Yura, Dec 1). Pool rows use the VIN-decoded trim when the
     listing has none.
   - The graph is told: the dossier's fair-value fact and the fact sheet carry `fairValueQuality` ("ROUGH: …; N
     same-model listings were left out as a different configuration"). No instruction on what to do with it: SERV judges
     how far to trust the value.
   - The comps behind each card's value are now saved on its price badge (`compsUsed`, `compsLeftOut`). Run 22's comp rows
     were not saved (they came from the scan, not the 40-row pool), so its exact new value cannot be recomputed; its own
     note ("Trim was not adjusted where the name was missing" with a known Sport tier) shows a comp whose trim could not
     be lined up; under this rule the card reads "Below a rough estimate" and the graph sees "ROUGH" unless that comp's
     own trim name lines up with "Sport", and any Si / Type R comp whose decode publishes a different engine is left out.
   - Flip shares `adjustComparableSet`: the same exclusion applies to resale values (tested in both modes).
2. *Unequal evidence.* The loop runs the government lookups for its own picks; the graph's other slots had none.
   `previewFindDecideGraphPeers` works out the compared cars before the graph runs (same gate, cap and order), and
   `runComparedCarsEvidence` runs the same loop tools (recalls and complaints, crash ratings, FuelEconomy.gov, free
   sources only, no Auto.dev) for each compared car without an answer, in parallel with the similar-listings top-up,
   which now also covers the compared cars first. Each call is journaled with `stage: "evidence"`; what did not finish is
   listed with its reason in the trail line "Checks on compared cars".
3. *Shortlist.* The Porsche and BMW were not chosen by SERV: the loop submitted one pick and code filled the other four
   slots by its price/mileage/history score, without the shopper's priorities. The loop prompt and `submit_picks` now say
   its picks are the graph's comparison set (best first, then up to 4 alternatives fitting the shopper's own words, each
   with a why). Cards for cars code added say "Added by code to fill the comparison …"; SERV's own reason stays as the
   search agent's note.
4. *Rank on cards.* Each card shows "Review graph's rank: N of M ranked", or that the review did not rank it.
5. *Reference codes.* Both run-page renderers already emit a closed `<details>`; it now uses the chat's Technical details
   style, and a test locks it closed. (The open state in the screenshot was not reproducible from the code.)

Tests: `src/server/find22-roots.test.tsx`.

## Live Find 23 (session e0ae288b, #286 prod): a SERV call that does not answer no longer kills the run (Dec 1, 2026)

Same request as Find 22. The chat froze at "2 searches, 372 cars, 12 evidence lookups" for about four minutes, then
showed the raw "The operation was aborted due to timeout", "SERV did not choose a car" and no decision steps; no run page
was saved.

Evidence (Vercel runtime and request logs for dpl_4rH8ZNKPzCEuQFv8KZn24d7e6w7N, and the stored session):
- Request 1 (POST /api/find/chat at 12:25:55 UTC) ran the search: Auto.dev calls end at 12:27:11; the session's progress
  line was written at 12:27:30 by the loop's `continue` return (under 210 s left in the request, so it paused).
- Request 2 (the client's automatic continue, about 12:27:31) resumed the loop. The session ends at 12:31:18 with
  `error: "The operation was aborted due to timeout"`. The stored loop summary shows 7 SERV calls, 6 response ids: the
  7th call, the only one with the selection-hop features (shadow agent, multipath, kronos), has no response id, so it
  was the dedicated selection hop that got no answer within `SERV_AGENT_HTTP_DEADLINE_MS` (210 s; 12:27:31 + 210 s ≈
  12:31:01, then the session write).
- Nothing after the loop ran: no "Checking each car's VIN record" line, no decode, no checks, no graph. The renamed vPIC
  cache (v3) and the new checks for compared cars were not reached, so they did not cause this failure (both are bounded:
  30 s decode budget, 20 s checks).
- Find 22's loop submitted one pick; #286 asks the loop for its comparison set (up to five picks, each with a why),
  which plausibly made the selection hop longer. That prompt stays: choosing the cars is SERV's job.

Root: one SERV call without an answer ended the whole run. The loop returned `serv_http` with the runtime's message,
find-chat showed it verbatim, and its failure path saved no run.

Fixes (code only routes and journals; SERV still chooses):
1. *Timeouts are named.* `postServEndpoint` flags `timedOut` and says "SERV did not answer within 210 seconds."
2. *The graph decides when the loop could not.* After a confirmed brief with cars found, a timed-out loop call ends the
   loop without its own pick (`findTimeoutFallback`): journal row `_serv_timeout` with why; the review graph compares
   the cars the search found (cards say which ones code added). Code picks nothing.
3. *The graph always gets its turn.* When the search finishes with less time left than the stages after it need
   (`FIND_AFTER_SEARCH_MIN_MS` = 30 s decode + 20 s checks + 125 s decide reserve), the finished search is parked in the
   session (`findDecideCheckpoint`, `decideReady`) and the next request runs decode, checks and the graph with a full
   budget; the loop is not called again.
4. *Plain words and a run page.* `plainSearchFailure` keeps runtime error text out of the chat; a confirmed search that
   still cannot finish saves a run page with what was searched, linked from the chat.

Tests: `src/server/find23-roots.test.ts`.

## Live Find 24-25 / Radar (Dec 1 2026)

Find 25 (run_2b904b2f156d4eca82f8, the same brief as Find 24) failed although the search had seen 372 cars. Evidence
(session 796757b5, Vercel logs 13:03–13:05 UTC): two searches, 18 evidence lookups, 8 SERV answers, then the 9th SERV call
was refused with HTTP 402 ("Insufficient credits … your balance of $2.51"). The loop ended with `serv_http`; #287's
fallback only caught `serv_timeout`, so the graph never ran, the chat said "a step took too long", and the run page said
"found 279 cars; 279 passed the hard limits … No cars matched this search".

- Any search-agent failure after a confirmed brief with cars found now ends the loop without its own pick
  (`findSearchFailureFallback`, journaled `_search_agent_failed` / `_serv_timeout`); the review graph decides. Code picks nothing.
- SERV's HTTP 402 is named: "SERV declined the call because its account is out of credits (HTTP 402)" in the journal;
  the shopper reads that the AI review service is out of credits (no balance figures).
- A stopped run that had found cars records `stopped_before_review` ("The search found cars but stopped before they were
  reviewed…"), never `no_cars`; its count is the chat's "cars seen", and the line does not claim a hard-limit check that did
  not run (`limitsChecked: false`).

Find 24 leftovers (run_8a5f51edbfbf45c9800a): every compared card now carries its own fact sheet (fuel economy, recalls), not
only the pick's; recalls and complaints that answered differently print as two rows on the card as on the run page; a
recall lookup that did not answer reads "Looked up, but the source did not answer (not a clean result)"; the "Checks on
compared cars" trail line is shown and names cars, not VINs; the verify link sits outside the collapsed technical details.
The Elantra SE "fair value $20,046" came from 6 comps, 4 of them SEL Sport / SEL Convenience with no equipment step: the
note now names those trims and says the estimate is rough because they could not be lined up (fact only; no new rule).

Radar (test account, watch 5adb736c, paused): the cron ran daily at 14:05 UTC, but since Nov 29 every run stops on the global
test-safety flag ("3-cycle safety limit", after the three Nov 28 test cycles). The feed now reports that stop (the same reader
the cron uses), shows no "Next run" while stopped, paused or without a plan, hides rows of deleted watches (the five "Not
reviewed" rows and the "price rating only" alerts came from watches deleted on Nov 10–11) with a count, reads stored
code-only alerts as not reviewed (SERV decides alerts), turns stored field names and ids into words, and fills an alert's
distance from the free ZIP-centroid table when the feed row has none.
