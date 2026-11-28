import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { createVinIdentityResolver, VIN_DECODE_BATCH } from "@/io/vin-identity";
import { fixtureIdentity, fixtureVpicFetch, fixtureVpicRow } from "@/io/vin-identity.test-support";
import { identityKey, identityFromVpicRow } from "@/domain/vehicle-identity";
import type { Listing } from "@/domain/types";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import findFixture from "@/server/resale-agent/fixtures/prod-resale-graph-v1-listings.json";
import dallas from "@/server/resale-agent/fixtures/prod-radar-flip-dallas-comps.json";
import { resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { decideResaleFromAgentLoop } from "@/server/resale-graph-decide";
import type { ResaleCompsFetcher, ResaleCompsGroup } from "@/server/resale-comps";

const SEDAN = "1HGCR2F33FA113185"; // seller text "Accord Sedan"
const ACCORD = "1HGCR2E38FA044432"; // seller text "Accord"
const listings = findFixture.listings as unknown as Listing[];
const scanVins = listings.map((l) => l.vin);

describe("VIN identity resolver (vPIC batch decode, KV by VIN)", () => {
  it("decodes the real fixture VINs in batches of at most 50, one POST per batch", async () => {
    const vpic = fixtureVpicFetch();
    const resolver = createVinIdentityResolver({ fetch: vpic.fetch, kv: new MemoryKv() });
    const out = await resolver.resolve(scanVins);
    expect(out.size).toBe(scanVins.length);
    expect(vpic.posts.map((p) => p.vins.length)).toEqual([VIN_DECODE_BATCH, scanVins.length - VIN_DECODE_BATCH]);
    expect(resolver.stats()).toMatchObject({ requested: scanVins.length, decoded: scanVins.length, batches: 2, unknown: 0, failed: 0 });
  });

  it("both Accord VINs decode to the same make and model although the sellers wrote different text", async () => {
    const out = await createVinIdentityResolver({ fetch: fixtureVpicFetch().fetch }).resolve([SEDAN, ACCORD]);
    const texts = [SEDAN, ACCORD].map((vin) => listings.find((l) => l.vin === vin)!.model);
    expect(texts).toEqual(["Accord Sedan", "Accord"]);
    expect(identityKey(out.get(SEDAN)!)).toBe("honda|accord");
    expect(identityKey(out.get(ACCORD)!)).toBe("honda|accord");
  });

  it("a repeat run costs no vPIC call: every VIN comes from KV", async () => {
    const kv = new MemoryKv();
    await createVinIdentityResolver({ fetch: fixtureVpicFetch().fetch, kv }).resolve(scanVins);
    const again = fixtureVpicFetch();
    const resolver = createVinIdentityResolver({ fetch: again.fetch, kv });
    const out = await resolver.resolve(scanVins);
    expect(again.posts).toHaveLength(0);
    expect(resolver.stats()).toMatchObject({ cached: scanVins.length, decoded: 0, batches: 0 });
    expect(identityKey(out.get(SEDAN)!)).toBe("honda|accord");
  });

  it("a VIN vPIC cannot decode is unknown (null), remembered briefly, and never guessed", async () => {
    const bad = "1HGCR2F33FA999999";
    const vpic = fixtureVpicFetch({ [bad]: { VIN: bad, Make: "", Model: "", ErrorCode: "7,11" } });
    const kv = new MemoryKv();
    const resolver = createVinIdentityResolver({ fetch: vpic.fetch, kv });
    const out = await resolver.resolve([bad, SEDAN]);
    expect(out.get(bad)).toBeNull();
    expect(out.get(SEDAN)).not.toBeNull();
    expect(resolver.stats()).toMatchObject({ unknown: 1, failed: 0 });
    await createVinIdentityResolver({ fetch: vpic.fetch, kv }).resolve([bad]);
    expect(vpic.posts).toHaveLength(1);
  });

  it("a decode with a bad check digit or an incomplete VIN is not trusted for identity", () => {
    const row = fixtureVpicRow(SEDAN)!;
    expect(identityFromVpicRow(row)).not.toBeNull();
    expect(identityFromVpicRow({ ...row, ErrorCode: "1" })).toBeNull();
    expect(identityFromVpicRow({ ...row, ErrorCode: "6" })).toBeNull();
    expect(identityFromVpicRow({ ...row, Model: "" })).toBeNull();
  });

  it("malformed VINs are unknown without any call", async () => {
    const vpic = fixtureVpicFetch();
    const out = await createVinIdentityResolver({ fetch: vpic.fetch }).resolve(["SHORT", "", null, "1HGCR2F33FA11318I"]);
    expect([...out.values()].every((v) => v === null)).toBe(true);
    expect(vpic.posts).toHaveLength(0);
  });

  it("a failed request is unknown for this run, counted as failed, and not cached", async () => {
    const kv = new MemoryKv();
    const down = (async () => new Response("busy", { status: 503 })) as typeof fetch;
    const resolver = createVinIdentityResolver({ fetch: down, kv });
    const out = await resolver.resolve([SEDAN]);
    // No answer at all: absent from the map (callers treat it as not looked up), counted as failed.
    expect(out.has(SEDAN)).toBe(false);
    expect(resolver.stats()).toMatchObject({ failed: 1, decoded: 0 });
    const ok = fixtureVpicFetch();
    const next = await createVinIdentityResolver({ fetch: ok.fetch, kv }).resolve([SEDAN]);
    expect(next.get(SEDAN)).not.toBeNull();
    expect(ok.posts).toHaveLength(1);
  });

  it("never exceeds the per-run batch cap; the rest stay unknown", async () => {
    const vpic = fixtureVpicFetch();
    const resolver = createVinIdentityResolver({ fetch: vpic.fetch, maxBatches: 1 });
    const out = await resolver.resolve(scanVins);
    expect(vpic.posts).toHaveLength(1);
    expect([...out.values()].filter(Boolean)).toHaveLength(VIN_DECODE_BATCH);
    expect(resolver.stats().failed).toBe(scanVins.length - VIN_DECODE_BATCH);
  });
});

const brief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000, userQuote: "Buy at $15,000 or less" },
  hardConstraints: [{ key: "bodyStyle", value: "sedan" }],
} as unknown as ShopperBrief;
const searchInput = {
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

function agentWith(rows: Listing[]) {
  return {
    ...resaleAgentOk([], []),
    knownVins: rows.map((l) => l.vin),
    listingsByVin: new Map(rows.map((l) => [l.vin.toUpperCase(), l] as const)),
    pnlByVin: new Map(),
  } as ReturnType<typeof resaleAgentOk>;
}

describe("the Resale decision matches on the VIN decode, not on listing text", () => {
  const sedan = listings.find((l) => l.vin === SEDAN)!;
  const accord = listings.find((l) => l.vin === ACCORD)!;

  async function decide(rows: Listing[], fetchComps: ResaleCompsFetcher, vpicFetch = fixtureVpicFetch().fetch) {
    return decideResaleFromAgentLoop({
      agent: agentWith(rows),
      identity: createVinIdentityResolver({ fetch: vpicFetch }),
      searchInput,
      brief,
      graphId: null,
      servKey: null,
      remainingMs: 200_000,
      now: new Date("2026-11-28T12:00:00Z"),
      nowYear: 2026,
      fetchComps,
    });
  }
  const capture = (seen: ResaleCompsGroup[][]): ResaleCompsFetcher => async (groups) => {
    seen.push([...groups]);
    return { results: groups.map((group) => ({ group, listings: [], source: "live" as const, calls: 1 })), calls: groups.length };
  };

  it("the Accord and the Accord Sedan share one comps group, queried with the decoded model", async () => {
    const seen: ResaleCompsGroup[][] = [];
    await decide([{ ...sedan, priceUsd: 6_500 }, { ...accord, priceUsd: 6_900 }], capture(seen));
    expect(seen).toHaveLength(1);
    const groups = seen[0]!;
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ identityKey: "honda|accord", model: "Accord" });
    expect(groups[0]!.vins.sort()).toEqual([ACCORD, SEDAN]);
    expect(groups[0]!.vins).not.toContain("Accord Sedan");
  });

  it("a car whose VIN will not decode gets no comps group and no comps-based profit, even with same-text comps", async () => {
    const lonely = { ...accord, priceUsd: 6_900 };
    const sameText = Array.from({ length: 6 }, (_, i) => ({ ...accord, vin: `1HGCR2E38FA04440${i}`, priceUsd: 12_000 + i * 100 }));
    const undecodable = fixtureVpicFetch({ [ACCORD]: { VIN: ACCORD, Make: "", Model: "", ErrorCode: "8" } });
    const seen: ResaleCompsGroup[][] = [];
    const out = await decide([lonely, ...sameText], capture(seen), undecodable.fetch);
    const row = out.decision.eligible.find((r) => r.vin.toUpperCase() === ACCORD);
    expect(row?.resaleMidUsd ?? null).toBeNull();
    expect(row?.profitMidUsd ?? null).toBeNull();
    expect((seen[0] ?? []).flatMap((g) => g.vins)).not.toContain(ACCORD);
  });

  it("the decode decides on real Dallas data: Corolla comps price a Corolla, and the same car with no decode stays unknown", async () => {
    const comps = (dallas.comps as unknown as Record<string, Listing[]>)["toyota|corolla|2013-2017|75201"]!;
    const base = comps.find((l) => l.vin === "5YFBURHE1EP023382")!;
    const subject: Listing = { ...base, vin: "2T1BURHE5FC452882", priceUsd: 6_900, distanceMiles: 12 };
    const pool = comps.filter((l) => l.vin !== subject.vin);
    const none: ResaleCompsFetcher = async () => ({ results: [], calls: 0 });
    const priced = await decide([subject, ...pool], none);
    expect(priced.decision.eligible.find((r) => r.vin === subject.vin)?.resaleMidUsd).toBeGreaterThan(0);
    const blind = fixtureVpicFetch({ [subject.vin]: { VIN: subject.vin, Make: "", Model: "", ErrorCode: "7" } });
    const unknown = await decide([subject, ...pool], none, blind.fetch);
    expect(unknown.decision.eligible.find((r) => r.vin === subject.vin)?.resaleMidUsd ?? null).toBeNull();
    expect(fixtureIdentity(subject.vin)).not.toBeNull();
  });
});

describe("no hand-written model-name rules in the comps identity path", () => {
  it("the body-word strip and model families are gone from source", () => {
    const root = path.resolve(__dirname, "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes("vin-identity.test") && !/resale-vin-identity\.test/.test(entry.name)) {
          if (/MODEL_BODY_SUFFIXES|\bmodelFamily\b|\bsameVehicleModel\b|MODEL_BODY_CLASS|\bmodelBodyFamily\b|\basDecodedListing\b|\bSUV_MODELS\b/.test(fs.readFileSync(full, "utf8"))) hits.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
