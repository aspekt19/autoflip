import { describe, expect, it } from "vitest";
import fixture from "@/server/resale-agent/fixtures/prod-radar-flip-dallas-comps.json";
import { COMP_LADDER, LADDER_MIN_COMPS, baitVins, estimateWithLadder, ladderConfidenceCap, trimFamilyKey, widenLabel } from "@/domain/resale-comp-ladder";
import { identityKey, withIdentity, type VehicleIdentity } from "@/domain/vehicle-identity";
import { fixtureIdentity } from "@/io/vin-identity.test-support";
import findFixture from "@/server/resale-agent/fixtures/prod-resale-graph-v1-listings.json";
import { buildResaleCandidatePnl } from "@/domain/resale-pnl";
import { FLIP_WATCH_SORTS } from "@/domain/radar-watch";
import { REPRESENTATIVE_SORTS } from "@/io/autodev";
import type { Listing } from "@/domain/types";

/**
 * Real Auto.dev responses from the live Dallas Radar test watch (2026-11-28, budget $15,000, ZIP 75201):
 * `page` is what the old price-ascending read returned, `comps` are the four model-group lookups it triggered.
 */
const page = fixture.page as unknown as Listing[];
const comps = fixture.comps as unknown as Record<string, Listing[]>;
const NOW = new Date("2026-11-28T18:00:00Z");
const pool = [...page, ...Object.values(comps).flat()];
const byVin = (vin: string) => pool.find((l) => l.vin === vin)!;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const opts = { repairAbility: "unknown" as const, targetProfitUsd: 1_500, watchRadiusMi: 50 };

describe("why the old Radar read found no profit: it read the bait end of the feed", () => {
  it("the 20 cars on the price-ascending page all asked $1,098–$2,900", () => {
    expect(fixture.pageQuery).toMatch(/sort=price\.asc/);
    expect(page).toHaveLength(20);
    expect(Math.max(...page.map((l) => l.priceUsd!))).toBeLessThanOrEqual(2_900);
    expect(Math.min(...page.map((l) => l.priceUsd!))).toBeGreaterThanOrEqual(1_000);
  });

  it("every one of them asks under 60% of what its own model's real comps ask (so no honest profit exists)", () => {
    for (const [group, rows] of Object.entries(comps)) {
      if (rows.length < LADDER_MIN_COMPS) continue;
      const mid = median(rows.map((r) => r.priceUsd!));
      const onPage = page.filter((l) => `${l.make}|${l.model}`.toLowerCase() === group.split("|").slice(0, 2).join("|"));
      expect(onPage.length).toBeGreaterThan(0);
      for (const car of onPage) expect(car.priceUsd!).toBeLessThan(mid * 0.6);
    }
  });

  it("a flip watch now reads the newest and highest-ask-in-budget slices, in the same sorts Find uses", () => {
    expect([...FLIP_WATCH_SORTS]).toEqual([...REPRESENTATIVE_SORTS]);
    expect(FLIP_WATCH_SORTS.some((s) => /asc$/i.test(s))).toBe(false);
  });
});

describe("bait asks are never comparables", () => {
  it("flags the sub-$3,000 Charger asks in the real Charger set and nothing near the market", () => {
    const chargers = pool.filter((l) => l.model === "Charger");
    const bait = baitVins(chargers);
    expect(bait.size).toBeGreaterThanOrEqual(3);
    for (const l of chargers) {
      if (bait.has(l.vin.toUpperCase())) expect(l.priceUsd!).toBeLessThan(3_000);
      else expect(l.priceUsd!).toBeGreaterThanOrEqual(5_000);
    }
  });

  it("a group of fewer than 5 cannot say what is normal, so nothing is dropped from it", () => {
    expect(baitVins(comps["honda|accord sedan|2013-2017|75201"]!).size).toBe(0);
  });
});

describe("real Dallas cars through the ladder", () => {
  it("2015 Corolla S at $2,495: priced from 5 real comps, widened to any trim, Medium at most, and the ask is flagged implausible", () => {
    const subject = byVin("2T1BURHE5FC452882");
    const { estimate, match } = estimateWithLadder(subject, pool, NOW, opts);
    expect(match?.step).toBe("trim");
    expect(match?.comps).toBeGreaterThanOrEqual(LADDER_MIN_COMPS);
    expect(estimate.resaleMidUsd).toBeGreaterThan(9_000);
    expect(estimate.resaleMidUsd).toBeLessThan(14_000);
    expect(estimate.excludeReason).toMatch(/suspiciously low/);
    expect(match?.confidenceCap).toBe("Medium");
    expect(match?.note).toMatch(/widened/);
    // An implausible ask never becomes a profit.
    const pnl = buildResaleCandidatePnl(estimate, { includeUnpriced: true, compMatch: match });
    expect(pnl?.profitMidUsd).toBeNull();
  });

  it("2014 Charger Police at $2,800: 8+ Charger comps still price too far apart, so the value stays unknown (no guess, no bait)", () => {
    const subject = byVin("2C3CDXAG2EH366782");
    const { estimate, match } = estimateWithLadder(subject, pool, NOW, opts);
    expect(match).toBeNull();
    expect(estimate.resaleMidUsd).toBeNull();
    expect(estimate.compCount).toBeGreaterThanOrEqual(8);
    const pnl = buildResaleCandidatePnl(estimate, { includeUnpriced: true, compMatch: match });
    expect(pnl?.profitMidUsd).toBeNull();
    expect(pnl?.risks.join(" ")).toMatch(/priced too far apart/);
  });

  it("2015 Accord Sedan at $2,495: the provider returned only 4 Accord Sedan rows, 3 of them $2.5–2.7k, so it stays unknown", () => {
    const subject = byVin("1HGCR2F33FA113185");
    const { estimate, match } = estimateWithLadder(subject, pool, NOW, opts);
    expect(match).toBeNull();
    expect(estimate.resaleMidUsd).toBeNull();
  });
});

