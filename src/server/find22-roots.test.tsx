// Live Find 22 roots (run_58bda89bf418443e8a10): a "Good price" on a Civic Sport valued against Si / Type R listings,
// compared cars without the same checks, code-filled comparison slots shown as if chosen, no rank on cards, and the
// run page's Reference codes.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { adjustComparableSet, comparableCarFromListing, type ComparableCar } from "@/domain/adjusted-comparables";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import { buildCarDossier } from "@/domain/car-dossier";
import type { BestDealCandidate } from "@/domain/find-best-deal";
import { buildFindCarCards } from "@/domain/find-car-card";
import { priceBadge } from "@/domain/price-badge";
import { applyAskToValuation, isVinDayValuation, type VinDayValuation } from "@/domain/vin-day-valuation";
import type { Listing } from "@/domain/types";
import { configurationDifference, type VehicleIdentity } from "@/domain/vehicle-identity";
import { comparedEvidenceNote, runComparedCarsEvidence } from "@/server/find-compared-evidence";
import { comparisonQuality } from "@/server/find-decide-serv";
import { findAgentStableInstructions } from "@/server/find-agent/loop";
import { findAgentChatTools } from "@/server/find-agent/tools";

const civic = (trim: string, engineModel: string, displacementL: number, turbo: boolean): VehicleIdentity => ({
  make: "HONDA",
  model: "Civic",
  year: 2020,
  series: null,
  trim,
  bodyClass: "Sedan/Saloon",
  config: {
    driveType: "FWD/Front-Wheel Drive",
    displacementL,
    cylinders: 4,
    turbo,
    engineModel,
    engineHp: null,
    fuelPrimary: "Gasoline",
    electrification: null,
  },
});
// Field values as vPIC publishes them for these configurations (2.0 L K20C2, 1.5 L turbo L15B7, 2.0 L turbo K20C1).
const SPORT = civic("Sport", "K20C2", 2.0, false);
const SI = civic("Si", "L15B7", 1.5, true);
const TYPE_R = civic("Type R", "K20C1", 2.0, true);

function car(over: Partial<ComparableCar> & Pick<ComparableCar, "vin">): ComparableCar {
  return { year: 2020, make: "Honda", model: "Civic", trim: "Sport", priceUsd: 20_000, miles: 40_000, accidentCount: 0, ownerCount: 1, ...over };
}

