// @vitest-environment jsdom
/**
 * Live Find 21 (run_6673d30df1804000b42d, 2018 Toyota Camry, VIN decode "SE/XLE Hybrid", Inspect first, Medium).
 * One root: the chat card and the run page were two renderers over two data sources. The chat read the review graph's
 * structured result (comps value, dossier, sources); the run page read the search loop's own prose per car, written
 * while it searched, before the evidence stage, with the loop's offer and the listing trim. On top of that, the run
 * settle step moved the pick to the search loop's Fusion and appended a template line ("A cleaner, lower-mileage car
 * that also fits is the one to look at first.") because the Camry had one reported accident and 149k miles.
 * Fuel: EPA lists the 2018 Camry hybrid only as "Camry Hybrid LE" / "Camry Hybrid XLE/SE"; "Camry Hybrid" has no
 * options and "Camry" is gas only, and the make-menu alias step ran only when nothing matched at all, so the gas rows
 * were dropped by the powertrain check and the car came back "no match". The batch tool's per-VIN answer was also
 * stamped on every VIN of the call.
 */
import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FindCarCardView } from "@/components/FindCarCardView";
import { RunReport } from "@/components/RunReport";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import { buildCarDossier, dossierCardView, dossierEvidenceRecords, dossierPromptText } from "@/domain/car-dossier";
import { dossierInputFromCandidate, govFromCandidate } from "@/domain/car-dossier-inputs";
import { buildFindCarCards, findCarCardLines } from "@/domain/find-car-card";
import { lookupFindFuelEvidence } from "@/domain/find-fuel-match";
import { loopFuelFacts, withLoopFuelFacts } from "@/domain/loop-recalls";
import type { PriceBadge } from "@/domain/price-badge";
import { proseFactConflicts } from "@/domain/prose-fact-check";
import { applyObservation, createRun, toRunView } from "@/domain/run";
import { settlePublishedRun } from "@/domain/run-invariants";
import { buildEvidenceAttemptIndex } from "@/domain/serv-evidence-gate";
import type { Listing } from "@/domain/types";
import { candidateFromListing } from "@/server/find-agent/map-to-decide";

const CAMRY = "4T1B21HK0JU000001";
const FUSION = "3FA6P0LU9HR303039";
const CAMRY_PROSE =
  "Hybrid preference fits; vPIC confirms SE/XLE Hybrid. Recalls: eight model-year campaigns are not VIN-specific open recalls. FuelEconomy.gov no match, MPG unverified. Market comps mostly gasoline, so the proposed offer is conditional rather than proven fair value. Title/accident history remains unknown.";
const camryId = { make: "TOYOTA", model: "Camry", year: 2018, series: null, trim: "SE/XLE Hybrid", bodyClass: "Sedan/Saloon" };
const listing = (over: Partial<Listing>): Listing =>
  ({ vin: CAMRY, year: 2018, make: "Toyota", model: "Camry", trim: "XLE", miles: 149_207, priceUsd: 14_999, city: "Mesa", state: "AZ", zip: "85201", dealer: null, vdp: null, primaryImage: null, carfaxUrl: null, used: true, cpo: null, vehicleIdentity: camryId, ...over }) as Listing;

const fuelJournal = [
  {
    kind: "tool",
    name: "get_fuel_economy",
    ok: true,
    args: { vins: [CAMRY, FUSION] },
    result: {
      empty: false,
      vehicles: [
        { vin: CAMRY, available: true, fuel: { combMpg: 46, combMpgLow: 46, combMpgHigh: 46 } },
        { vin: FUSION, available: false, empty: true, fuel: null },
      ],
    },
  },
];

describe("Find 21: the run settle step no longer overrides the decided car", () => {
  it("keeps the graph's pick (accident + high miles) and order, with no template sentence", () => {
    const created = createRun({ ownerId: "owner", kind: "find", inputs: { note: "hybrid sedan", clarifications: [], mode: "personal", vin: null, formEdits: null } });
    const stored = applyObservation(created, {
      listings: [
        { vin: CAMRY, year: 2018, make: "Toyota", model: "Camry", trim: "XLE", priceUsd: 14_999, miles: 149_207, accidentCount: 1, dealer: null, vdp: null, city: null, state: null, reason: "Graph pick." },
        { vin: FUSION, year: 2017, make: "Ford", model: "Fusion", trim: null, priceUsd: 13_500, miles: 98_000, accidentCount: 0, dealer: null, vdp: null, city: null, state: null, reason: "Hybrid, lower miles." },
      ],
      picks: [CAMRY],
      verdict: "needs_inspection",
      confidence: "Medium",
      creditsCharged: 1,
      buyerMessage: "The review graph chose the 2018 Toyota Camry: Inspect first, medium confidence.",
      terminal: true,
    });
    const settled = settlePublishedRun(stored);
    expect(settled.picks).toEqual([CAMRY]);
    expect(settled.listings.map((c) => c.vin)).toEqual([CAMRY, FUSION]);
    expect(JSON.stringify(settled)).not.toMatch(/cleaner, lower-mileage car/);
  });
});

