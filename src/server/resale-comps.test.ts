import { describe, expect, it } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import { MemoryKv } from "@/io/kv";
import { withIdentity, type VehicleIdentity } from "@/domain/vehicle-identity";
import { createVinIdentityResolver } from "@/io/vin-identity";
import { decoderDouble, fixtureIdentity } from "@/io/vin-identity.test-support";
import type { Listing } from "@/domain/types";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import fixture from "@/server/resale-agent/fixtures/prod-resale-graph-v1-listings.json";
import { resaleAgentOk, resaleListing, resaleRow as resaleRowFromFixtures } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { computeAndRememberPnl, createResaleAgentToolState } from "@/server/resale-agent/tools";
import {
  completeResalePnl,
  decideResaleFromAgentLoop,
  resaleEligibilityContext,
  resaleCompsNote,
  selectResaleCompsGroups,
  shouldDeferResaleGraph,
} from "@/server/resale-graph-decide";
import {
  RESALE_COMPS_MAX_CALLS,
  RESALE_COMPS_MAX_GROUPS,
  compsCacheKey,
  createResaleCompsFetcher,
  type ResaleCompsFetcher,
  type ResaleCompsGroup,
} from "@/server/resale-comps";
import type { GraphRunResult } from "@/server/serv/graph";

/**
 * The prod fixture holds 75 real Dallas listings, and no model in it has 3 similar listings, so a scan-only
 * estimate prices nothing ("profit unknown" for every car). These tests cover the top-up that fixes that.
 * Comps below are SYNTHETIC same-model listings (the box has no Auto.dev key); the real fixture rows are the candidates.
 */
const GRAPH = "gr_28beee6b8bffe5a9";
const NOW = new Date("2026-11-28T12:00:00Z");
const brief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000, userQuote: "Buy at $15,000 or less" },
  hardConstraints: [
    { key: "bodyStyle", value: "sedan" },
    { key: "mileage", value: "under 100,000 miles" },
    { key: "location", value: "within 50 miles of ZIP 75201" },
  ],
  limits: briefLimits({ bodyStyle: "sedan", milesMax: 100_000 }),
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
  freeText: "",
};
const realListings = fixture.listings as unknown as Listing[];
const realVins = new Set(realListings.map((l) => l.vin.toUpperCase()));

function prodAgent() {
  const state = createResaleAgentToolState();
  for (const l of realListings) state.listingsByVin.set(l.vin.toUpperCase(), l);
  computeAndRememberPnl(realListings, state, { targetProfitUsd: 1_500 });
  return {
    ...resaleAgentOk([], [], "Loop summary."),
    knownVins: realListings.map((l) => l.vin),
    listingsByVin: state.listingsByVin,
    pnlByVin: state.pnlByVin,
  } as ReturnType<typeof resaleAgentOk>;
}

let compSeq = 0;
/** n same-model listings around a base car, priced above its ask so the profit is clearly positive. */
function syntheticComps(group: ResaleCompsGroup, n: number, priceUsd = 19_000): Listing[] {
  return Array.from({ length: n }, (_, i) =>
    resaleListing({
      vin: `ZZCUMP${String(++compSeq).padStart(11, "0")}`,
      year: group.yearMin + (i % (group.yearMax - group.yearMin + 1)),
      make: group.make,
      model: group.model,
      miles: 40_000 + i * 6_000,
      priceUsd: priceUsd + i * 200,
      style: "4D Sedan",
      bodyStyle: "Car",
      distanceMiles: 20 + i,
    }),
  );
}

/** What the decoder says for a synthetic comp: the make and model of the group it was fetched for. */
const identityOfGroup = (group: ResaleCompsGroup): VehicleIdentity => ({ make: group.make, model: group.model, year: null, series: null, trim: null, bodyClass: null });