describe("a real flip on real comps (subject derived from a real Corolla row)", () => {
  const corollas = comps["toyota|corolla|2013-2017|75201"]!;
  const subject = (over: Partial<Listing>): Listing => ({
    ...corollas.find((l) => l.vin === "5YFBURHE1EP023382")!,
    vin: "5YFBURHE1EP0ZZZ01",
    ...over,
  });

  it("an honest below-market Corolla prices on the tightest step that has 5 comps, with a profit over $1,500", () => {
    const car = subject({ priceUsd: 6_900, trim: "L", year: 2014, miles: 101_904, distanceMiles: 12 });
    const { estimate, match } = estimateWithLadder(car, corollas, NOW, opts);
    expect(match).not.toBeNull();
    expect(match!.comps).toBeGreaterThanOrEqual(LADDER_MIN_COMPS);
    expect(estimate.profitMidUsd).toBeGreaterThanOrEqual(1_500);
    expect(match!.step).toBe("exact");
    const pnl = buildResaleCandidatePnl(estimate, { includeUnpriced: true, compMatch: match, targetProfitUsd: 1_500, taxState: "TX" });
    expect(pnl?.compMatch?.step).toBe(match!.step);
    // Confidence never exceeds what the step allows.
    const rank = { High: 3, Medium: 2, Low: 1 } as const;
    expect(rank[pnl!.confidence]).toBeLessThanOrEqual(rank[ladderConfidenceCap(match!.step)]);
  });

  it("widening never raises confidence, and the radius step can never reach Medium", () => {
    expect(["exact", "years", "mileage", "trim", "radius"].map((s) => ladderConfidenceCap(s as never))).toEqual(["High", "High", "Medium", "Medium", "Low"]);
    const car = subject({ priceUsd: 6_900, trim: "L", year: 2014, miles: 101_904 });
    // Only comps beyond the watch radius: the match must be the radius step and Low.
    const far = corollas.map((l) => ({ ...l, distanceMiles: 80 }));
    const { estimate, match } = estimateWithLadder(car, far, NOW, opts);
    expect(match?.widened).toContain("radius");
    expect(match?.label).toMatch(/radius/);
    const pnl = buildResaleCandidatePnl(estimate, { includeUnpriced: true, compMatch: match, targetProfitUsd: 1_500, taxState: "TX" });
    expect(pnl?.confidence).toBe("Low");
    expect(pnl?.confidenceBasis).toMatch(/radius/);
  });

  it("the 5-listing minimum holds: 4 comps may give a Low figure but never a step that claims 5", () => {
    const car = subject({ priceUsd: 6_900, trim: "L", year: 2014, miles: 101_904 });
    const four = corollas.slice(0, 4);
    const { estimate, match } = estimateWithLadder(car, four, NOW, opts);
    if (match) {
      expect(match.comps).toBeLessThan(LADDER_MIN_COMPS);
      expect(estimate.confidence).toBe("low");
    }
    const none = estimateWithLadder(car, corollas.slice(0, 2), NOW, opts);
    expect(none.estimate.resaleMidUsd).toBeNull();
  });

  it("an over-budget comp of the same model does not inflate resale: bait low and an extreme high both stay out of the middle", () => {
    const car = subject({ priceUsd: 6_900, trim: "L", year: 2014, miles: 101_904 });
    const withHigh = [...corollas, { ...corollas[0]!, vin: "5YFBURHE1EP0ZZZ02", priceUsd: 21_500 }];
    const base = estimateWithLadder(car, corollas, NOW, opts).estimate.resaleMidUsd!;
    const high = estimateWithLadder(car, withHigh, NOW, opts).estimate.resaleMidUsd!;
    // The middle of the set moves by well under a quarter even with a $21,500 outlier added.
    expect(Math.abs(high - base) / base).toBeLessThan(0.25);
  });
});

