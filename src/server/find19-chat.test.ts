/**
 * Live Find 19, end to end through the Find chat turn (search loop and review graph stubbed): the shared evidence
 * stage decodes the scan and fetches same-model comps, progress is plain and journal-derived, the run carries the
 * search counts, and the run page's brief lines are the chat card's words.
 */
import { describe, expect, it, vi } from "vitest";
import type { Listing } from "@/domain/types";
import { MemoryKv } from "@/io/kv";
import { readRun } from "@/io/run-store";
import type { ResaleCompsFetcher } from "@/server/resale-comps";
import { createVinIdentityResolver } from "@/io/vin-identity";

const PRIUS_2018 = "JTDKBRFU7J3063310";
const PRIUS_2017 = "JTDKBRFU0H3553081";
const OLD_CAR = "1HGCM82633A004352";
const graphInputs: Array<Record<string, unknown>> = [];

vi.mock("@/server/find-agent/loop", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/find-agent/loop")>();
  return { ...real, runFindAgentLoop: vi.fn() };
});
vi.mock("@/server/find-graph-decide", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/find-graph-decide")>();
  return {
    ...real,
    runFindGraphDecide: vi.fn(async (input: Parameters<typeof real.runFindGraphDecide>[0]) => {
      graphInputs.push(input as unknown as Record<string, unknown>);
      return real.runFindGraphDecide({ ...input, graphId: null, sellerText: null });
    }),
  };
});

const listing = (vin: string, over: Partial<Listing> = {}): Listing =>
  ({ vin, year: 2018, make: "Toyota", model: "Prius", trim: "Two", miles: 136_527, priceUsd: 12_995, city: "Phoenix", state: "AZ", zip: "85004", dealer: "D", vdp: null, primaryImage: null, carfaxUrl: null, used: true, cpo: false, accidentCount: 0, distanceMiles: 10, source: "autodev", ...over }) as Listing;

function vpicFetch() {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).includes("DecodeVINValuesBatch")) return new Response("{}", { status: 404 });
    const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
    return new Response(JSON.stringify({ Results: vins.map((VIN) => ({ VIN, Make: "TOYOTA", Model: "Prius", ModelYear: VIN === PRIUS_2017 ? "2017" : "2018", ErrorCode: "0" })) }), { status: 200 });
  }) as typeof fetch;
}