function fakeFetcher(perGroup: number, calls: ResaleCompsGroup[][] = []): ResaleCompsFetcher {
  return async (groups) => {
    calls.push([...groups]);
    return {
      calls: groups.length,
      results: groups.map((group) => ({ group, listings: syntheticComps(group, perGroup).map((l) => withIdentity(l, identityOfGroup(group))), source: "live" as const, calls: 1 })),
    };
  };
}

function graphReply(sent: string[]) {
  return async (args: { instructions: string }): Promise<GraphRunResult> => {
    sent.push(args.instructions);
    const parsed = JSON.parse(args.instructions) as { permitted_car_keys: string[] };
    const pick = parsed.permitted_car_keys[0]!;
    return {
      ok: true,
      text: `Pick: ${pick}\nAction: negotiate\nConfidence: medium\nReview: confirmed\nThe first car has a calculated profit that clears the target.\nEvidence: car:${pick}, pnl:${pick}`,
      payload: {},
      meta: { graphId: GRAPH, runId: "run-comps", responseId: null, steps: null } as GraphRunResult["meta"],
    };
  };
}

const run = (fetchComps: ResaleCompsFetcher | undefined, sent: string[] = []) =>
  decideResaleFromAgentLoop({
    agent: prodAgent(),
    searchInput: input,
    brief,
    graphId: GRAPH,
    servKey: "k",
    remainingMs: 200_000,
    now: NOW,
    nowYear: 2026,
    runGraph: graphReply(sent) as never,
    fetchComps,
    identity: decoderDouble(realListings),
  });