describe("trim family", () => {
  it("groups by tier when the trim maps to one, else by name, and blank trims share a family", () => {
    const f = (trim: string | null) => trimFamilyKey({ make: "Toyota", model: "Corolla", trim });
    expect(f(null)).toBe("blank");
    expect(f("")).toBe(f(null));
    expect(f("L")).toBe(f("l"));
  });
});


describe("widening labels name what actually changed, not the step id", () => {
  it("an exact match is labelled exact, not a later step", () => {
    expect(widenLabel([])).toMatch(/^exact match/);
    expect(widenLabel(["years"])).toBe("widened on years");
    expect(widenLabel(["years", "trim"])).toBe("widened on years and trim");
    expect(widenLabel(["years", "mileage", "trim", "radius"])).toBe("widened on years, mileage, trim and radius");
  });

  it("comps inside the watch radius on the last step are labelled years (or trim/mileage), not radius", () => {
    const corollas = comps["toyota|corolla|2013-2017|75201"]!;
    const car = { ...corollas.find((l) => l.vin === "5YFBURHE1EP023382")!, vin: "5YFBURHE1EP0ZZZ01", priceUsd: 6_900, trim: "S", year: 2014, miles: 20_000, distanceMiles: 12 };
    // Tight mileage + a rare trim forces a later step, but every comp is inside 50 miles.
    const { match } = estimateWithLadder(car, corollas, NOW, opts);
    expect(match).not.toBeNull();
    expect(match!.widened).not.toContain("radius");
    expect(match!.label).not.toMatch(/radius/);
  });
});

/** The listing with the identity its real vPIC decode (captured live) gives it. */
const decoded = (l: Listing) => withIdentity(l, fixtureIdentity(l.vin));

describe("identity comes from the VIN decode, not from the listing's model text", () => {
  it("the prod Find/Resale scan held both spellings; their VINs decode to the same make and model", () => {
    const accords = (findFixture.listings as Listing[]).filter((l) => /accord/i.test(l.model));
    expect([...new Set(accords.map((l) => l.model))].sort()).toEqual(["Accord", "Accord Sedan"]);
    const keys = new Set(accords.map((l) => identityKey(fixtureIdentity(l.vin)!)));
    expect([...keys]).toEqual(["honda|accord"]);
  });

  it("the $12,995 Accord is a comparable for the $2,495 Accord Sedan because their decodes match", () => {
    const sedan = decoded(byVin("1HGCR2F33FA113185"));
    const accord = decoded((findFixture.listings as Listing[]).find((l) => l.vin === "1HGCR2E38FA044432")!);
    expect(accord.model).toBe("Accord");
    expect(sedan.model).toBe("Accord Sedan");
    expect(accord.priceUsd).toBe(12_995);
    const stamped = [...pool.map(decoded), accord];
    const withAccord = estimateWithLadder(sedan, stamped, NOW, { ...opts, requireIdentity: true });
    const without = estimateWithLadder(sedan, pool.map(decoded), NOW, { ...opts, requireIdentity: true });
    expect(withAccord.estimate.compCount).toBeGreaterThan(without.estimate.compCount);
    // The row keeps the seller's own text for display.
    expect(withAccord.estimate.listing.model).toBe("Accord Sedan");
  });

  it("a car whose VIN did not decode is unknown: no comps-based profit, and it is nobody's comparable", () => {
    const corolla = decoded(byVin("5YFBURHE1EP023382"));
    const rows = pool.map(decoded);
    const priced = estimateWithLadder(corolla, rows, NOW, { ...opts, requireIdentity: true });
    expect(priced.estimate.resaleMidUsd).not.toBeNull();
    const undecodable = withIdentity(corolla, null);
    const unknown = estimateWithLadder(undecodable, rows, NOW, { ...opts, requireIdentity: true });
    expect(unknown.estimate.resaleMidUsd).toBeNull();
    expect(unknown.estimate.profitMidUsd).toBeNull();
    expect(unknown.match).toBeNull();
    // Strip the decode from every other Corolla: the priced car loses its comparison too.
    const stripped = rows.map((l) => (l.vin === corolla.vin ? l : withIdentity(l, null)));
    const alone = estimateWithLadder(corolla, stripped, NOW, { ...opts, requireIdentity: true });
    expect(alone.estimate.resaleMidUsd).toBeNull();
  });

  it("two models are different cars only when their decodes differ, whatever the listing text says", () => {
    const base = decoded(byVin("5YFBURHE1EP023382"));
    const other: VehicleIdentity = { make: "TOYOTA", model: "Corolla iM", year: 2017, series: null, trim: null, bodyClass: null };
    const twin = withIdentity({ ...byVin("5YFBURHE1EP023382"), vin: "5YFBURHE1EP0ZZZ02" }, other);
    // Same seller text, different decode: not comparable.
    const priced = estimateWithLadder(base, [...pool.map(decoded), twin], NOW, { ...opts, requireIdentity: true });
    const baseline = estimateWithLadder(base, pool.map(decoded), NOW, { ...opts, requireIdentity: true });
    expect(priced.estimate.compCount).toBe(baseline.estimate.compCount);
  });
});