describe("Find 19: the chat turn runs the shared evidence stage and reports in plain words", () => {
  it("decodes the scan, fetches comps for the thin pick, counts honestly, and writes plain lines", async () => {
    const { runFindAgentLoop } = await import("@/server/find-agent/loop");
    const { runFindChatTurn, storeFindChatSession } = await import("@/server/find-chat");
    const listings = [listing(PRIUS_2018), listing(PRIUS_2017, { year: 2017, priceUsd: 9_900 }), listing(OLD_CAR, { year: 2012, make: "Honda", model: "Accord", priceUsd: 8_000 })];
    vi.mocked(runFindAgentLoop).mockResolvedValue({
      ok: true,
      agentMode: "tools",
      toolRounds: 4,
      verdictReached: true,
      verdict: { summary: "Two Prius hybrids worth inspecting.", confidence: "low", picks: [{ vin: PRIUS_2018, label: "2018 Toyota Prius", action: "negotiate", offerUsd: null, why: "Hybrid commuter." }], relaxedConditions: [], passReason: null },
      droppedPicks: [],
      listingsByVin: new Map(listings.map((l) => [l.vin, l] as const)),
      knownVins: listings.map((l) => l.vin),
      journal: [
        { kind: "tool", name: "search_listings", ok: true, resultCount: 3, summary: "search ok", args: {} },
        { kind: "tool", name: "get_recalls_complaints", ok: true, summary: "recalls+complaints 2018 Toyota Prius: recalls=1 complaints=37", args: {}, result: { make: "Toyota", model: "Prius", year: 2018, recallsAvailable: true, recallCount: 1, recalls: [], complaintsAvailable: true, complaintCount: 37 } },
      ],
      relaxedConditions: [],
      featureRejections: [],
      featureFlags: [],
      servFeatures: null,
      shopperFacts: { budgetUsd: 15_000, zip: "85004", radiusMi: 50 },
    } as never);
    const kv = new MemoryKv();
    await storeFindChatSession(kv, {
      sessionId: "s19", userId: "u1", messages: [{ role: "user", content: "Need something reliable, around 15 grand", at: "" }], checkpoint: null, status: "awaiting_user", pendingQuestion: null,
      pendingBrief: { summary: "A reliable hybrid commuter.", budget: { maxUsd: 15_000, userQuote: "15 grand" }, zip: "85004", radiusMi: 50, hardConstraints: [{ key: "yearMin", value: "2015" }, { key: "title", value: "clean title only" }], softConstraints: [{ key: "fuel", value: "hybrid preferred" }], limits: { excludeTitleBrands: true, excludeAccidents: false, makes: [], milesMax: null, yearMin: 2015, yearMax: null, radiusWidened: false, judged: ["reliable for commuting"], minProfitUsd: null } } as never,
      confirmedBrief: null, spendKey: "k", idempotencyKey: "i", reserved: false, charged: false, result: null, error: null, updatedAt: "",
    });
    const id = { make: "TOYOTA", model: "Prius", year: 2018, series: null, trim: null, bodyClass: null };
    const comps = Array.from({ length: 6 }, (_, i) => listing(`JTDKARFU${String(i).padStart(9, "0")}`, { vehicleIdentity: id, priceUsd: 13_000 + i * 400, miles: 110_000 + i * 5_000 }));
    const fetchComps = vi.fn<ResaleCompsFetcher>(async (groups) => ({ results: groups.map((group) => ({ group, listings: comps, source: "live" as const, calls: 1 })), calls: groups.length }));
    const out = await runFindChatTurn({
      kv, userId: "u1", sessionId: "s19", confirmBrief: true, skipCredit: true, servKey: "k", autodevKey: "a",
      fetchImpl: vpicFetch(), identity: createVinIdentityResolver({ fetch: vpicFetch() }), fetchComps, graphId: null,
    });
    expect(out.status).toBe(200);
    // 1. Every car decoded before the decision; extra same-model listings fetched for the thin pick, pricing only.
    expect(fetchComps).toHaveBeenCalledTimes(1);
    const input = graphInputs.at(-1)!;
    const pool = input.marketPool as Listing[];
    expect(pool.find((l) => l.vin === PRIUS_2018)?.vehicleIdentity?.model).toBe("Prius");
    expect((input.compsPool as Listing[]).length).toBe(6);
    // The loop's complaint count reached the candidate (and with it the dossier).
    const ranked = (input.bestDeal as { ranked: Array<{ key: string; complaintCount?: number | null }> }).ranked;
    expect(ranked.find((r) => r.key === PRIUS_2018)?.complaintCount).toBe(37);
    // 2/3. Plain, journal-derived progress; honest counts on the result and the run.
    const body = out.body as { messages: Array<{ role: string; content: string }>; result: { searchCounts: { found: number; passedLimits: number }; runId: string; priceBadgeByVin: Record<string, { fairValueUsd: number | null; sampleSize: number | null }> } };
    // The pick's price comparison now reads the extra same-model listings: it has a fair value.
    expect(body.result.priceBadgeByVin[PRIUS_2018]?.fairValueUsd).not.toBeNull();
    expect(body.result.priceBadgeByVin[PRIUS_2018]?.sampleSize ?? 0).toBeGreaterThanOrEqual(3);
    const progress = body.messages.filter((m) => m.role === "progress").map((m) => m.content);
    expect(progress).toContain("Search finished: 3 cars seen in 1 search.");
    expect(progress.join(" ")).not.toMatch(/recalls\+complaints|available=|ok=\d|rejected|deferred/);
    expect(body.result.searchCounts).toMatchObject({ found: 3, passedLimits: 2, droppedByLimit: [{ limit: "year", count: 1 }] });
    // 5. The run page's brief lines are the chat card's words.
    const run = await readRun(kv, body.result.runId);
    const clar = (run?.inputs as { clarifications?: string[] } | undefined)?.clarifications ?? [];
    expect(clar).toContain("You asked for: 2015 or newer");
    expect(clar).toContain("Nice to have: hybrid preferred");
    expect(clar.join(" ")).not.toMatch(/Hard |Soft |=/);
  });
});
