import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TtlCache } from "@/io/cache";
import { autodevByVin, autodevSearch, type AutodevDeps } from "@/io/autodev";
import { MemoryKv } from "@/io/kv";
import { MemoryCounter } from "@/io/quota";
import { createVinIdentityResolver, stampListings } from "@/io/vin-identity";
import { fixtureIdentity, fixtureVpicFetch } from "@/io/vin-identity.test-support";
import { selectBestDealOnEvidence, type BestDealListing } from "@/domain/find-best-deal";
import { emptyNeed } from "@/domain/need";
import { baitVins } from "@/domain/listing-feed-policy";
import { evaluateListingPrice } from "@/domain/price-evaluation";
import { estimateWithLadder } from "@/domain/resale-comp-ladder";
import { compGroupKey, sameVehicleForComps } from "@/domain/vehicle-identity";
import type { Listing } from "@/domain/types";
import findFixture from "@/server/resale-agent/fixtures/prod-resale-graph-v1-listings.json";

const fixtureListings = findFixture.listings as unknown as Listing[];
const byVin = (vin: string) => fixtureListings.find((l) => l.vin === vin)!;
const SEDAN = "1HGCR2F33FA113185"; // seller text "Accord Sedan"
const ACCORD = "1HGCR2E38FA044432"; // seller text "Accord"
const NOW = new Date("2026-11-28T00:00:00Z");

const recorded = JSON.parse(readFileSync("fixtures/autodev-dallas-representative-sorts.json", "utf8")) as Record<string, unknown[]>;
const page = recorded["broad:vehicle.year.desc"]!;

/** Auto.dev answers from the recorded Dallas page; vPIC batch POSTs from the real decode fixture. */
function provider(options: { vpicDown?: boolean } = {}) {
  const vpic = fixtureVpicFetch();
  const urls: string[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes("DecodeVINValuesBatch")) {
      if (options.vpicDown) return new Response("down", { status: 503 });
      return vpic.fetch(url, init);
    }
    urls.push(String(url));
    if (/\/listings\/[A-Z0-9]{17}/.test(String(url))) {
      const vin = String(url).match(/\/listings\/([A-Z0-9]{17})/)![1]!;
      const row = (page as Array<{ vin?: string }>).find((r) => r.vin === vin) ?? page[0];
      return new Response(JSON.stringify(row), { status: 200 });
    }
    return new Response(JSON.stringify({ data: page }), { status: 200 });
  }) as typeof fetch;
  return { fetch: impl, vpicPosts: vpic.posts, urls };
}

function deps(fetchImpl: typeof fetch, over: Partial<AutodevDeps> = {}): AutodevDeps {
  return {
    fetch: fetchImpl,
    cache: new TtlCache<unknown>(),
    counter: new MemoryCounter(),
    apiKey: "test-key",
    now: NOW,
    maxAttempts: 1,
    sleep: async () => undefined,
    ...over,
  };
}