describe("Resale market comps top-up: real profit numbers", () => {
  it("baseline: without the top-up, no car in the real fixture has a profit", async () => {
    const out = await run(undefined);
    expect(out.decision.comps).toBeNull();
    expect(out.decision.eligible.length).toBeGreaterThan(10);
    expect(out.decision.eligible.every((r) => r.profitMidUsd == null)).toBe(true);
  });

  it("selects at most 4 model groups from the top eligible unpriced cars, one per model, deterministically", () => {
    const agent = prodAgent();
    const ctx = resaleEligibilityContext({ brief, searchInput: input });
    const { rows } = completeResalePnl({ agent, ctx, searchInput: input, now: NOW });
    const eligible = [...rows.values()];
    const a = selectResaleCompsGroups(eligible);
    const b = selectResaleCompsGroups([...eligible].reverse());
    expect(a.length).toBe(RESALE_COMPS_MAX_GROUPS);
    expect(new Set(a.map((g) => `${g.make}|${g.model}`)).size).toBe(a.length);
    expect(a).toEqual(b);
    for (const g of a) expect(g.yearMax - g.yearMin).toBe(4);
  });

  it("prices the top candidates from fetched comps, shows the comp count, and the graph decides with real numbers", async () => {
    const sent: string[] = [];
    const calls: ResaleCompsGroup[][] = [];
    const out = await run(fakeFetcher(6, calls), sent);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.length).toBeLessThanOrEqual(4);
    const priced = out.decision.eligible.filter((r) => r.profitMidUsd != null);
    expect(priced.length).toBeGreaterThanOrEqual(3);
    for (const row of priced) {
      expect(row.resaleMidUsd).toBeGreaterThan(0);
      expect(row.compCount).toBeGreaterThanOrEqual(3);
    }
    // The graph input carries the code-computed numbers and the comp count.
    const sentInput = JSON.parse(sent[0]!);
    const flat = JSON.stringify(sentInput);
    expect(flat).toMatch(/expected profit after costs/);
    expect(flat).toMatch(/similar listings/);
    expect(flat).not.toMatch(/ZZCUMP/);
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.comps?.pricedVins.length).toBe(priced.length);
    expect(out.decision.comps?.autodevCalls).toBeLessThanOrEqual(4);
    expect(out.delivery.best?.profitMidUsd).not.toBeNull();
    // Priced cars sort first, so the graph sees real numbers before unknowns.
    expect(sentInput.permitted_car_keys[0]).toBe(priced[0]!.vin.toUpperCase());
  });

  it("comps are pricing data only: they never become candidates, alternatives or the pick", async () => {
    const out = await run(fakeFetcher(8));
    for (const row of out.decision.eligible) expect(realVins.has(row.vin.toUpperCase())).toBe(true);
    for (const row of out.delivery.alternatives) expect(realVins.has(row.vin.toUpperCase())).toBe(true);
    expect(realVins.has(out.decision.pickVin ?? [...realVins][0]!)).toBe(true);
    // Also none of them ever passes through the loop's own maps.
    expect(JSON.stringify(out.delivery)).not.toMatch(/ZZCUMP/);
  });

  it("under 3 comps the value stays unknown (never guessed) and the unknown-profit cap still applies", async () => {
    const out = await run(fakeFetcher(1));
    expect(out.decision.comps?.pricedVins).toEqual([]);
    expect(out.decision.eligible.every((r) => r.profitMidUsd == null && r.resaleMidUsd == null)).toBe(true);
    expect(out.decision.action).toBe("needs_inspection");
    expect(out.decision.caps.join(" ")).toMatch(/profit is unknown/);
    expect(resaleCompsNote(out.decision.comps!, out.decision.eligible)).toMatch(/with (too few|no) similar listings/);
  });

  it("a failed comps lookup never blocks the run", async () => {
    const failing: ResaleCompsFetcher = async (groups) => ({
      calls: 0,
      results: groups.map((group) => ({ group, listings: [], source: "failed" as const, calls: 0, message: "upstream" })),
    });
    const out = await run(failing);
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.comps?.groups.every((g) => g.source === "failed")).toBe(true);
  });

  it("is skipped, with a reason, when too little time is left; the graph still runs", async () => {
    const sent: string[] = [];
    const out = await decideResaleFromAgentLoop({
      agent: prodAgent(),
      searchInput: input,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 45_000,
      now: NOW,
      identity: decoderDouble(realListings),
      runGraph: graphReply(sent) as never,
      fetchComps: async () => {
        throw new Error("must not be called");
      },
    });
    expect(out.decision.comps?.skipped).toMatch(/not enough time/);
    expect(sent).toHaveLength(1);
  });

  it("defers the graph one hop earlier so the comps step has room", () => {
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 70_000 })).toBe(false);
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 60_000 })).toBe(true);
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 200_000 })).toBe(false);
  });

  it("the trail notes the extra calls and how many cars were priced", async () => {
    const out = await run(fakeFetcher(6));
    const note = out.delivery.agentVerdict?.serv_steps.at(-1)?.notes?.find((n) => n.label === "Market comps");
    expect(note?.text).toMatch(/extra Auto\.dev call/);
    expect(note?.text).toMatch(/of \d+ cars shown have a value from similar listings/);
    expect(note?.text).toMatch(/that gave \d+ more cars? a value/);
  });
});

function autodevRecord(l: Listing) {
  return {
    vin: l.vin,
    vehicle: { year: l.year, make: l.make, model: l.model, vin: l.vin, drivetrain: "FWD", bodyStyle: "Car", style: "4D Sedan" },
    retailListing: { price: l.priceUsd, miles: l.miles, city: "Dallas", state: "TX", zip: "75201", dealer: "Fixture Motors", used: true },
  };
}

