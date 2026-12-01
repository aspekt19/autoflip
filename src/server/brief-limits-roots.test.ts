/**
 * Live Flip 14 follow-up: "No title problems" became an accident ban (184 cars set aside), because code read hard
 * limits out of the brief's words. Code now enforces only the structured limits the shopper confirms on the card.
 */
import { describe, expect, it } from "vitest";
import { briefLimits, objectiveLimitLines, parseBriefLimits } from "@/domain/brief-limits";
import { briefTargetProfitUsd } from "@/domain/brief-target-profit";
import { validateFindSubmitPicks } from "@/domain/find-agent";
import { eligibilityFromConfirmedFacts, findEligibilityContextFrom, findHardConstraintRejection } from "@/domain/find-hard-eligibility";
import { applyObservation, createRun, toRunView } from "@/domain/run";
import { buildSearchSpec, enforceHard } from "@/domain/search-spec";
import { formatShopperBriefForPeople, parseShopperBrief, type ShopperBrief } from "@/domain/shopper-brief";
import { normalizeRelaxedConditions } from "@/domain/serv-boundary";
import { servSpendFor } from "@/server/resale-graph-decide";

// The confirmed brief of live Flip 14, as saved, plus the limits the new contract asks the model for.
const flip14Rows = [
  { key: "make", value: "Honda, Toyota, Hyundai or Kia" },
  { key: "vehicle", value: "Compact SUV" },
  { key: "profit", value: "At least $1,500 after costs" },
  { key: "title", value: "No title problems" },
];
const flip14Brief = {
  summary: "Flip a Honda, Toyota, Hyundai or Kia compact SUV near Atlanta.",
  budget: { maxUsd: 18_000, userQuote: "budget up to $18,000" },
  zip: "30303",
  radiusMi: 40,
  notes: null,
  hardConstraints: flip14Rows,
  limits: briefLimits({ makes: ["Honda", "Toyota", "Hyundai", "Kia"], minProfitUsd: 1500, excludeTitleBrands: true }),
} as ShopperBrief;

const suv = (over: Record<string, unknown> = {}) => ({
  vin: "KNDPM3AC3L7681117",
  year: 2020,
  make: "Kia",
  model: "Sportage",
  bodyStyle: "SUV",
  style: "SUV",
  priceUsd: 9_999,
  miles: 87_671,
  distanceMiles: 12,
  accidentCount: 0,
  titleBrand: null,
  ...over,
});