describe("Find 21: fuel economy for a VIN-decoded hybrid", () => {
  const FIX = join(process.cwd(), "fixtures/fueleconomy");
  const raw = (n: string) => readFileSync(join(FIX, n), "utf8");
  const model = (u: string) => new URL(u).searchParams.get("model");
  const routes: Array<[(u: string) => boolean, string]> = [
    [(u) => u.includes("/fuelprices"), raw("fuelprices.json")],
    [(u) => u.includes("/menu/model"), raw("camry-2018-models.json")],
    [(u) => u.includes("/menu/options") && model(u) === "Camry", raw("camry-2018-options-Camry.json")],
    [(u) => u.includes("/menu/options") && model(u) === "Camry Hybrid", raw("camry-2018-options-Camry-Hybrid.json")],
    [(u) => u.includes("/menu/options") && model(u) === "Camry Hybrid LE", raw("camry-2018-options-Camry-Hybrid-LE.json")],
    [(u) => u.includes("/menu/options") && model(u) === "Camry Hybrid XLE/SE", raw("camry-2018-options-Camry-Hybrid-XLE-SE.json")],
    ...[38936, 38937, 38880, 38881].map((id) => [(u: string) => u.endsWith(`/vehicle/${id}`), raw(`camry-2018-vehicle-${id}.json`)] as [(u: string) => boolean, string]),
  ];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    const hit = routes.find(([m]) => m(url));
    return new Response(hit ? hit[1] : "null", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  it("finds the EPA 'Camry Hybrid …' rows when 'Camry' is gas-only and 'Camry Hybrid' is empty (recorded public responses)", async () => {
    const evidence = await lookupFindFuelEvidence(
      { year: 2018, make: "Toyota", model: "Camry", trim: "XLE", fuelType: "Gasoline", electrificationLevel: "Strong HEV (Hybrid Electric Vehicle)", title: "2018 Toyota Camry XLE", strictVpicMatch: true },
      { deps: { fetch: fetchImpl } },
    );
    expect(evidence.match).not.toBe("no_match");
    expect(evidence.combMpgLow).toBeGreaterThanOrEqual(46);
    expect(evidence.optionTexts.length).toBeGreaterThan(0);
  });

  it("the batch tool's answer is recorded per VIN, not stamped on every VIN of the call", () => {
    const index = buildEvidenceAttemptIndex(fuelJournal as never);
    const fuel = index.bySource.get("fuel_economy");
    expect(fuel?.get(CAMRY)).toBe("checked");
    expect(fuel?.get(FUSION)).toBe("empty");
  });

  it("the answer reaches the dossier (and so the graph input) and the card's sources", () => {
    const cand = withLoopFuelFacts({ ...candidateFromListing(listing({}), CAMRY), accidentCount: 1, ownerCount: 1 }, loopFuelFacts(fuelJournal));
    expect(cand.fuelEconomy).toMatchObject({ state: "known", value: "46 mpg combined" });
    const dossier = buildCarDossier(dossierInputFromCandidate(cand, { gov: govFromCandidate(cand, { recallsAvailable: true, openParkIt: false, openParkOutside: false }) }));
    const text = dossierPromptText(dossier, 4000);
    expect(text).toMatch(/46 mpg combined/);
    expect(text).toMatch(/accident/i);
    const records = dossierEvidenceRecords(dossier).map((r) => JSON.stringify(r)).join("\n");
    expect(records).toMatch(/46 mpg combined/);
    expect(records).toMatch(/Reported accidents/);
    expect(records).toMatch(/Owners/);
    const view = dossierCardView(dossier);
    expect(view.keyFacts.find((f) => f.label === "Fuel economy (EPA)")?.value).toBe("46 mpg combined");
  });
});

describe("Find 21: one card for the chat and the run page", () => {
  const camry = { ...withLoopFuelFacts(candidateFromListing(listing({}), CAMRY), loopFuelFacts(fuelJournal)), accidentCount: 1, ownerCount: 1, structuredOffer: { openingOffer: 13_250, walkAway: 14_000 } };
  const fusion = candidateFromListing(listing({ vin: FUSION, year: 2017, make: "Ford", model: "Fusion", trim: "SE Hybrid", priceUsd: 13_500, miles: 98_000, vehicleIdentity: null }), FUSION);
  const badge: PriceBadge = { label: "Fair price", tone: "neutral" as never, deltaUsd: -281, deltaLabel: "$281 below fair value", fairValueUsd: 15_280, sampleSize: 10, sampleNote: "10 similar listings" };
  const verdict = {
    verdict: "needs_inspection",
    confidence: "Medium",
    pick: { key: camry.key, label: "2018 Toyota Camry" },
    reasons: [{ text: "The 2018 Toyota Camry best fits the hybrid preference at $14,999 against a $15,280 fair value.", evidenceId: `car:${CAMRY}` }],
    ranking: [
      { key: CAMRY, rank: 1, reason: null },
      { key: FUSION, rank: 2, reason: "Hybrid listed, with lower mileage, but drivetrain and history are unknown." },
    ],
    dossier: { keyFacts: [{ label: "VIN decode", value: "2018 TOYOTA Camry SE/XLE Hybrid (Sedan/Saloon)", source: "NHTSA vPIC" }, { label: "Reported accidents", value: "1", source: "Auto.dev history" }], sellerSaid: [], conflicts: [], notChecked: [], noAnswer: [] },
  } as unknown as AgentVerdict;
  const cards = buildFindCarCards({
    bestDeal: { ranked: [camry, fusion], pick: camry, choice: null } as never,
    verdict,
    offerPool: [],
    sourcesCheckedByVin: { [CAMRY]: [{ label: "Fuel economy", status: "checked" }] },
    priceBadgeByVin: { [CAMRY]: badge },
    agentNoteByVin: { [CAMRY]: CAMRY_PROSE },
  });

  it("verified facts come from evidence; the loop's prose is its own note with each contradiction flagged", () => {
    const card = cards[0]!;
    expect(card.isPick).toBe(true);
    expect(card.title).toBe("2018 Toyota Camry XLE");
    expect(card.trimNote).toBe("The listing says XLE; the VIN decodes to SE/XLE Hybrid.");
    expect(card.priceBadge?.fairValueUsd).toBe(15_280);
    expect(card.offer).toEqual({ text: "Opening offer: $13,250. Walk-away: $14,000.", source: "search_agent" });
    expect(card.agentNote?.text).toContain("Title/accident history remains unknown");
    expect(card.agentNote?.conflicts).toEqual([
      "It calls the accident history unknown; the vehicle history reports 1 accident.",
      "It says there is no fair value; the price comparison found $15,280 from 10 similar listings.",
      "It says fuel economy is unknown; FuelEconomy.gov gives 46 mpg combined.",
    ]);
    expect(cards[1]!.isPick).toBe(false);
    expect(cards[1]!.note).toBe("Hybrid listed, with lower mileage, but drivetrain and history are unknown.");
    expect(cards[1]!.dossier).toBeNull();
  });

  it("the run page renders the very card the chat rendered", () => {
    const chat = render(<FindCarCardView card={cards[0]!} />).container.textContent;
    const created = createRun({ ownerId: "owner", kind: "find", inputs: { note: "hybrid sedan", clarifications: [], mode: "personal", vin: null, formEdits: null } });
    const stored = applyObservation(created, {
      listings: [
        { vin: CAMRY, year: 2018, make: "Toyota", model: "Camry", trim: "XLE", priceUsd: 14_999, miles: 149_207, accidentCount: 1, dealer: null, vdp: null, city: "Mesa", state: "AZ", reason: CAMRY_PROSE, card: cards[0]! },
        { vin: FUSION, year: 2017, make: "Ford", model: "Fusion", trim: null, priceUsd: 13_500, miles: 98_000, accidentCount: 0, dealer: null, vdp: null, city: null, state: null, reason: "x", card: cards[1]! },
      ],
      picks: [CAMRY],
      verdict: "needs_inspection",
      confidence: "Medium",
      creditsCharged: 1,
      buyerMessage: "The review graph chose the 2018 Toyota Camry: Inspect first, medium confidence.",
      terminal: true,
    });
    const view = toRunView(settlePublishedRun(stored), "owner");
    const page = render(<RunReport run={view} />).container;
    const runCard = page.querySelector(`.run-car[data-vin="${CAMRY}"] .listing-card`);
    expect(runCard?.textContent).toBe(chat);
    expect(page.textContent).toContain("$15,280");
    expect(page.querySelector(".run-car")?.getAttribute("data-vin")).toBe(CAMRY);
    expect(page.textContent).not.toMatch(/cleaner, lower-mileage car/);
    expect(findCarCardLines(cards[0]!).join("\n")).toContain("It calls the accident history unknown");
  });
});

describe("Find 21: prose check stays quiet when the prose agrees or the fact is unknown", () => {
  it("no flags without a verified fact, or for prose that does not call it unknown", () => {
    expect(proseFactConflicts("Accident history remains unknown.", { accidentCount: null })).toEqual([]);
    expect(proseFactConflicts("One reported accident; 46 mpg combined.", { accidentCount: 1, fuelEconomy: "46 mpg combined" })).toEqual([]);
    expect(proseFactConflicts("Ownership unknown.", { ownerCount: 1 })).toEqual(["It calls the ownership unknown; the vehicle history lists 1 owner."]);
  });
});
