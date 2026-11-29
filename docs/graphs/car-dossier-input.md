# Car dossier in the graph input (Find, Resale, Radar)

The graphs are not changed (Find v3 is `gr_28beee6b8bffe5a9`; the console prompts are as in `find-decide-graph-prompt.md` and `resale-decide-graph-prompt.md`). What changed is the run input: every car now carries one evidence dossier built by `buildCarDossier` (`src/domain/car-dossier.ts`) from every source we hold for it. The input schema is the same; the dossier travels in three fields the schema already has.

| Field | What the dossier puts there |
| --- | --- |
| `cars[].listing_text` (at most 1,500 characters) | The dossier's known facts, each with its source in `[brackets]` (listing, VIN decode, vehicle history, recalls, photos), then what the seller states (quoted, marked seller-stated and unverified), then any `CONFLICT` line, then `UNKNOWN (the source gave no value): …` for the facts a source was asked for and left empty (for example reported accidents), then `Not checked: …`. Find also keeps its price-risk line and our notes; Resale keeps its flip math. |
| `evidence_records[]` | `dossier:<key>:record` (all facts with sources), `dossier:<key>:seller` (the seller's claims with quotes, or why the page was not read), `dossier:<key>:conflicts` (seller words that disagree with our data), `dossier:<key>:unchecked` (what was not checked). The ids are added to the allowed evidence ids, so reasons can cite them. |
| `shopper_requirements` | One paragraph telling the graph how to read the dossier: a fact marked `UNKNOWN` or `NOT CHECKED` is missing, not clean; `Seller states` is the seller's own words, unverified; a `CONFLICT` line means the seller's words disagree with our data; name the source when a reason relies on a fact. |

Each fact has one of three states: known (a source gave a value), unknown (we looked and the source did not say), not checked (we did not or could not look). The seller's words are read by the model (SERV `listing_claims`, one batched call per six cars, shortlist only, at most eight cars), never by keyword or regex lists. Code only checks that each quote appears in the seller's text, validates the enums, and keeps a contradiction only when the named data field has a value for that car.

The v3 prompt already tells the graph to treat listing text as evidence, to treat a missing value as unknown, and to send `inspect_first` for "listing text that contradicts the other facts"; the dossier gives that sentence something to act on. If the console prompt is regenerated, keep that sentence, and keep the line that a missing value is not good news.

## Size, variety and seller-page counts (live-run fixes)

- **Size.** The VIN decode fact carries a second fact, `Size (VIN decode)`: the curb weight, weight class, seats, rows, doors and wheelbase that NHTSA vPIC published for that VIN (each omitted when vPIC gives none). A request such as "room for two car seats" is judged by the graph from this evidence and the listing's body style. There is no list of models in code. When vPIC publishes no size, the fact is `UNKNOWN`, and the graph is told to say the fit is unconfirmed.
- **Variety.** Find sends the graph at most two cars of one decoded make and model while other models are available (`capFindDecideGraphPeers`), and the offer pool keeps one model from filling it (`mapFindAgentLoopToDecide`). Groups come from the VIN decode, never from model names. Ties among cars the loop did not rank follow the code's evidence order, not the VIN.
- **Seller pages.** The decision trail has a `Seller pages` line: how many pages were asked for, how many were read and interpreted, and why the rest were not used.

## One truth per card (live run 3)

- **One fair value per car.** The server computes the price comparison for each shown car once (`findPickPriceBadge`, the same pool and mode the graph's `fair_value` comes from) and stores it as `priceBadgeByVin`. The Find card shows that badge; it no longer recomputes in the browser from stripped rows. A result stored before this change falls back to a recompute that now keeps usage, owners, drivetrain and body style, so it reads the same pool.
- **Sources line.** `carSourceRows` builds it per shown car from that car's own evidence (VIN decode and history facts in the dossier, the price comparison, the Flip profit calculation) merged with the loop's tool calls for the same VIN. A source nobody looked up for that car stays `not checked`. The per-VIN `Sources:` line in the decision's unknowns names the published car only.
- **Past use** reaches the graph in `listing_text` (`Past use: Rental Use [Vehicle history via Auto.dev]`) and in `dossier:<key>:record`. Whether a reason mentions it is the graph's choice; nothing in code adds or forces it.