describe("E: title brands and accidents are separate confirmed limits", () => {
  const ctx = findEligibilityContextFrom({ brief: flip14Brief });

  it("'No title problems' leaves out a branded title and keeps a car with a reported accident", () => {
    expect(ctx.excludeTitleBrands).toBe(true);
    expect(ctx.excludeAccidents).toBe(false);
    expect(findHardConstraintRejection(suv({ accidentCount: 1 }), ctx)).toBeNull();
    expect(findHardConstraintRejection(suv({ accidentCount: 2 }), ctx)).toBeNull();
    expect(findHardConstraintRejection(suv({ titleBrand: "Branded Title" }), ctx)).toBe("title_brand");
  });

  it("an explicit accident limit leaves out accident cars and is its own reason", () => {
    const strict = findEligibilityContextFrom({ brief: { ...flip14Brief, limits: briefLimits({ excludeAccidents: true }) } });
    expect(findHardConstraintRejection(suv({ accidentCount: 1 }), strict)).toBe("accident");
    expect(findHardConstraintRejection(suv({ titleBrand: "salvage" }), strict)).toBeNull();
  });

  it("the brief's words alone never become a limit, whatever they say", () => {
    const wordsOnly = findEligibilityContextFrom({
      brief: { ...flip14Brief, hardConstraints: [...flip14Rows, { key: "history", value: "no accidents" }, { key: "body", value: "sedan" }, { key: "miles", value: "under 50,000" }], limits: undefined },
    });
    expect(wordsOnly.excludeAccidents).toBe(false);
    expect(wordsOnly.excludeTitleBrands).toBe(false);
    expect("bodyStyle" in wordsOnly).toBe(false);
    expect(wordsOnly.milesMax).toBeNull();
    expect(wordsOnly.preferredMakes).toEqual([]);
    expect(briefTargetProfitUsd({ ...flip14Brief, limits: undefined })).toBeNull();
    expect(briefTargetProfitUsd(flip14Brief)).toBe(1500);
  });

  it("the loop's submit gate follows the same split", () => {
    const eligibility = eligibilityFromConfirmedFacts({ limits: flip14Brief.limits, budgetUsd: 18_000, maxRadiusMi: 40 });
    const picks = { summary: "Sportage fits.", confidence: "medium" as const, picks: [{ vin: suv().vin, label: "Sportage", action: "buy" as const, offerUsd: 9_500, why: "Clears the target." }], relaxedConditions: [], passReason: null };
    const accident = validateFindSubmitPicks(picks, { listingsByVin: new Map([[suv().vin, suv({ accidentCount: 1 })]]), budgetUsd: 18_000, eligibility });
    expect(accident.ok).toBe(true);
    const branded = validateFindSubmitPicks(picks, { listingsByVin: new Map([[suv().vin, suv({ titleBrand: "rebuilt" })]]), budgetUsd: 18_000, eligibility });
    expect(branded.ok).toBe(false);
    if (!branded.ok) expect(branded.issues.map((i) => i.message).join(" ")).toMatch(/rules out branded titles/);
  });

  it("the card the shopper confirms states both history limits in plain words", () => {
    const text = formatShopperBriefForPeople(flip14Brief);
    expect(text).toMatch(/Checked by code on every car: .*Title: cars whose title brand .* states are left out, and a title nobody states stays unknown/);
    expect(text).toMatch(/Accidents: not ruled out; reported accidents are shown and weighed, not filtered/);
    expect(objectiveLimitLines(briefLimits({ excludeAccidents: true })).join(" ")).toMatch(/cars with a reported accident are left out/);
  });

  it("submit_brief must state its limits, and they are validated at the boundary", () => {
    const base = { summary: "s", budget: { maxUsd: 18_000, userQuote: "18k" }, zip: "30303", radiusMi: 40, notes: null };
    const missing = parseShopperBrief(base);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issues.map((i) => i.field)).toContain("limits");
    expect(parseBriefLimits({ ...briefLimits(), excludeAccidents: "no" }).issues.map((i) => i.field)).toContain("limits.excludeAccidents");
    expect(parseBriefLimits({ ...briefLimits(), yearMin: 2022, yearMax: 2018 }).issues.length).toBe(1);
    const ok = parseShopperBrief({ ...base, limits: flip14Brief.limits });
    expect(ok.ok && ok.brief.limits?.excludeTitleBrands).toBe(true);
  });

  it("the run page only withholds a pick under the run's confirmed limit, never from the note's words", () => {
    const listing = { vin: "KNDPM3AC3L7681117", year: 2020, make: "Kia", model: "Sportage", trim: "LX", priceUsd: 9_999, miles: 87_671, dealer: "d", vdp: null, city: null, state: null, drivetrain: null, accidentCount: 1, offerUsd: null, offerLabel: null, confidence: null, distanceMiles: 12, radiusCheck: "known" as const, reason: null, offerStructured: false };
    const base = createRun({ ownerId: "u", kind: "resale", inputs: { note: "No title problems. No accident or salvage history.", clarifications: [], mode: "flip", vin: null, formEdits: null } });
    const obs = { listings: [listing], picks: [listing.vin], verdict: "buy", confidence: "medium", creditsCharged: 1, terminal: true, queryCount: 1 } as never;
    expect(toRunView(applyObservation(base, obs), null).picks).toEqual([listing.vin]);
    const titleOnly = applyObservation(base, { ...(obs as object), limits: { excludeTitleBrands: true, excludeAccidents: false } } as never);
    expect(toRunView(titleOnly, null).picks).toEqual([listing.vin]);
    const noAccidents = applyObservation(base, { ...(obs as object), limits: { excludeTitleBrands: true, excludeAccidents: true } } as never);
    expect(toRunView(noAccidents, null).picks).toEqual([]);
  });

  it("a clean-title search spec drops a branded title, not a reported accident", () => {
    const spec = buildSearchSpec({ note: "Kia SUV", mode: "flip" });
    spec.hard.titleClean = { value: true, source: "form" };
    const rows = [suv({ vin: "A1", accidentCount: 1 }), suv({ vin: "B2", titleBrand: "salvage" })] as never[];
    const out = enforceHard(spec, rows);
    expect(out.kept.map((l) => (l as { vin: string }).vin)).toEqual(["A1"]);
    expect(out.dropped.map((d) => d.rule)).toEqual(["title"]);
  });
});

describe("Flip 14 journal: no invented relaxations, an honest SERV call count", () => {
  it("an ordinary search is never written up as 'Relaxed: search_1'", () => {
    const out = normalizeRelaxedConditions({ relaxed: [], searches: [{ params: { zip: "30303" }, resultCount: 383 }, { params: { zip: "30303" }, resultCount: 142 }] });
    expect(out.relaxed).toEqual([]);
  });

  it("serv_spend counts the screening and the graph, not only the search loop", () => {
    // Live Flip 14: 5 loop turns + 1 screening + 1 graph = 7; the saved serv_spend said 5.
    expect(servSpendFor({ total: 7, loop: 5, sellerPages: 0 })).toEqual({ calls: 7, costNote: "SERV calls this Flip run: 7 (search loop 5, screening and review graph 2)." });
    expect(servSpendFor({ total: 10, loop: 5, sellerPages: 3 }).costNote).toBe("SERV calls this Flip run: 10 (search loop 5, screening and review graph 2, seller-page reading 3).");
  });
});
