import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MARKET_FEED_SORTS, MARKET_FEED_SORT_ONE, MARKET_COMPS_SORT, baitVins, compsFeedSort, excludeBaitAsks, excludeInflatedAsks, extraZeroAskVins, inflatedAskPriceCap, inflatedAskVins, isCheapestFirstSort, isPriceSort } from "./listing-feed-policy";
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

  it("same-model comps lookups use a non-price sort, not the expensive tail", () => {
    expect(MARKET_COMPS_SORT).toBe("vehicle.year.desc");
    expect(isPriceSort(MARKET_COMPS_SORT)).toBe(false);
    expect(compsFeedSort(undefined)).toBe(MARKET_COMPS_SORT);
    expect(compsFeedSort("retailListing.price.desc")).toBe(MARKET_COMPS_SORT);
    expect(compsFeedSort("price.asc")).toBe(MARKET_COMPS_SORT);
    expect(compsFeedSort("vehicle.year.desc")).toBe(MARKET_COMPS_SORT);
    const files = [
      "src/server/resale-comps.ts",
      "src/server/resale-evaluate.ts",
      "src/server/check/run-check.ts",
      "src/server/assemble.ts",
      "src/server/find-agent/tools.ts",
    ];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect(src, file).toMatch(/MARKET_COMPS_SORT|compsFeedSort/);
      expect(src, file).not.toMatch(/sort:\s*MARKET_FEED_SORT_ONE/);
      expect(src, file).not.toMatch(/sort:\s*["']retailListing\.price\.desc["']/);
    }
  });

  it("drops sub-60% same-model asks from a flip inventory once five priced peers exist", () => {
    const rows = [5_000, 9_000, 9_500, 10_000, 10_500, 11_000].map((priceUsd, i) =>
      resaleListing({ vin: `BAIT00000000000${i}`, year: 2018, make: "Toyota", model: "Camry", miles: 60_000, priceUsd }),
    );
    expect(baitVins(rows).has("BAIT000000000000")).toBe(true);
    expect(excludeBaitAsks(rows).map((r) => r.vin)).not.toContain("BAIT000000000000");
    expect(excludeBaitAsks(rows).length).toBe(5);
  });

  it("drops same-model asks that are ~10× the in-scan prices (a typo extra zero), and does not cap an isolated cheap subject", () => {
    const taos = [
      { vin: "3VV5C7B23TM017902", make: "Volkswagen", model: "Taos", priceUsd: 20_590 },
      { vin: "3VV5C7B25TM016198", make: "Volkswagen", model: "Taos", priceUsd: 22_299 },
      { vin: "3VVUC7B26TM025228", make: "Volkswagen", model: "Taos", priceUsd: 23_590 },
    ];
    const typo = { vin: "3VV5C7B2XTYPO0001", make: "Volkswagen", model: "Taos", priceUsd: 212_000 };
    expect(inflatedAskPriceCap(taos.map((r) => r.priceUsd))).toBe(Math.round(22_299 * 4));
    expect(extraZeroAskVins([...taos, typo]).has(typo.vin)).toBe(true);
    expect(inflatedAskVins([...taos, typo], 20_590, taos[0]!.vin).has(typo.vin)).toBe(true);
    expect(excludeInflatedAsks([...taos, typo], { subjectPriceUsd: 20_590, keepVin: taos[0]!.vin }).map((r) => r.vin)).not.toContain(typo.vin);
    expect(excludeInflatedAsks([...taos, typo], { subjectPriceUsd: 20_590, keepVin: taos[0]!.vin }).map((r) => r.vin)).toEqual(taos.map((r) => r.vin));
    // A genuine bargain vs ordinary same-model asks (4–5×, not a typo extra zero) keeps the market comps.
    const bargain = { vin: "2T1BURHE0FC000009", make: "Toyota", model: "Corolla", priceUsd: 2_495 };
    const market = [
      { vin: "1NXBR32E15Z000001", make: "Toyota", model: "Corolla", priceUsd: 11_500 },
      { vin: "1NXBR32E15Z000002", make: "Toyota", model: "Corolla", priceUsd: 11_600 },
    ];
    expect(inflatedAskVins([bargain, ...market], 2_495, bargain.vin).size).toBe(0);
    // One cheap subject and a real higher market: not an extra-zero typo, and not enough of a tight cluster to cap the fetch.
    expect(inflatedAskPriceCap([1_098])).toBeUndefined();
    expect(extraZeroAskVins([
      { vin: "BAITSUBJECT000001", make: "Toyota", model: "Camry", priceUsd: 1_098 },
      { vin: "REALMARKET0000001", make: "Toyota", model: "Camry", priceUsd: 8_000 },
    ]).size).toBe(0);
  });
});
