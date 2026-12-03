import { createVinIdentityResolver } from "@/io/vin-identity";
import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import type { Listing } from "@/domain/types";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import fixture from "@/server/resale-agent/fixtures/prod-radar-flip-dallas-comps.json";
import { resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { completeResalePnl, resaleEligibilityContext, selectResaleCompsGroups, topUpResaleComps } from "@/server/resale-graph-decide";
import { compsCacheKey, createResaleCompsFetcher, resaleCompsRadius, type ResaleCompsFetcher, type ResaleCompsGroup } from "@/server/resale-comps";

/** Real Dallas Auto.dev rows (live Radar test watch, 2026-11-28). */
const page = fixture.page as unknown as Listing[];
const corollas = (fixture.comps as unknown as Record<string, Listing[]>)["toyota|corolla|2013-2017|75201"]!;
const NOW = new Date("2026-11-28T18:00:00Z");
const brief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000, userQuote: "Buy at $15,000 or less" },
  hardConstraints: [
    { key: "bodyStyle", value: "sedan" },
    { key: "location", value: "within 50 miles of ZIP 75201" },
  ],
} as unknown as ShopperBrief;
const input: ResaleSearchInput = {
  budgetUsd: 15_000,
  zip: "75201",
  distanceMiles: 50,
  bodyStyle: null,
  preferredMakes: [],
  preferredModels: [],
  yearMin: null,
  yearMax: null,
  milesMax: null,
  repairAbility: "unknown",
  targetProfitUsd: 1_500,
  asIs: false,
  sellWithinDays: null,
  timeToSell: "any",
  resaleChannel: "private_party",
} as unknown as ResaleSearchInput;

// A realistic scan: the real Corolla comps are already in hand, plus one honest below-market Corolla to price.
const honest: Listing = {
  ...corollas.find((l) => l.vin === "5YFBURHE1EP023382")!,
  vin: "5YFBURHE1EP0ZZZ01",
  priceUsd: 6_900,
  distanceMiles: 12,
};

function agentFor(listings: Listing[]) {
  return {
    ...resaleAgentOk([], []),
    knownVins: listings.map((l) => l.vin),
    listingsByVin: new Map(listings.map((l) => [l.vin.toUpperCase(), l] as const)),
    pnlByVin: new Map(),
  } as ReturnType<typeof resaleAgentOk>;
}

describe("comps radius is the last widening step, and it never shares a cache entry with the normal one", () => {
  it("normal radius is 2x the watch radius (50–100), widened is 4x (150–250)", () => {
    expect(resaleCompsRadius(50, false)).toBe(100);
    expect(resaleCompsRadius(25, false)).toBe(50);
    expect(resaleCompsRadius(200, false)).toBe(100);
    expect(resaleCompsRadius(50, true)).toBe(200);
    expect(resaleCompsRadius(10, true)).toBe(150);
    expect(resaleCompsRadius(100, true)).toBe(250);
    expect(resaleCompsRadius(null, false)).toBe(100);
  });

  it("the cache key carries the radius (a widened lookup is not served the normal one's rows)", () => {
    const group = { identityKey: "toyota|corolla", yearMin: 2013, yearMax: 2017 };
    expect(compsCacheKey(group, "75201", 100)).not.toBe(compsCacheKey(group, "75201", 200));
    expect(compsCacheKey(group, "75201", 100)).toMatch(/resale:comps:v5:toyota\|corolla\|2013-2017\|75201\|r100\|svehicle\.year\.desc$/);
  });

  it("a car already tried once is fetched over the wider radius; a first try is not", () => {
    const ctx = resaleEligibilityContext({ brief, searchInput: input });
    const { rows } = completeResalePnl({ agent: agentFor([honest, ...page.filter((l) => l.model === "Corolla")]), ctx, searchInput: input, now: NOW });
    const eligible = [...rows.values()].filter((r) => r.resaleMidUsd == null);
    expect(eligible.length).toBeGreaterThan(0);
    const first = selectResaleCompsGroups(eligible);
    expect(first.every((g) => g.wideRadius !== true)).toBe(true);
    const tried = new Map(eligible.map((r) => [r.vin.toUpperCase(), 1] as const));
    const second = selectResaleCompsGroups(eligible, { attemptsByVin: tried });
    expect(second.every((g) => g.wideRadius === true)).toBe(true);
    expect(second.length).toBe(first.length);
  });

  it("an answer with no matching listing is not saved for the day: the next search asks again", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const kv = new MemoryKv();
    const group: ResaleCompsGroup = { make: "Toyota", model: "Corolla", identityKey: "toyota|corolla", yearMin: 2013, yearMax: 2017, vins: ["A"] };
    const make = () => createResaleCompsFetcher({ fetch: fetchImpl, autodevKey: "k", zip: "75201", radiusMi: 50, kv, identity: createVinIdentityResolver({ fetch: fetchImpl }) });
    const first = await make()([group], { budgetMs: 30_000 });
    const second = await make()([group], { budgetMs: 30_000 });
    expect(first.results[0]!.source).toBe("live");
    expect(second.results[0]!.source).toBe("live");
    expect(calls).toBe(2);
  });

  it("the fetcher sends the widened distance, spends one call per group, and stays inside the call cap", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (u) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const groups: ResaleCompsGroup[] = [
      { make: "Toyota", model: "Corolla", identityKey: "toyota|corolla", yearMin: 2013, yearMax: 2017, vins: ["A"] },
      { make: "Toyota", model: "Corolla", identityKey: "toyota|corolla", yearMin: 2013, yearMax: 2017, vins: ["B"], wideRadius: true },
    ];
    const out = await createResaleCompsFetcher({ fetch: fetchImpl, autodevKey: "k", zip: "75201", radiusMi: 50, kv: new MemoryKv(), identity: createVinIdentityResolver({ fetch: fetchImpl }) })(groups, { budgetMs: 30_000 });
    const distances = urls.filter((x) => x.includes("listings")).map((x) => new URL(x).searchParams.get("distance")).sort();
    expect(distances).toEqual(["100", "200"]);
    expect(out.calls).toBe(2);
    expect(urls.filter((x) => x.includes("listings")).length).toBeLessThanOrEqual(5);
  });
});