describe("createResaleCompsFetcher: bounded and cached", () => {
  function server(opts: { undecodable?: (vin: string) => boolean; model?: (group: ResaleCompsGroup, i: number) => string } = {}) {
    const urls: string[] = [];
    const vpicPosts: string[][] = [];
    const decodes = new Map<string, { Make: string; Model: string }>();
    const market = new Map<string, Listing[]>();
    const fetchImpl: typeof fetch = async (u, init) => {
      const url = String(u);
      if (url.includes("DecodeVINValuesBatch")) {
        const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
        vpicPosts.push(vins);
        const results = vins.map((vin) => {
          const hit = decodes.get(vin);
          return hit && !opts.undecodable?.(vin) ? { VIN: vin, ...hit, ModelYear: "2020", ErrorCode: "0" } : { VIN: vin, Make: "", Model: "", ErrorCode: "7" };
        });
        return new Response(JSON.stringify({ Results: results }), { status: 200 });
      }
      urls.push(url);
      if (url.includes("/zip/")) {
        return new Response(JSON.stringify({ success: true, payload: { zip: "75201", city: "Dallas", state: "TX", latitude: 32.78, longitude: -96.8 } }), { status: 200 });
      }
      if (url.includes("listings")) {
        const params = new URL(url).searchParams;
        const group: ResaleCompsGroup = { make: params.get("vehicle.make") ?? "", model: params.get("vehicle.model") ?? "", identityKey: "", yearMin: 2018, yearMax: 2022, vins: [] };
        // The same market returns the same cars (and VINs) every time it is searched.
        const rows = (market.get(group.make + group.model) ?? market.set(group.make + group.model, syntheticComps(group, 5)).get(group.make + group.model))!;
        // The decoder names each VIN's make and model; `opts.model` lets a test make a row decode to another model.
        rows.forEach((row, i) => decodes.set(row.vin, { Make: group.make.toUpperCase(), Model: opts.model?.(group, i) ?? group.model }));
        return new Response(JSON.stringify({ data: rows.map(autodevRecord) }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    };
    const searches = () => urls.filter((u) => u.includes("listings")).length;
    return { fetchImpl, urls, searches, vpicPosts };
  }
  const groups = (n: number): ResaleCompsGroup[] =>
    Array.from({ length: n }, (_, i) => ({ make: `Make${i}`, model: `Model${i}`, identityKey: `make${i}|model${i}`, yearMin: 2018, yearMax: 2022, vins: [`V${i}`] }));
  const resolverFor = (s: { fetchImpl: typeof fetch }, kv?: MemoryKv) => createVinIdentityResolver({ fetch: s.fetchImpl, kv });

  it("one search per model group, no ZIP lookup when the search center is known, comps tagged with a distance", async () => {
    const s = server();
    const fetcher = createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", radiusMi: 50, kv: new MemoryKv(), identity: resolverFor(s) });
    const out = await fetcher(groups(4), { budgetMs: 30_000 });
    expect(s.searches()).toBe(4);
    expect(s.urls.some((u) => u.includes("/zip/"))).toBe(false);
    expect(out.calls).toBe(4);
    for (const r of out.results) {
      expect(r.source).toBe("live");
      expect(r.listings.length).toBe(5);
      expect(r.listings.every((l) => l.distanceMiles != null)).toBe(true);
    }
  });

  it("never exceeds the per-run call cap, even when asked for more groups", async () => {
    const s = server();
    const fetcher = createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv: new MemoryKv(), identity: resolverFor(s) });
    const out = await fetcher(groups(9), { budgetMs: 30_000 });
    expect(s.urls.length).toBeLessThanOrEqual(RESALE_COMPS_MAX_CALLS);
    expect(out.results.filter((r) => r.source === "failed").length).toBeGreaterThanOrEqual(4);
  });

  it("serves a repeat make/model/year/ZIP from the cache with no Auto.dev call", async () => {
    const s = server();
    const kv = new MemoryKv();
    const make = () => createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv, identity: resolverFor(s, kv) });
    const first = await make()(groups(2), { budgetMs: 30_000 });
    expect(s.searches()).toBe(2);
    const second = await make()(groups(2), { budgetMs: 30_000 });
    expect(s.searches()).toBe(2);
    expect(second.calls).toBe(0);
    expect(second.results.every((r) => r.source === "cache")).toBe(true);
    expect(second.results[0]!.listings.map((l) => l.vin)).toEqual(first.results[0]!.listings.map((l) => l.vin));
    expect(await kv.get(compsCacheKey(groups(1)[0]!, "75201", 100))).toBeTruthy();
    // A different ZIP is a different market.
    const other = await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75042", kv, identity: resolverFor(s, kv) })(groups(1), { budgetMs: 30_000 });
    expect(other.results[0]!.source).toBe("live");
  });

  it("reserves every billed call against the monthly Auto.dev stop", async () => {
    const s = server();
    const kv = new MemoryKv();
    await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv, identity: resolverFor(s, kv) })(groups(3), { budgetMs: 30_000 });
    const month = [...Array(1)].map(() => new Date().toISOString().slice(0, 7))[0]!;
    const counted = await kv.get(`quota:total:count:${month}`);
    expect(Number(counted)).toBe(3);
  });

  it("keeps only rows whose own VIN decodes to the group's identity; the provider's model text decides nothing", async () => {
    // Rows 0-1 decode to another model (whatever the provider called them); the rest decode to the group's model.
    const s = server({ model: (group, i) => (i < 2 ? "Other Model" : group.model) });
    const out = await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv: new MemoryKv(), identity: resolverFor(s) })(groups(1), { budgetMs: 30_000 });
    expect(out.results[0]!.listings).toHaveLength(3);
    expect(out.results[0]!.listings.every((l) => l.vehicleIdentity?.model === "Model0")).toBe(true);
  });

  it("a row whose VIN cannot be decoded is dropped, never guessed from its text", async () => {
    const s = server({ undecodable: (vin) => Number(vin.slice(-1)) % 2 === 0 });
    const out = await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv: new MemoryKv(), identity: resolverFor(s) })(groups(1), { budgetMs: 30_000 });
    expect(out.results[0]!.listings.length).toBeLessThan(5);
    expect(out.results[0]!.listings.every((l) => Number(l.vin.slice(-1)) % 2 === 1)).toBe(true);
  });

  it("one batched decode per group, and a repeat run decodes nothing (KV by VIN) and calls nothing", async () => {
    const s = server();
    const kv = new MemoryKv();
    await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75201", kv, identity: resolverFor(s, kv) })(groups(3), { budgetMs: 30_000 });
    expect(s.vpicPosts).toHaveLength(3);
    for (const post of s.vpicPosts) expect(post).toHaveLength(5);
    // A different ZIP re-searches the provider, but the same VINs are already decoded in KV.
    const before = s.vpicPosts.length;
    await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: "75042", kv, identity: resolverFor(s, kv) })(groups(3), { budgetMs: 30_000 });
    expect(s.vpicPosts.length).toBe(before);
  });

  it("fetches nothing without a search ZIP", async () => {
    const s = server();
    const out = await createResaleCompsFetcher({ fetch: s.fetchImpl, autodevKey: "k", zip: null, kv: new MemoryKv(), identity: resolverFor(s) })(groups(2), { budgetMs: 30_000 });
    expect(s.urls).toHaveLength(0);
    expect(out.results.every((r) => r.source === "failed")).toBe(true);
  });
});