describe("root 1: comps are the same configuration, and an unmatched trim makes the value rough", () => {
  it("tells configurations apart from the VIN decode's published fields only", () => {
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: TYPE_R })).toBe("engine");
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: SI })).toBe("engine");
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: { ...SPORT, trim: "EX" } })).toBeNull();
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: { ...SPORT, config: null } })).toBeNull();
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: { ...SPORT, bodyClass: "Coupe" } })).toBe("body");
    expect(configurationDifference({ vehicleIdentity: SPORT }, { vehicleIdentity: { ...SPORT, series: "X" } })).toBeNull();
    expect(configurationDifference({ vehicleIdentity: { ...SPORT, series: "Y" } }, { vehicleIdentity: { ...SPORT, series: "X" } })).toBe("series");
  });

  for (const mode of ["personal", "flip"] as const) {
    it(`leaves Si and Type R listings out of a Civic Sport's value and says so (${mode})`, () => {
      const subject = car({ vin: "SUBJECT", priceUsd: 14_999, miles: 37_373, vehicleIdentity: SPORT });
      const pool = [
        car({ vin: "S1", vehicleIdentity: SPORT, priceUsd: 19_000 }),
        car({ vin: "S2", vehicleIdentity: SPORT, priceUsd: 19_500 }),
        car({ vin: "S3", vehicleIdentity: SPORT, priceUsd: 20_000 }),
        car({ vin: "R1", trim: "Type R", vehicleIdentity: TYPE_R, priceUsd: 36_000 }),
        car({ vin: "R2", trim: "Si", vehicleIdentity: SI, priceUsd: 26_000 }),
      ];
      const set = adjustComparableSet({ subject, pool, mode });
      expect(set.cars.map((c) => c.vin).sort()).toEqual(["S1", "S2", "S3"]);
      expect(set.leftOut).toEqual({ engine: 2 });
      expect(set.methodNote).toMatch(/2 same-model listings were left out as a different configuration/);
      expect(set.fairMidUsd!).toBeLessThan(21_000);
    });
  }

  it("words the price label as rough, never Good price, when a comp's trim cannot be lined up", () => {
    const listing = (vin: string, trim: string | null, priceUsd: number): Listing =>
      ({ vin, year: 2020, make: "Honda", model: "Civic", trim, priceUsd, miles: 40_000, accidentCount: 0, used: true, bodyStyle: "Sedan" }) as Listing;
    const subject = listing("SUBJECT", "Sport", 14_999);
    const unnamed = [listing("A", null, 21_000), listing("B", null, 22_000), listing("C", null, 23_000)];
    const rough = priceBadge(subject, unnamed);
    // Wording only: the tone stays the price math's, so ranking and Radar still hand the car to SERV.
    expect(rough.label).toBe("Below a rough estimate");
    expect(rough.tone).toBe("good");
    expect(rough.deltaLabel).toMatch(/\(rough\)/);
    expect(rough.compsUsed?.length).toBe(3);
    expect(isVinDayValuation({ label: "Below a rough estimate" })).toBe(false);
    const stored = { label: "Below a rough estimate", tone: "good", askUsd: 14_999, fairValueUsd: 22_000, sampleSize: 3, model: "Civic", zip: "85004", radiusMiles: 50 } as unknown as VinDayValuation;
    expect(applyAskToValuation(stored, 30_000).label).toBe("Above a rough estimate");
    const named = priceBadge(subject, unnamed.map((l) => ({ ...l, trim: "Sport" })));
    expect(named.label).toBe("Good price");
  });

  it("uses the VIN decode's trim on a pool row when the caller passes none", () => {
    const row = comparableCarFromListing({ vin: "A", year: 2020, make: "Honda", model: "Civic", trim: null, priceUsd: 1, miles: 1, vehicleIdentity: SPORT } as Listing);
    expect(row.decodedTrim).toBe("Sport");
  });

  it("tells the review graph how firm the value is, in the dossier and the fact sheet", () => {
    const quality = comparisonQuality({ fairConfidence: "rough", compTrimUncertain: true, compLeftOut: { engine: 2 } });
    expect(quality).toMatch(/^ROUGH: some similar listings' trims could not be lined up with this car's, so the value is rough/);
    expect(quality).toMatch(/2 same-model listings were left out as a different configuration \(2 engine\)/);
    expect(comparisonQuality({ fairConfidence: "reasonable", compTrimUncertain: false, compLeftOut: {} })).toBeNull();
    const dossier = buildCarDossier({
      key: "SUBJECT",
      listing: { year: 2020, make: "Honda", model: "Civic", trim: "Sport", priceUsd: 14_999, miles: 37_373 },
      market: { fairValueUsd: 21_800, compCount: 5, quality },
    } as unknown as Parameters<typeof buildCarDossier>[0]);
    const fair = JSON.stringify(dossier);
    expect(fair).toMatch(/ROUGH: some similar listings/);
  });
});

