import { describe, expect, it } from "vitest";
import { carSourceRows } from "./car-sources";
import { comparisonSentenceWithLookup, resaleProfitLine } from "./resale-chat-card";
import { alternativesToShow, RESALE_SHOWN_ALTERNATIVES } from "./resale-review-view";
import type { CompsLookup } from "./resale-pnl";

const row = (compCount: number, compsLookup: CompsLookup | null) => ({ compCount, resaleMidUsd: null, compsLookup });

describe("a car's comparison sentence says what the extra lookup really did", () => {
  it("a car nobody looked up for is never shown as an empty market", () => {
    const s = comparisonSentenceWithLookup(row(0, { outcome: "not_looked_up", reason: "the run's limit on Auto.dev lookups was reached" }));
    expect(s).toMatch(/no extra same-model lookup was run for this car: the run's limit on Auto\.dev lookups was reached/);
    expect(s).not.toMatch(/No similar listings were found/i);
  });
  it("a failed lookup says it failed and why", () => {
    expect(comparisonSentenceWithLookup(row(1, { outcome: "failed", reason: "Auto.dev returned HTTP 503" }))).toMatch(/lookup failed: Auto\.dev returned HTTP 503/);
  });
  it("a lookup that ran says where it came from and how many matched", () => {
    expect(comparisonSentenceWithLookup(row(0, { outcome: "looked_up", source: "cache", found: 0 }))).toMatch(/saved from earlier today\) matched 0 listings/);
    expect(comparisonSentenceWithLookup(row(0, { outcome: "looked_up", source: "live", found: 1 }))).toMatch(/run for this search\) matched 1 listing\./);
  });
  it("with no recorded lookup the plain comparison sentence is unchanged", () => {
    expect(comparisonSentenceWithLookup(row(0, null))).toBe(comparisonSentenceWithLookup({ compCount: 0, resaleMidUsd: null }));
  });
  it("the unknown-profit line carries the reason", () => {
    const why = comparisonSentenceWithLookup(row(0, { outcome: "not_looked_up", reason: "x" }));
    expect(resaleProfitLine(null, null, why)).toMatch(/^Profit unknown: the resale value could not be estimated\. .*no extra same-model lookup/);
  });
});

describe("the sources line follows the recorded lookup", () => {
  const base = { required: ["market_comps"] as const, comparison: { compCount: 0, valued: false } };
  const status = (compsLookup: CompsLookup | null) => carSourceRows({ ...base, compsLookup }).find((r) => r.source === "market_comps")!.status;
  it("not run -> not_checked, failed -> error, ran with none -> empty", () => {
    expect(status({ outcome: "not_looked_up", reason: "r" })).toBe("not_checked");
    expect(status({ outcome: "failed", reason: "r" })).toBe("error");
    expect(status({ outcome: "looked_up", source: "live", found: 0 })).toBe("empty");
    expect(status(null)).toBe("empty");
  });
});

describe("alternativesToShow: a shortlisted car is never cut by the display cap", () => {
  const cars = Array.from({ length: 14 }, (_, i) => ({ vin: `V${String(i).padStart(2, "0")}` }));
  it("without a shortlist it caps at the default", () => {
    expect(alternativesToShow(cars, null)).toHaveLength(RESALE_SHOWN_ALTERNATIVES);
  });
  it("with 10 shortlisted cars all 10 are shown, first", () => {
    const keys = cars.slice(3, 13).map((c) => c.vin.toLowerCase());
    const out = alternativesToShow(cars, keys);
    expect(out).toHaveLength(10);
    expect(out.map((c) => c.vin)).toEqual(cars.slice(3, 13).map((c) => c.vin));
  });
  it("a short shortlist is topped up to the cap with the other cars", () => {
    const out = alternativesToShow(cars, ["V09"]);
    expect(out).toHaveLength(RESALE_SHOWN_ALTERNATIVES);
    expect(out[0]!.vin).toBe("V09");
  });
});
