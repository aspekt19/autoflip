import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { selectBestDealOnEvidence } from "@/domain/find-best-deal";
import { explicitNeedFromText, type StructuredNeed } from "@/domain/need";
import type { Listing } from "@/domain/types";
import type { ShopperBrief } from "@/domain/shopper-brief";
import { mapFindAgentLoopToDecide } from "@/server/find-agent/map-to-decide";
import { runFindGraphDecide } from "@/server/find-graph-decide";
import { toListing } from "../../eval/comparison/arms";
import type { FindCaseFixture } from "../../eval/comparison/types";

const fixtures = JSON.parse(readFileSync(resolve(process.cwd(), "eval/comparison/fixtures/find-cases.json"), "utf8")).cases as FindCaseFixture[];

function setUp() {
  const fixture = fixtures.find((f) => f.id === "find-family-suv-15k-68114")!;
  const parsed = explicitNeedFromText(fixture.query, "personal");
  const need: StructuredNeed = { ...parsed, budgetKnown: true, budgetUsd: fixture.budgetUsd, zip: fixture.zip, note: fixture.query };
  const listings = fixture.listings.filter((r) => r.availability !== "sold").map(toListing);
  const marketPool = [...fixture.listings, ...fixture.comps].map(toListing);
  const bestDeal = selectBestDealOnEvidence({ need, listings, marketPool, nowYear: 2026 });
  const shortlistKeys = bestDeal.ranked.filter((r) => !r.excludedFromPick).slice(0, 5).map((r) => r.key);
  const byVin = new Map<string, Listing>();
  for (const row of listings) if (row.vin) byVin.set(row.vin.toUpperCase(), row);
  const picks = shortlistKeys.slice(0, 3).map((k) => byVin.get(k.toUpperCase())!).map((row) => ({ vin: row.vin!, label: `${row.year} ${row.make} ${row.model}`, action: "negotiate" as const, offerUsd: null, why: "loop" }));
  const loop = mapFindAgentLoopToDecide({
    agent: { ok: true, agentMode: "tools", toolRounds: 0, verdictReached: true, verdict: { summary: "s", confidence: "high", picks, relaxedConditions: [], passReason: null }, droppedPicks: [], listingsByVin: byVin, journal: [], relaxedConditions: [] } as never,
  });
  return { need, marketPool, loop: loop! };
}

describe("Find: facts learned from seller pages are gated before the graph", () => {
  it("never sends a car whose seller page states a branded title when the shopper rules title problems out", async () => {
    const { need, marketPool, loop } = setUp();
    const brandedKey = loop.agentVerdict.pick!.key.toUpperCase();
    const sent: Array<{ permitted_car_keys: string[]; cars: Array<{ slot: string; key: string }> }> = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      const input = JSON.parse(JSON.parse(init.body).instructions);
      sent.push(input);
      const text = `Pick: car_1\nAction: negotiate\nConfidence: medium\nReview: kept\ncar_1 is the best remaining fit.\nEvidence: car:${input.cars[0].key}`;
      return new Response(JSON.stringify({ id: "resp_x", output_text: text }), { status: 200, headers: { "content-type": "application/json", "x-openserv-request-id": "req-x" } });
    }) as unknown as typeof fetch;
    const brief = { goal: "find", hardConstraints: [{ key: "title", value: "no title problems" }], limits: { excludeTitleBrands: true, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false } } as unknown as ShopperBrief;
    const out = await runFindGraphDecide({
      need,
      brief,
      bestDeal: loop.bestDeal,
      agentVerdict: loop.agentVerdict,
      shortlistKeys: loop.shortlistKeys,
      marketPool,
      servKey: "test-key",
      fetchImpl,
      remainingRouteMs: 200_000,
      graphId: "gr_28beee6b8bffe5a9",
      sellerText: (async (targets: ReadonlyArray<{ key: string }>) => ({
        byKey: new Map(
          targets.map((t) => [
            t.key,
            t.key.toUpperCase() === brandedKey
              ? { state: "known", reason: null, url: null, text: "Branded title", droppedClaims: 0, checkedAt: null, claims: [{ kind: "title_status", statement: "Branded title", quote: "Branded title", concern: true, conflictsWith: null, source: "seller_stated" }] }
              : { state: "unknown", reason: null, url: null, text: null, claims: [], droppedClaims: 0, checkedAt: null },
          ]),
        ),
        stats: { requested: targets.length, cacheHits: 0, pagesFetched: targets.length, pagesFailed: 0, servCalls: 0, noLink: 0, skippedOverCap: 0 },
      })) as never,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.permitted_car_keys.map((k) => k.toUpperCase())).not.toContain(brandedKey);
    expect(out.decidedBy).toBe("graph");
    expect(out.agentVerdict.pick?.key.toUpperCase()).not.toBe(brandedKey);
    expect(out.bestDeal.ranked.map((r) => r.key.toUpperCase())).not.toContain(brandedKey);
  });
});