describe("sedan limit on the real fixture (Find + Resale share it)", () => {
  it("a sedan brief drops the Challenger coupe, hatchbacks, wagons and convertibles before pricing", () => {
    const agent = prodAgent();
    const ctx = resaleEligibilityContext({ brief, searchInput: input });
    const out = completeResalePnl({ agent, ctx, searchInput: input, now: NOW });
    const bodyDrops = new Set(out.dropped.filter((d) => d.reason === "body").map((d) => d.vin));
    const challenger = realListings.find((l) => /challenger/i.test(l.model));
    expect(challenger).toBeTruthy();
    expect(bodyDrops.has(challenger!.vin.toUpperCase())).toBe(true);
    for (const row of out.rows.values()) {
      expect(`${row.listing.bodyStyle} ${row.listing.style ?? ""}`).not.toMatch(/coupe|hatch|wagon|convertible|suv|utility|truck|pickup|van/i);
    }
    const nonSedans = realListings.filter((l) => /coupe|hatch|wagon|convertible/i.test(l.style ?? ""));
    expect(nonSedans.length).toBeGreaterThan(5);
    for (const l of nonSedans) expect(out.rows.has(l.vin.toUpperCase())).toBe(false);
  });
});

describe("Resale comps consistency (prod v4: a 2026 Elantra valued on 2 similar listings)", () => {
  // Five cars priced on rich comparisons filled the review slots, so the old top-up skipped the
  // Elantras ("the review slots were already full of priced cars") and they kept 2 similar listings
  // and no profit, while about 20 same-year Elantras were listed.
  const rich = (vin: string, model: string, price: number) =>
    resaleRowFixture({ vin, model, price, compCount: 8, resaleMidUsd: price + 2_000, profitMidUsd: 900 });
  const thinElantra = resaleRowFixture({ vin: "KMHLM4DG1TU000001", make: "Hyundai", model: "Elantra", year: 2026, price: 14_900, compCount: 2, resaleMidUsd: null, profitMidUsd: null });
  const thinPriced = resaleRowFixture({ vin: "3N1AB8CV4MY000009", make: "Nissan", model: "Sentra", year: 2021, price: 12_900, compCount: 3, resaleMidUsd: 14_600, profitMidUsd: 700 });
  const eligible = [
    rich("1HGCV1F30LA000101", "Accord", 13_000),
    rich("1HGCV1F30LA000102", "Accord", 13_400),
    rich("1HGCV1F30LA000103", "Accord", 13_800),
    rich("1HGCV1F30LA000104", "Accord", 14_200),
    rich("1HGCV1F30LA000105", "Accord", 14_600),
    thinElantra,
    thinPriced,
  ];

  it("selects unpriced cars first, then thin ones (under 5 similar listings), even when priced cars fill the slots", () => {
    const groups = selectResaleCompsGroups(eligible);
    expect(groups.map((g) => g.model)).toEqual(["Elantra", "Sentra"]);
    expect(groups[0]!.vins).toEqual(["KMHLM4DG1TU000001"]);
  });

  it("cars with 5+ similar listings need no comps lookup", () => {
    expect(selectResaleCompsGroups(eligible.slice(0, 5))).toEqual([]);
  });
});

