import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MARKET_FEED_SORTS, MARKET_FEED_SORT_ONE, baitVins, excludeBaitAsks, isCheapestFirstSort } from "./listing-feed-policy";
import { FLIP_WATCH_SORTS } from "./radar-watch";
import { REPRESENTATIVE_SORTS } from "@/io/autodev";
import { resaleListing } from "@/server/resale-agent/fixtures/resale-decide-rows";

describe("shared market-feed policy", () => {
  it("is the same sorts Find, Radar flip and Scout flip all use, and never cheapest-first", () => {
    expect([...MARKET_FEED_SORTS]).toEqual(["vehicle.year.desc", "retailListing.price.desc"]);
    expect([...FLIP_WATCH_SORTS]).toEqual([...MARKET_FEED_SORTS]);
    expect([...REPRESENTATIVE_SORTS]).toEqual([...MARKET_FEED_SORTS]);
    expect(MARKET_FEED_SORT_ONE).toBe("retailListing.price.desc");
    expect(MARKET_FEED_SORTS.some((s) => isCheapestFirstSort(s))).toBe(false);
    expect(isCheapestFirstSort("price.asc")).toBe(true);
    expect(isCheapestFirstSort("cheapest")).toBe(true);
    expect(isCheapestFirstSort("retailListing.price.desc")).toBe(false);
  });

  it("no production flip or market-search path still asks for price.asc", () => {
    const files = [
      "src/server/assemble.ts",
      "src/server/resale-evaluate.ts",
      "src/server/resale-comps.ts",
      "src/server/find-agent/tools.ts",
      "src/server/check/run-check.ts",
      "src/domain/watch-queries.ts",
      "scripts/diagnose-inventory-funnel.ts",
    ];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect(src, file).not.toMatch(/sort:\s*["']price\.asc["']/);
      expect(src, file).not.toMatch(/sort:\s*input\.mode\s*===\s*["']flip["']\s*\?\s*["']price\.asc["']/);
    }
    // Personal watches still use a single price-ascending page (toListingsQuery default); flip watches override it.
    expect(readFileSync("src/domain/radar-watch.ts", "utf8")).toMatch(/sort:\s*"price\.asc"/);
    expect(readFileSync("src/domain/watch-queries.ts", "utf8")).toMatch(/FLIP_WATCH_SORTS/);
  });

  it("drops sub-60% same-model asks from a flip inventory once five priced peers exist", () => {
    const rows = [5_000, 9_000, 9_500, 10_000, 10_500, 11_000].map((priceUsd, i) =>
      resaleListing({ vin: `BAIT00000000000${i}`, year: 2018, make: "Toyota", model: "Camry", miles: 60_000, priceUsd }),
    );
    expect(baitVins(rows).has("BAIT000000000000")).toBe(true);
    expect(excludeBaitAsks(rows).map((r) => r.vin)).not.toContain("BAIT000000000000");
    expect(excludeBaitAsks(rows).length).toBe(5);
  });
});