describe("root 2: every compared car gets the same free checks", () => {
  const listing = (vin: string, make: string, model: string, year: number): Listing =>
    ({ vin, year, make, model, trim: null, priceUsd: 14_000, miles: 60_000, used: true }) as Listing;
  const cars = [
    { key: "KNDJ23AU1N7000001", vin: "KNDJ23AU1N7000001", year: 2022, make: "Kia", model: "Soul" },
    { key: "WBXYJ5C51K5N00001", vin: "WBXYJ5C51K5N00001", year: 2019, make: "BMW", model: "X2" },
  ];
  const byVin = new Map(cars.map((c) => [c.vin, listing(c.vin, c.make, c.model, c.year)] as const));

  it("runs recalls, crash ratings and fuel economy for compared cars the loop did not check, journaled as the evidence stage", async () => {
    const asked: string[] = [];
    const fetchStub = (async (url: string | URL) => {
      asked.push(String(url));
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const { rows, report } = await runComparedCarsEvidence({ cars, listingsByVin: byVin, journal: [], fetch: fetchStub, budgetMs: 5_000 });
    expect(rows.map((r) => r.name).sort()).toEqual([
      "get_fuel_economy",
      "get_recalls_complaints",
      "get_recalls_complaints",
      "get_safety_ratings",
      "get_safety_ratings",
    ]);
    expect(rows.every((r) => r.stage === "evidence")).toBe(true);
    expect(asked.every((u) => !/auto\.dev/i.test(u))).toBe(true);
    expect(comparedEvidenceNote(report)).toMatch(/Code ran the same free checks for the 2 compared cars/);
  });

  it("does not repeat a lookup the loop already answered, and lists what it skipped for time", async () => {
    const answered = [
      { kind: "tool" as const, name: "get_recalls_complaints", args: {}, summary: "", ok: true, result: { year: 2022, make: "Kia", model: "Soul", recallsAvailable: true, recallCount: 0 } },
    ];
    const none = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const first = await runComparedCarsEvidence({ cars, listingsByVin: byVin, journal: answered, fetch: none, budgetMs: 5_000 });
    expect(first.rows.filter((r) => r.name === "get_recalls_complaints").map((r) => (r.args as { make: string }).make)).toEqual(["BMW"]);
    const late = await runComparedCarsEvidence({ cars, listingsByVin: byVin, journal: [], fetch: none, budgetMs: 500 });
    expect(late.rows).toEqual([]);
    expect(late.report.skipped.length).toBe(5);
    expect(comparedEvidenceNote(late.report)).toMatch(/Skipped: .*not enough time left in this request/);
  });
});

describe("root 3: the search agent's picks are the comparison set, and code-filled cars say so", () => {
  it("asks the loop for its comparison set, judged on the shopper's own words", () => {
    const submit = findAgentChatTools().find((t) => t.function.name === "submit_picks")!;
    expect(submit.function.description).toMatch(/Picks are the review graph's comparison set/);
    expect(submit.function.description).toMatch(/shopper's own words and priorities/);
    expect(findAgentStableInstructions()).toMatch(/Your picks are the cars the review graph compares/);
  });
});

describe("roots 3-4 on the cards: the graph's rank, and who put each car in the comparison", () => {
  const cand = (key: string, model: string): BestDealCandidate =>
    ({ key, vin: key, year: 2020, make: "Honda", model, priceUsd: 14_999, miles: 37_000, score: 1, factors: [] }) as unknown as BestDealCandidate;
  it("shows the review graph's rank and labels a car code added", () => {
    const ranked = [cand("CIVIC", "Civic"), cand("SOUL", "Soul"), cand("X2", "X2"), cand("CAYENNE", "Cayenne")];
    const verdict = {
      verdict: "buy",
      confidence: "medium",
      reasons: [],
      ranking: [
        { key: "CIVIC", rank: 1, reason: null },
        { key: "SOUL", rank: 2, reason: "Lower mileage" },
        { key: "X2", rank: 3, reason: "Costs more" },
      ],
    } as unknown as AgentVerdict;
    const cards = buildFindCarCards({
      bestDeal: { ranked, pick: ranked[0]!, choice: null },
      verdict,
      offerPool: [],
      sourcesCheckedByVin: {},
      priceBadgeByVin: {},
      agentPickVins: ["CIVIC"],
    });
    expect(cards.map((c) => c.rankLabel)).toEqual([
      "Review graph's rank: 1 of 3 ranked",
      "Review graph's rank: 2 of 3 ranked",
      "Review graph's rank: 3 of 3 ranked",
      "Not ranked by the review; shown in the search agent's order.",
    ]);
    expect(cards[0]!.chosenByCode).toBeNull();
    expect(cards[3]!.chosenByCode).toMatch(/Added by code to fill the comparison/);
  });

  it("shows the VIN, the dealer, and a do-not-drive warning when those facts exist", () => {
    const ranked = [
      {
        ...cand("JTMEB3FV0P0000009", "bZ4X"),
        year: 2023,
        make: "Toyota",
        dealer: "Peachtree EV",
        stopSale: true,
        vehicleIdentity: { make: "Subaru", model: "Solterra", year: 2023, series: null, trim: "Premium", bodyClass: null },
      },
    ];
    const cards = buildFindCarCards({
      bestDeal: { ranked, pick: ranked[0]!, choice: null },
      verdict: null,
      offerPool: [],
      sourcesCheckedByVin: {},
      priceBadgeByVin: {},
    });
    expect(cards[0]!.factsLine).toMatch(/VIN JTMEB3FV0P0000009/);
    expect(cards[0]!.factsLine).toMatch(/Peachtree EV/);
    expect(cards[0]!.dealer).toBe("Peachtree EV");
    expect(cards[0]!.recallWarning).toMatch(/do-not-drive/i);
    expect(cards[0]!.trimNote).toMatch(/VIN decodes to 2023 Subaru Solterra/);
  });

  it("withholds the price badge when the stored badge still has a fair value, and links via dealerUrl", () => {
    const ranked = [
      {
        ...cand("JTMEB3FV0P0000009", "bZ4X"),
        year: 2023,
        make: "Toyota",
        dealer: "Peachtree EV",
        dealerUrl: "https://bandaautosalesinc.com/used/JTMEB3FV0P0000009",
        vehicleIdentity: { make: "Subaru", model: "Solterra", year: 2023, series: null, trim: "Premium", bodyClass: null },
      },
    ];
    const cards = buildFindCarCards({
      bestDeal: { ranked, pick: ranked[0]!, choice: null },
      verdict: null,
      offerPool: [],
      sourcesCheckedByVin: {},
      priceBadgeByVin: {
        JTMEB3FV0P0000009: {
          label: "Good price",
          tone: "good",
          deltaUsd: -160,
          deltaLabel: "$160 below fair value $20,160, 19 similar bZ4X listings",
          fairValueUsd: 20_160,
          sampleSize: 19,
          sampleNote: "19 similar bZ4X listings",
        },
      },
    });
    expect(cards[0]!.priceBadge?.fairValueUsd).toBeNull();
    expect(cards[0]!.priceBadge?.deltaUsd).toBeNull();
    expect(cards[0]!.priceBadge?.sampleNote).toMatch(/Solterra|withheld|listing|VIN/i);
    expect(cards[0]!.link?.href).toBe("https://bandaautosalesinc.com/used/JTMEB3FV0P0000009");
  });

  it("does not raise a trim notice for spacing or a longer official trim name", () => {
    const glc = {
      ...cand("WDC0GLC430000001", "AMG GLC 43"),
      year: 2017,
      make: "Mercedes-Benz",
      trim: "AMG GLC 43",
      vehicleIdentity: { make: "Mercedes-Benz", model: "AMG GLC43", year: 2017, series: null, trim: "AMG GLC43", bodyClass: null },
    };
    const santa = {
      ...cand("5NMSSEL000000002", "Santa Fe"),
      year: 2023,
      make: "Hyundai",
      trim: "SEL",
      vehicleIdentity: { make: "Hyundai", model: "Santa Fe", year: 2023, series: null, trim: "SEL Premium", bodyClass: null },
    };
    const cards = buildFindCarCards({
      bestDeal: { ranked: [glc, santa], pick: glc, choice: null },
      verdict: null,
      offerPool: [],
      sourcesCheckedByVin: {},
      priceBadgeByVin: {},
    });
    expect(cards[0]!.trimNote).toBeNull();
    expect(cards[1]!.trimNote).toBeNull();
  });
});

describe("root 5: Reference codes start closed on the run page", () => {
  it("renders them in a closed details element, in React and in the static view", () => {
    const tsx = readFileSync("src/components/RunReport.tsx", "utf8");
    expect(tsx).toMatch(/<details className="onboarding-note technical-details">\s*<summary>Reference codes<\/summary>/);
    const view = readFileSync("src/domain/run-view.ts", "utf8");
    expect(view).toMatch(/<details class="technical-details"><summary>Reference codes<\/summary>/);
  });
});