function resaleRowFixture(input: { vin: string; make?: string; model: string; year?: number; price: number; compCount: number; resaleMidUsd: number | null; profitMidUsd: number | null }) {
  const listing = resaleListing({ vin: input.vin, year: input.year ?? 2020, make: input.make ?? "Honda", model: input.model, miles: 40_000, priceUsd: input.price });
  return resaleRowFromFixtures({ listing, resaleMidUsd: input.resaleMidUsd, compCount: input.compCount, profitMidUsd: input.profitMidUsd, targetProfitUsd: 1_500 });
}


describe("Resale comps group order: fewest pricing attempts first", () => {
  it("selects the car with fewer attempts ahead of a higher-ranked unpriced car", () => {
    const accord = resaleRowFromFixtures({
      listing: resaleListing({ vin: "1HGCV1F30LA000101", year: 2020, make: "Honda", model: "Accord", miles: 40_000, priceUsd: 13_000 }),
      resaleMidUsd: null,
      compCount: 0,
      profitMidUsd: null,
      targetProfitUsd: 1_500,
    });
    const elantra = resaleRowFromFixtures({
      listing: resaleListing({ vin: "KMHLM4DG1TU000001", year: 2026, make: "Hyundai", model: "Elantra", miles: 4_000, priceUsd: 14_900 }),
      resaleMidUsd: null,
      compCount: 0,
      profitMidUsd: null,
      targetProfitUsd: 1_500,
    });
    // Rank prefers the Accord (default rank), but Elantra has 0 attempts and Accord has 2.
    const groups = selectResaleCompsGroups([accord, elantra], {
      attemptsByVin: new Map([["1HGCV1F30LA000101", 2], ["KMHLM4DG1TU000001", 0]]),
    });
    expect(groups.map((g) => g.model)).toEqual(["Elantra", "Accord"]);
  });
});
