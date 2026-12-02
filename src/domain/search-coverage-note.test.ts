import { describe, expect, it } from "vitest";
import { hardLimitScreenLogLine, screenHardLimits } from "@/domain/find-hard-eligibility";
import { searchCoverageNote, searchStrategyNote } from "@/domain/search-coverage-note";
import { MARKET_FEED_SORTS } from "@/domain/listing-feed-policy";

describe("searchCoverageNote", () => {
  it("does not call a year-only search complete for every market sort", () => {
    const note = searchCoverageNote({
      pageLimitHit: false,
      providerCalls: 1,
      pageRows: 20,
      lastPage: 1,
      sorts: ["vehicle.year.desc"],
      makes: [],
    });
    expect(note).toMatch(/Complete for these exact filters/);
    expect(note).toMatch(/These market sorts were not read: retailListing\.price\.desc/);
    expect(note).not.toMatch(/every make and sort was read/);
  });

  it("keeps an unread-sort warning when the page limit was hit", () => {
    const note = searchCoverageNote({
      pageLimitHit: true,
      providerCalls: 2,
      pageRows: 20,
      lastPage: 2,
      sorts: ["vehicle.year.desc"],
      makes: ["Honda"],
    });
    expect(note).toMatch(/Page limit hit/);
    expect(note).toMatch(/These market sorts were not read: retailListing\.price\.desc/);
  });
});

describe("searchStrategyNote", () => {
  it("tells SERV when only one of the two market sorts ran", () => {
    const note = searchStrategyNote(["vehicle.year.desc"]);
    expect(note).toMatch(/This call read only: vehicle\.year\.desc/);
    expect(note).toMatch(/It did not read: retailListing\.price\.desc/);
    expect(note).toMatch(/Cheapest-first is not used/);
  });

  it("does not claim two views when both sorts ran, and still asks for other bands separately", () => {
    const note = searchStrategyNote([...MARKET_FEED_SORTS]);
    expect(note).toMatch(/two views of the market/);
    expect(note).toMatch(/Other makes, body types, or price bands need their own search_listings/);
  });
});

describe("screenHardLimits", () => {
  const eligibility = {
    budgetUsd: 15_000,
    maxRadiusMi: 75,
    milesMax: null,
    yearMin: null,
    yearMax: null,
    bodyClass: null,
    makes: null,
    excludeTitleBrands: false,
  };

  it("counts 19 in-budget inventory and 20 over-budget comps separately (Resale#7)", () => {
    const rows = [
      ...Array.from({ length: 19 }, (_, i) => ({
        vin: `INV${String(i).padStart(3, "0")}`,
        priceUsd: 12_000 + i * 100,
        distanceMiles: 10,
        marketBand: "inventory" as const,
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        vin: `CMP${String(i).padStart(3, "0")}`,
        priceUsd: 15_100 + i * 20,
        distanceMiles: 12,
        marketBand: "comps" as const,
      })),
    ];
    const screen = screenHardLimits(rows, eligibility as never);
    expect(screen).toMatchObject({ found: 39, inventory: 19, comps: 20, passed: 19 });
    expect(screen.droppedByLimit).toEqual([{ limit: "price", count: 20 }]);
    expect(hardLimitScreenLogLine("resale", screen)).toBe(
      "[serv_graph] hard_limits product=resale found=39 inventory=19 comps=20 passed=19 dropped_price=20",
    );
  });

  it("does not reject a car whose price or distance is missing", () => {
    const screen = screenHardLimits(
      [
        { vin: "NOPRICE", priceUsd: null, distanceMiles: 10, marketBand: "inventory" },
        { vin: "NODIST", priceUsd: 12_000, distanceMiles: null, marketBand: "inventory" },
      ],
      eligibility as never,
    );
    expect(screen.passed).toBe(2);
    expect(screen.dropped).toEqual([]);
  });
});