describe("the shared decode stage at the provider ingress (Find, Check, Assemble, Scout all read through it)", () => {
  it("stamps every VIN-bearing listing with its decode, one batched POST, and null for a VIN vPIC does not know", async () => {
    const p = provider();
    const identity = createVinIdentityResolver({ fetch: p.fetch, kv: new MemoryKv() });
    const result = await autodevSearch({ zip: "75201", limit: 50 }, deps(p.fetch, { identity }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const withVin = result.listings.filter((l) => l.vin);
    expect(withVin.length).toBeGreaterThan(5);
    for (const l of withVin) {
      expect(l.vehicleIdentity).toEqual(fixtureIdentity(l.vin));
    }
    // Some recorded VINs are in the decode fixture, some are not: both outcomes are present.
    expect(withVin.some((l) => l.vehicleIdentity)).toBe(true);
    expect(withVin.some((l) => l.vehicleIdentity === null)).toBe(true);
    expect(p.vpicPosts).toHaveLength(1);
    expect(p.vpicPosts[0]!.vins.length).toBeLessThanOrEqual(50);
  });

  it("a repeat of the same search costs no further vPIC call (KV by VIN)", async () => {
    const p = provider();
    const kv = new MemoryKv();
    await autodevSearch({ zip: "75201", limit: 50 }, deps(p.fetch, { identity: createVinIdentityResolver({ fetch: p.fetch, kv }) }));
    const first = p.vpicPosts.length;
    await autodevSearch({ zip: "75042", limit: 50 }, deps(p.fetch, { identity: createVinIdentityResolver({ fetch: p.fetch, kv }) }));
    expect(first).toBe(1);
    expect(p.vpicPosts.length).toBe(1);
  });

  it("with no resolver handed in, the default stage still decodes through the source's own fetch", async () => {
    const p = provider();
    const result = await autodevSearch({ zip: "75201", limit: 50 }, deps(p.fetch));
    expect(result.ok && result.listings.some((l) => l.vehicleIdentity != null)).toBe(true);
  });

  it("vPIC unreachable: the search still succeeds and listings stay un-looked-up (undefined), not unknown", async () => {
    const p = provider({ vpicDown: true });
    const result = await autodevSearch({ zip: "75201", limit: 50 }, deps(p.fetch, { identity: createVinIdentityResolver({ fetch: p.fetch }) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.length).toBeGreaterThan(0);
    expect(result.listings.every((l) => l.vehicleIdentity === undefined)).toBe(true);
  });

  it("identity: null turns the stage off (no vPIC call)", async () => {
    const p = provider();
    await autodevSearch({ zip: "75201", limit: 50 }, deps(p.fetch, { identity: null }));
    expect(p.vpicPosts).toHaveLength(0);
  });

  it("the by-VIN lookup (Check) is stamped too", async () => {
    const p = provider();
    const vin = (page as Array<{ vin: string }>).map((r) => r.vin).find((v) => fixtureIdentity(v))!;
    const result = await autodevByVin(vin, deps(p.fetch, { identity: createVinIdentityResolver({ fetch: p.fetch }) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings[0]!.vehicleIdentity).toEqual(fixtureIdentity(vin));
  });
});

describe("stampListings: same resolver, same caps", () => {
  it("leaves a listing with no VIN and an already-stamped listing alone", async () => {
    const fixture = fixtureVpicFetch();
    const resolver = createVinIdentityResolver({ fetch: fixture.fetch });
    const stamped = { ...byVin(ACCORD), vehicleIdentity: null };
    const out = await stampListings([{ ...byVin(SEDAN), vin: "" }, stamped], resolver);
    expect(out[0]!.vehicleIdentity).toBeUndefined();
    expect(out[1]!.vehicleIdentity).toBeNull();
    expect(fixture.posts).toHaveLength(0);
  });

  it("past the per-run batch cap the remaining cars are left un-looked-up, never marked unknown", async () => {
    const fixture = fixtureVpicFetch();
    const resolver = createVinIdentityResolver({ fetch: fixture.fetch, maxBatches: 1 });
    const rows = fixtureListings;
    expect(rows.length).toBeGreaterThan(50);
    const out = await stampListings(rows, resolver);
    expect(fixture.posts).toHaveLength(1);
    expect(out.filter((l) => l.vehicleIdentity).length).toBe(50);
    expect(out.filter((l) => l.vehicleIdentity === undefined).length).toBe(rows.length - 50);
    expect(out.filter((l) => l.vehicleIdentity === null).length).toBe(0);
  });
});

/** Real Accord VINs from the decode fixture, listed under the two spellings sellers use. */
function accordPool(stamp: boolean): { subject: Listing; pool: Listing[] } {
  const base = byVin(ACCORD);
  const decoded = (vin: string) => (stamp ? { vehicleIdentity: fixtureIdentity(vin) } : {});
  const subject: Listing = { ...base, ...decoded(ACCORD) };
  const mk = (vin: string, model: string, price: number, miles: number): Listing => ({ ...base, vin, model, priceUsd: price, miles, ...decoded(vin) });
  const other = (model: string, vin: string): Listing => ({ ...base, vin, make: "Honda", model, priceUsd: 4_000, ...(stamp ? { vehicleIdentity: fixtureIdentity(vin) } : {}) });
  const sedans = Array.from({ length: 4 }, (_, i) => mk(`SYNTHACCORD00000${i}`, "Accord Sedan", 12_400 + i * 200, 80_000 + i * 3_000));
  const plain = Array.from({ length: 4 }, (_, i) => mk(`SYNTHACCORD10000${i}`, "Accord", 12_600 + i * 200, 79_000 + i * 3_000));
  const civic = other("Civic", "19XFC2F86KE005238");
  return { subject, pool: [subject, ...sedans, ...plain, civic] };
}

describe("one comparison for the estimator, comps pools and peers", () => {
  it("synthetic stand-ins only get the identity the test gives them; the real VINs decode as the fixture says", () => {
    expect(fixtureIdentity(ACCORD)?.model).toBe("Accord");
    expect(fixtureIdentity(SEDAN)?.model).toBe("Accord");
  });

  it("the estimator prices an 'Accord' from 'Accord Sedan' comps when every VIN decodes to the same model", () => {
    const { subject, pool } = accordPool(true);
    // Synthetic comps VINs decode (in this test) to the same decode as the real Accord VIN they stand for.
    const stamped = pool.map((l) => (l.vin.startsWith("SYNTHACCORD") ? { ...l, vehicleIdentity: fixtureIdentity(ACCORD) } : l));
    const evaluation = evaluateListingPrice({ ...subject }, stamped, { mode: "flip" });
    const used = evaluation.set.cars.map((c) => c.vin ?? "");
    expect(used.some((v) => v.startsWith("SYNTHACCORD0"))).toBe(true);
    expect(used.some((v) => v.startsWith("SYNTHACCORD1"))).toBe(true);
    expect(used).not.toContain("19XFC2F86KE005238");
  });

  it("without any decode (nothing looked up) the old exact-text comparison applies, so 'Accord Sedan' stays apart", () => {
    const { subject, pool } = accordPool(false);
    const evaluation = evaluateListingPrice(subject, pool, { mode: "flip" });
    const used = evaluation.set.cars.map((c) => c.vin ?? "");
    expect(used.some((v) => v.startsWith("SYNTHACCORD0"))).toBe(false);
    expect(used.some((v) => v.startsWith("SYNTHACCORD1"))).toBe(true);
  });

  it("a subject whose VIN did not decode is never priced from comps, and an undecodable comp is never used", () => {
    const { subject, pool } = accordPool(true);
    const unknownSubject = { ...subject, vehicleIdentity: null };
    expect(evaluateListingPrice(unknownSubject, pool, { mode: "flip" }).set.cars).toHaveLength(0);
    const decodedSubject = subject;
    const poolWithUnknown = pool.map((l) => (l.vin.startsWith("SYNTHACCORD1") ? { ...l, vehicleIdentity: null } : { ...l, vehicleIdentity: l.vehicleIdentity ?? fixtureIdentity(ACCORD) }));
    const used = evaluateListingPrice(decodedSubject, poolWithUnknown, { mode: "flip" }).set.cars.map((c) => c.vin ?? "");
    expect(used.some((v) => v.startsWith("SYNTHACCORD1"))).toBe(false);
  });

  it("real seller spellings that vPIC decodes to one model share a group: Accord/Accord Sedan, GLE/GLE 350, GLC/GLC 300", () => {
    const pairs = [
      [fixtureListings.find((l) => l.model === "Accord Sedan")!, fixtureListings.find((l) => l.model === "Accord")!],
      [fixtureListings.find((l) => l.model === "GLE 350")!, fixtureListings.find((l) => l.model === "GLE")!],
      [fixtureListings.find((l) => l.model === "GLC 300")!, fixtureListings.find((l) => l.model === "GLC")!],
    ] as const;
    for (const [a, b] of pairs) {
      const sa = { ...a, vehicleIdentity: fixtureIdentity(a.vin) };
      const sb = { ...b, vehicleIdentity: fixtureIdentity(b.vin) };
      expect(sa.vehicleIdentity, a.model).not.toBeNull();
      expect(sameVehicleForComps(sa, sb), `${a.model} / ${b.model}`).toBe(true);
      expect(compGroupKey(sa)).toBe(compGroupKey(sb));
      // Not looked up: the old text rule, which keeps them apart.
      expect(sameVehicleForComps(a, b), `${a.model} / ${b.model} (text)`).toBe(false);
    }
    const charger = fixtureListings.find((l) => l.model === "Charger")!;
    const corolla = fixtureListings.find((l) => l.model === "Corolla")!;
    expect(sameVehicleForComps({ ...charger, vehicleIdentity: fixtureIdentity(charger.vin) }, { ...corolla, vehicleIdentity: fixtureIdentity(corolla.vin) })).toBe(false);
  });

  it("bait grouping uses the decoded model: a cheap 'Accord Sedan' ask is judged against the whole Accord group", () => {
    const base = byVin(ACCORD);
    const decode = fixtureIdentity(ACCORD);
    const rows: Listing[] = [
      ...Array.from({ length: 5 }, (_, i) => ({ ...base, vin: `BAITGRP00000000${i}0`, model: i % 2 ? "Accord Sedan" : "Accord", priceUsd: 12_000 + i * 100, vehicleIdentity: decode })),
      { ...base, vin: "BAITBAIT000000001", model: "Accord Sedan", priceUsd: 2_000, vehicleIdentity: decode },
    ];
    // Texts split 3 + 3: neither text group is large enough to call anything bait. Decoded, the group of 6 is.
    expect(baitVins(rows.map(({ vehicleIdentity: _drop, ...rest }) => rest)).size).toBe(0);
    expect([...baitVins(rows)]).toEqual(["BAITBAIT000000001"]);
  });

  it("the resale ladder compares exactly like the estimator (identity mode: not looked up = unknown)", () => {
    const { subject, pool } = accordPool(true);
    const stamped = pool.map((l) => (l.vin.startsWith("SYNTHACCORD") ? { ...l, vehicleIdentity: fixtureIdentity(ACCORD) } : l));
    const priced = estimateWithLadder(subject, stamped, NOW, { requireIdentity: true });
    expect(priced.match).not.toBeNull();
    const notLooked = estimateWithLadder({ ...subject, vehicleIdentity: undefined }, stamped, NOW, { requireIdentity: true });
    expect(notLooked.match).toBeNull();
  });
});

describe("Find ranking reads the body from the decode, not from a model-name table", () => {
  const camry = "4T1BF1FK5HU644745";
  const altima = "1N4BL4CV2LN307908";
  const rav4 = "JTMZFREV7JJ211920";
  const rows = (stamp: boolean): BestDealListing[] =>
    [
      { vin: camry, make: "Toyota", model: "Camry", year: 2017, priceUsd: 14_000, miles: 70_000 },
      { vin: altima, make: "Nissan", model: "Altima", year: 2020, priceUsd: 15_000, miles: 60_000 },
      { vin: rav4, make: "Toyota", model: "RAV4", year: 2018, priceUsd: 15_500, miles: 65_000 },
    ].map((row) => (stamp ? { ...row, vehicleIdentity: fixtureIdentity(row.vin) } : row));
  const need = { ...emptyNeed("personal"), budgetKnown: true, budgetUsd: 20_000, preferredModels: [{ make: "Toyota", model: "Camry" }, { make: "Nissan", model: "Altima" }] };
  const factor = (result: ReturnType<typeof selectBestDealOnEvidence>, vin: string) =>
    result.ranked.find((c) => c.vin === vin)!.factors.find((f) => f.id === "named_model_preference")!;

  it("named sedans (decoded) penalise a decoded SUV and say so", () => {
    const result = selectBestDealOnEvidence({ need, listings: rows(true), receipts: [], nowYear: 2026 });
    expect(factor(result, rav4).points).toBeLessThan(0);
    expect(factor(result, rav4).detail).toMatch(/is a SUV/i);
    expect(factor(result, camry).points).toBeGreaterThan(0);
  });

  it("with no decode there is no body claim at all: no penalty, no bonus from a guess", () => {
    const result = selectBestDealOnEvidence({ need, listings: rows(false), receipts: [], nowYear: 2026 });
    expect(factor(result, rav4).points).toBe(0);
    expect(factor(result, rav4).detail ?? "").not.toMatch(/is a SUV/i);
  });

  it("a named model spelled differently from the listing still counts as named when the VIN decodes to it", () => {
    const named = { ...need, preferredModels: [{ make: "Honda", model: "Accord" }] };
    const sedanText = { ...byVin(SEDAN), vehicleIdentity: fixtureIdentity(SEDAN) } as unknown as BestDealListing;
    const result = selectBestDealOnEvidence({ need: named, listings: [sedanText], receipts: [], nowYear: 2026 });
    expect(factor(result, SEDAN).points).toBeGreaterThan(0);
  });
});