describe("top-up on real comps: ladder match is recorded, comps never become candidates", () => {
  const fetchReal: ResaleCompsFetcher = async (groups) => ({
    results: groups.map((group) => ({ group, listings: corollas, source: "live" as const, calls: 1 })),
    calls: groups.length,
  });

  it("prices an honest below-market Corolla from real comps, records the step, and adds no comp as a row", async () => {
    const listings = [honest];
    const agent = agentFor(listings);
    const ctx = resaleEligibilityContext({ brief, searchInput: input });
    const { rows } = completeResalePnl({ agent, ctx, searchInput: input, now: NOW });
    const before = rows.get(honest.vin.toUpperCase())!;
    expect(before.resaleMidUsd).toBeNull();
    const out = await topUpResaleComps({
      agent,
      rows,
      eligible: [before],
      searchInput: input,
      fetchComps: fetchReal,
      budgetMs: 30_000,
      now: NOW,
      watchRadiusMi: 50,
    });
    const after = out.rows.get(honest.vin.toUpperCase())!;
    expect(after.profitMidUsd).toBeGreaterThanOrEqual(1_500);
    expect(after.compCount).toBeGreaterThanOrEqual(5);
    expect(after.compMatch?.step).toBeDefined();
    expect(after.compMatch?.comps).toBe(after.compCount);
    expect(out.report.pricedVins).toEqual([honest.vin.toUpperCase()]);
    // The 20 real comps are pricing data only: none of them (priced or not) becomes a candidate row.
    expect([...out.rows.keys()]).toEqual([honest.vin.toUpperCase()]);
  });

  it("records what the lookup did for each car: looked up, failed, cap reached, or never set up (a fact, not an inference)", async () => {
    const agent = agentFor([honest]);
    const ctx = resaleEligibilityContext({ brief, searchInput: input });
    const { rows } = completeResalePnl({ agent, ctx, searchInput: input, now: NOW });
    const before = rows.get(honest.vin.toUpperCase())!;
    const run = (fetchComps: ResaleCompsFetcher) =>
      topUpResaleComps({ agent, rows, eligible: [before], searchInput: input, fetchComps, budgetMs: 30_000, now: NOW, watchRadiusMi: 50 });
    const key = honest.vin.toUpperCase();
    const live = await run(fetchReal);
    expect(live.report.lookups?.[key]).toEqual({ outcome: "looked_up", source: "live", found: corollas.length });
    const failed = await run(async (groups) => ({
      results: groups.map((group) => ({ group, listings: [], source: "failed" as const, calls: 1, message: "Auto.dev returned HTTP 503" })),
      calls: groups.length,
    }));
    expect(failed.report.lookups?.[key]).toEqual({ outcome: "failed", reason: "Auto.dev returned HTTP 503" });
    const capped = await run(async (groups) => ({
      results: groups.map((group) => ({ group, listings: [], source: "failed" as const, calls: 0, message: "The per-run Auto.dev comps limit was reached" })),
      calls: 0,
    }));
    expect(capped.report.lookups?.[key]).toEqual({ outcome: "not_looked_up", reason: "the run's limit on Auto.dev lookups was reached" });
    // A VIN that did not decode has no model identity: no group, and the record says why.
    const undecoded = { ...before, listing: { ...before.listing, vehicleIdentity: undefined } };
    const none = await topUpResaleComps({ agent, rows, eligible: [undecoded], searchInput: input, fetchComps: fetchReal, budgetMs: 30_000, now: NOW, watchRadiusMi: 50, requireIdentity: true });
    expect(none.report.lookups?.[key]).toEqual({ outcome: "not_looked_up", reason: "its VIN did not decode to a make and model, so same-model listings cannot be matched" });
  });
});
