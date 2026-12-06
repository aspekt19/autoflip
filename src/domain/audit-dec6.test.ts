import { describe, expect, it } from "vitest";
import { dossierGovFromCheckLookups } from "./car-dossier-inputs";
import { buildCarDossier } from "./car-dossier";
import { formatUsd } from "./format";
import { graphTrailSentence } from "./graph-trail-sentence";
import { screeningShortlistKeys } from "./resale-review-view";

describe("audit Dec 6 root-cause fixes", () => {
  it("every live graph has a buyer sentence, including F_SCREEN", () => {
    for (const name of ["F_INTAKE", "F_SEARCH", "F_TRIAGE", "F_SCREEN", "F_DECIDE", "R_INTAKE", "R_SEARCH", "R_TRIAGE", "R_SCREEN", "R_DECIDE", "D_TRIAGE", "D_ALERT", "C_CHECK"]) {
      expect(graphTrailSentence(name), name).toBeTruthy();
    }
  });

  it("a car the screening chose and code removed for the profit target is still a chosen car", () => {
    const keys = screeningShortlistKeys({
      screen: {
        ok: true,
        read: 7,
        eligible: 7,
        shortlist: [{ key: "AAA", reason: "r", car: null }],
        others: "",
        ignoredKeys: [],
        droppedForTarget: [{ key: "bbb", profitHighUsd: -77, targetUsd: 1500, line: "x" }],
      } as never,
    });
    expect(keys).toEqual(["AAA", "BBB"]);
  });

  it("Check lookups reach the dossier: asked-but-empty is unknown, not 'not checked'", () => {
    const gov = dossierGovFromCheckLookups({
      recallsAvailable: true,
      openParkIt: false,
      openParkOutside: false,
      recallCampaignCount: 0,
      complaintCount: 3,
      complaintsAvailable: true,
      fuel: null,
      ncapOverall: 4,
    });
    expect(gov.ncapOverall).toBe(4);
    expect(gov.fuelEconomy?.state).toBe("unknown");
    const dossier = buildCarDossier({
      key: "k",
      listing: { year: 2025, make: "Volkswagen", model: "Taos" } as never,
      gov,
    });
    const text = JSON.stringify(dossier);
    expect(text).toContain("4 of 5 stars");
    expect(text).not.toContain("Fuel economy was not looked up");
  });

  it("negative money keeps its sign in front of the dollar sign", () => {
    expect(formatUsd(-77)).toBe("-$77");
  });
});

import { readGraphOffer, validateGraphOffer } from "./decide-graph-v4";

describe("graph offer contract", () => {
  it("reads an option followed by a semicolon and a reason", () => {
    expect(readGraphOffer("Offer: 3% under; example offer")?.percentUnder).toBe(3);
  });
  it("negotiate at the ask is invalid output that is returned to the graph", () => {
    const raw = readGraphOffer("Offer: asking_price — fine");
    const checked = validateGraphOffer(raw, { askUsd: 18999, maxBuyUsd: null, belowAsk: true });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.retry).toBe(true);
    expect(validateGraphOffer(raw, { askUsd: 18999, maxBuyUsd: null }).ok).toBe(true);
  });
});

import { watchLimitText } from "./format";
describe("watch limit text", () => {
  it("shows the unbounded admin allowance as unlimited", () => {
    expect(watchLimitText(Number.MAX_SAFE_INTEGER)).toBe("unlimited");
    expect(watchLimitText(3)).toBe("3");
  });
});

import { compsForStorage, isVinDayValuation, buildVinDayValuation } from "./vin-day-valuation";
import type { Listing } from "./types";

describe("valuation record keeps its comps", () => {
  const car = (vin: string): Listing =>
    ({ vin, year: 2020, make: "Kia", model: "Soul", trim: null, miles: 1, priceUsd: 10_000, primaryImage: "http://x/y.jpg" }) as unknown as Listing;
  it("stores other cars only, without photos, and the record stays valid", () => {
    const comps = compsForStorage([car("1HGCM82633A004352"), car("2HGCM82633A004352")], "1HGCM82633A004352");
    expect(comps.map((c) => c.vin)).toEqual(["2HGCM82633A004352"]);
    expect(comps[0]!.primaryImage).toBeNull();
    const record = buildVinDayValuation({
      vin: "1HGCM82633A004352",
      zip: "75201",
      radiusMiles: 100,
      askUsd: 10_000,
      fairValueUsd: 11_000,
      sampleSize: 5,
      label: "Fair price",
      tone: "fair",
      deltaUsd: -1000,
      deltaLabel: "x",
      comparisonSentence: "Compared with 5 similar Soul listings nationwide.",
      methodNote: "m",
      source: "find",
      comps,
    });
    expect(record && isVinDayValuation(JSON.parse(JSON.stringify(record)))).toBe(true);
    expect(record?.comps).toHaveLength(1);
  });
});
