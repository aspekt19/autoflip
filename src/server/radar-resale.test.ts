import { describe, expect, it } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import { MemoryKv } from "@/io/kv";
import type { SavedSearch, WatchAlert } from "@/domain/radar-watch";
import type { ShopperBrief } from "@/domain/shopper-brief";
import { resaleListing } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { judgeRadarResaleWatch, pricingAttemptsKey } from "@/server/radar-resale";
import { resaleWatchCriteriaFromBrief } from "@/server/radar-watch-create";
import { storePricingAttempts } from "@/server/radar-store";
import type { GraphRunResult } from "@/server/serv/graph";
import { decoderDouble } from "@/io/vin-identity.test-support";

const GRAPH = "gr_28beee6b8bffe5a9";
const FRESH = "4T1B11HK5KU200001";
const NOW = new Date("2026-11-28T10:00:00Z");

const comps = [17_200, 17_600, 18_000, 18_300, 18_800, 19_200].map((priceUsd, i) =>
  resaleListing({ vin: `4T1B11HK5KU10000${i}`, year: 2019, make: "Toyota", model: "Camry", miles: 70_000, priceUsd, distanceMiles: 20 } as never),
);
const freshCamry = (priceUsd = 12_900) =>
  resaleListing({ vin: FRESH, year: 2019, make: "Toyota", model: "Camry", miles: 68_000, priceUsd, distanceMiles: 15, vdp: "https://dealer.example/camry" } as never);

const watch: SavedSearch = {
  id: "w1",
  ownerId: "u1",
  name: "Resale test",
  mode: "flip",
  criteria: { priceMax: 15_000, zip: "75201", radiusMiles: 50, minProfitUsd: 1_500 },
  createdAt: "2026-11-28T09:00:00Z",
  enabled: true,
  preset: false,
  lastCheckedAt: null,
};

function graph(text: string, calls: string[] = []) {
  return (async (args: { instructions: string }) => {
    calls.push(args.instructions);
    return { ok: true, text, payload: {}, meta: { graphId: GRAPH, runId: "run-9", responseId: null, steps: null } as GraphRunResult["meta"] };
  }) as never;
}
const reply = (action = "buy", confidence = "medium") =>
  `Pick: ${FRESH}\nAction: ${action}\nConfidence: ${confidence}\nReview: confirmed\nStrong calculated profit.\nEvidence: car:${FRESH}, pnl:${FRESH}`;

async function judge(opts: { target?: number; listings?: ReturnType<typeof freshCamry>[]; book?: Map<string, number | null>; alerts?: WatchAlert[]; runGraph?: never; calls?: string[] }) {
  const calls = opts.calls ?? [];
  return judgeRadarResaleWatch({
    search: opts.target ? { ...watch, criteria: { ...watch.criteria, minProfitUsd: opts.target } } : watch,
    listings: opts.listings ?? [...comps, freshCamry()],
    book: opts.book ?? new Map(comps.map((c) => [c.vin, c.priceUsd] as const)),
    alerts: opts.alerts ?? [],
    kv: new MemoryKv(),
    now: NOW,
    fetchImpl: fetch,
    graphId: GRAPH,
    servKey: "test-key",
    servAllowed: true,
    remainingMs: 100_000,
    testMode: true,
    runGraph: opts.runGraph ?? graph(reply(), calls),
    identity: decoderDouble(opts.listings ?? [...comps, freshCamry()]),
  });
}

describe("Deal Radar Resale watch: same decision path as Resale chat", () => {
  it("target met: the review graph decides, the profit is a computed number over the target, one alert", async () => {
    const calls: string[] = [];
    const out = await judge({ calls });
    expect(calls).toHaveLength(1);
    // Only the new car is offered to the graph; already-seen cars are pricing data only.
    expect(JSON.parse(calls[0]!).permitted_car_keys).toEqual([FRESH]);
    expect(out.rows).toHaveLength(1);
    const row = out.rows[0]!;
    expect(row.kind).toBe("alert");
    expect(row.resale.decidedBy).toBe("graph");
    expect(row.resale.profitMidUsd).toBeGreaterThanOrEqual(1_500);
    expect(row.resale.compCount).toBeGreaterThanOrEqual(5);
    expect(row.why).toMatch(/^Profit target met: about \$[\d,]+ calculated profit/);
    expect(out.activity).toMatchObject({ profile: "resale_graph_decide", ok: true, decision: "alert", alerted: true, responseId: "run-9" });
    expect(out.markSeen.map((r) => r.vin)).toContain(FRESH);
  });

  it("records which comparison width priced the car, in the journal counts and the alert text", async () => {
    const out = await judge({});
    expect(out.journalStep.counts.matchSteps).toEqual({ exact: 1 });
    expect(out.journalStep.why).toMatch(/Comparison used for priced cars: 1 exact match/);
    expect(out.rows[0]!.pnl.compMatch?.step).toBe("exact");
    expect(out.rows[0]!.why).toMatch(/Resale is the middle of \d+ similar listings: exact match \(same trim family/);
  });

  it("below target: no graph call, no alert, and the note says why", async () => {
    const calls: string[] = [];
    const out = await judge({ calls, target: 5_000 });
    expect(calls).toHaveLength(0);
    expect(out.rows).toHaveLength(0);
    expect(out.activity).toBeNull();
    expect(out.notes[0]).toMatch(/The review graph was not called because no new car has a calculated profit of at least \$5,000/);
    expect(out.notes[0]).toMatch(/1 eligible, 1 priced, 0 with unknown profit, 0 meeting the \$5,000 target/);
    expect(out.journalStep.decided).toBe("Resale judgement");
    expect(out.journalStep.counts).toMatchObject({ new: 1, eligible: 1, priced: 1, unknown: 0, meetingTarget: 0 });
    expect(out.markSeen.map((r) => r.vin)).toContain(FRESH);
    expect(out.pricingAttempts).toEqual([]);
  });

  it("unknown profit (too few similar listings) never triggers a target-met alert", async () => {
    const calls: string[] = [];
    const lone = resaleListing({ vin: "1HGCV1F30LA900001", year: 2020, make: "Honda", model: "Accord", miles: 50_000, priceUsd: 9_000, distanceMiles: 10 } as never);
    const out = await judge({ calls, listings: [...comps, lone] });
    expect(calls).toHaveLength(0);
    expect(out.rows).toHaveLength(0);
    expect(out.notes[0]).toMatch(/1 with unknown profit/);
    expect(out.journalStep.counts.unknown).toBe(1);
    expect(out.journalStep.counts.retrying).toBe(1);
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).not.toContain("1HGCV1F30LA900001");
    expect(out.notes[0]).toMatch(/will be tried again/);
  });

  it("low decision confidence: the car is a candidate to check, not an alert", async () => {
    const out = await judge({ runGraph: graph(reply("buy", "low")) });
    expect(out.rows.map((r) => r.kind)).toEqual(["candidate"]);
    expect(out.rows[0]!.resale.candidateReason).toMatch(/confidence is low/);
    expect(out.rows[0]!.why).toMatch(/^Candidate to check: .* Not an alert: /);
    expect(out.activity?.alerted).toBe(false);
  });

  it("graph passes: target-meeting car becomes a candidate with the reason", async () => {
    const out = await judge({ runGraph: graph(reply("pass")) });
    expect(out.rows.map((r) => r.kind)).toEqual(["candidate"]);
    expect(out.rows[0]!.resale.candidateReason).toMatch(/passed on it/);
  });

  it("dedupe: a VIN already alerted on this watch is not judged or alerted again", async () => {
    const calls: string[] = [];
    const prior = { id: "a1", searchId: "w1", vin: FRESH, status: "new" } as WatchAlert;
    const out = await judge({ calls, alerts: [prior] });
    expect(calls).toHaveLength(0);
    expect(out.rows).toHaveLength(0);
    expect(out.notes[0]).toMatch(/No new listings since the last check/);
    expect(out.journalStep.decided).toBe("Resale judgement");
  });

  it("graph failure: no alert, and the target-meeting car stays unseen so the next run retries", async () => {
    const failing = (async () => ({
      ok: false,
      error: "timeout",
      transportErrorClass: "timeout",
      payload: null,
      meta: { graphId: GRAPH, runId: null, responseId: null, steps: null } as GraphRunResult["meta"],
    })) as never;
    const out = await judge({ runGraph: failing });
    expect(out.rows.every((r) => r.kind === "candidate")).toBe(true);
    expect(out.markSeen.map((r) => r.vin)).not.toContain(FRESH);
    expect(out.activity).toMatchObject({ ok: false, decision: "error" });
    expect(out.notes[0]).toMatch(/will be judged again next run/);
    expect(out.journalStep.counts.meetingTarget).toBeGreaterThan(0);
  });

  it("a real price drop on a seen car makes it new again", async () => {
    const calls: string[] = [];
    const book = new Map<string, number | null>(comps.map((c) => [c.vin, c.priceUsd] as const));
    book.set(FRESH, 14_500);
    const out = await judge({ calls, book });
    expect(calls).toHaveLength(1);
    expect(out.rows[0]?.priceDropFrom).toBe(14_500);
  });

  it("the confirmed brief's hard limits apply: a car breaking them is never a candidate", async () => {
    const calls: string[] = [];
    const brief = { summary: "Sedan flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 15_000 }, notes: null, hardConstraints: [{ key: "max_miles", value: "50000" }], limits: briefLimits({ milesMax: 50_000 }) } as unknown as ShopperBrief;
    const out = await judgeRadarResaleWatch({
      search: { ...watch, criteria: { ...watch.criteria, resaleBrief: brief } },
      listings: [...comps, freshCamry()],
      book: new Map(comps.map((c) => [c.vin, c.priceUsd] as const)),
      alerts: [],
      kv: new MemoryKv(),
      now: NOW,
      fetchImpl: fetch,
      graphId: GRAPH,
      servKey: "k",
      servAllowed: true,
      remainingMs: 100_000,
      testMode: true,
      runGraph: graph(reply(), calls),
    });
    expect(calls).toHaveLength(0);
    expect(out.rows).toHaveLength(0);
    expect(out.notes[0]).toMatch(/The review graph was not called because none of the listings passed the hard limits/);
  });
});

describe("Resale watch criteria from a confirmed brief", () => {
  it("keeps budget, location and objective limits (body is judged by SERV, not a watch filter), and stores the brief and the target", () => {
    const brief = {
      summary: "Sedan flip under $15k near Dallas",
      zip: "75201",
      radiusMi: 75,
      budget: { maxUsd: 15_000 },
      notes: null,
      hardConstraints: [
        { key: "body_style", value: "sedan" },
        { key: "max_miles", value: "100000" },
      ],
      limits: briefLimits({ judged: ["sedan"], milesMax: 100_000 }),
    } as unknown as ShopperBrief;
    const built = resaleWatchCriteriaFromBrief(brief, { sessionId: "s1", minProfitUsd: 1_500 });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.criteria).toMatchObject({
      priceMax: 15_000,
      zip: "75201",
      radiusMiles: 75,
      milesMax: 100_000,
      minProfitUsd: 1_500,
      criteriaOrigin: "resale",
      originSearchId: "s1",
    });
    expect(built.criteria.resaleBrief).toBe(brief);
    expect(built.criteria.bodyStyle).toBeUndefined();
    expect(built.name).toMatch(/profit ≥ \$1,500/);
  });

  it("refuses a brief without a ZIP or budget", () => {
    const noZip = { summary: "", zip: null, radiusMi: null, budget: { maxUsd: 9_000 }, notes: null } as unknown as ShopperBrief;
    expect(resaleWatchCriteriaFromBrief(noZip, { sessionId: "s" }).ok).toBe(false);
  });
});


describe("Deal Radar Resale watch: bounded pricing retries", () => {
  const elantraVin = "KMHLM4DG1TU000001";
  const sentraVin = "3N1AB8CV4MY000009";
  const elantra = resaleListing({ vin: elantraVin, year: 2026, make: "Hyundai", model: "Elantra", miles: 4_000, priceUsd: 14_900, distanceMiles: 10 } as never);
  const sentra = resaleListing({ vin: sentraVin, year: 2021, make: "Nissan", model: "Sentra", miles: 48_000, priceUsd: 12_900, distanceMiles: 10 } as never);

  async function judgeWith(opts: {
    listings?: ReturnType<typeof resaleListing>[];
    book?: Map<string, number | null>;
    kv?: MemoryKv;
    fetchComps?: Parameters<typeof judgeRadarResaleWatch>[0]["fetchComps"];
    now?: Date;
  }) {
    const kv = opts.kv ?? new MemoryKv();
    return judgeRadarResaleWatch({
      search: watch,
      listings: opts.listings ?? [elantra, sentra],
      book: opts.book ?? new Map(),
      alerts: [],
      kv,
      now: opts.now ?? NOW,
      fetchImpl: fetch,
      graphId: GRAPH,
      servKey: "test-key",
      servAllowed: true,
      remainingMs: 100_000,
      testMode: true,
      runGraph: (async () => { throw new Error("graph must not run"); }) as never,
      fetchComps: opts.fetchComps,
      identity: decoderDouble(opts.listings ?? [elantra, sentra]),
    });
  }

  function emptyFetcher(log: string[][]) {
    return (async (groups: Array<{ model: string; vins: string[] }>) => {
      log.push(groups.map((g) => g.model));
      return {
        results: groups.map((g) => ({ group: g, listings: [], source: "live" as const, calls: 1 })),
        calls: groups.length,
      };
    }) as never;
  }

  it("leaves an unpriced car unseen, increments its attempt, and says it will be tried again", async () => {
const kv = new MemoryKv();
    const log: string[][] = [];
    const out = await judgeWith({ kv, listings: [elantra], fetchComps: emptyFetcher(log) });
    expect(out.rows).toHaveLength(0);
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).not.toContain(elantraVin);
    expect(out.pricingAttempts).toEqual([
      expect.objectContaining({ vin: elantraVin, attempts: 1, firstAt: NOW.toISOString(), lastAt: NOW.toISOString() }),
    ]);
    expect(out.journalStep.counts).toMatchObject({ new: 1, eligible: 1, priced: 0, unknown: 1, meetingTarget: 0, retrying: 1 });
    expect(out.journalStep.why).toMatch(/will be tried again \(up to 3 attempts or 7 days\)/);
    expect(out.journalStep.decided).toBe("Resale judgement");
  });

  it("looks cars up in the order the graph returned and counts each attempt", async () => {
const kv = new MemoryKv();
    await storePricingAttempts(kv, pricingAttemptsKey(watch), [
      { vin: elantraVin, attempts: 1, firstAt: "2026-11-27T10:00:00.000Z", lastAt: "2026-11-27T10:00:00.000Z" },
    ]);
    const log: string[][] = [];
    const out = await judgeWith({ kv, fetchComps: emptyFetcher(log) });
    expect(log[0]!.length).toBeGreaterThan(0);
    expect(out.pricingAttempts.find((r) => r.vin === sentraVin)?.attempts).toBe(1);
    expect(out.pricingAttempts.find((r) => r.vin === elantraVin)?.attempts).toBe(2);
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).not.toEqual(expect.arrayContaining([elantraVin, sentraVin]));
  });

  it("closes an unpriced car after 3 comps attempts", async () => {
const kv = new MemoryKv();
    await storePricingAttempts(kv, pricingAttemptsKey(watch), [
      { vin: elantraVin, attempts: 2, firstAt: "2026-11-26T10:00:00.000Z", lastAt: "2026-11-27T10:00:00.000Z" },
    ]);
    const out = await judgeWith({ kv, listings: [elantra], fetchComps: emptyFetcher([]) });
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).toContain(elantraVin);
    expect(out.pricingAttempts).toEqual([]);
    expect(out.journalStep.counts.retrying).toBe(0);
    expect(out.journalStep.why).toMatch(/reached the pricing-retry limit and was closed/);
  });

  it("closes an unpriced car 7 days after the first attempt", async () => {
const kv = new MemoryKv();
    await storePricingAttempts(kv, pricingAttemptsKey(watch), [
      { vin: elantraVin, attempts: 1, firstAt: "2026-11-20T10:00:00.000Z", lastAt: "2026-11-20T10:00:00.000Z" },
    ]);
    const later = new Date("2026-11-28T10:00:00Z"); // 8 days later
    const out = await judgeWith({ kv, listings: [elantra], now: later, fetchComps: emptyFetcher([]) });
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).toContain(elantraVin);
    expect(out.pricingAttempts).toEqual([]);
    expect(out.journalStep.why).toMatch(/reached the pricing-retry limit and was closed/);
  });

  it("closes a previously unpriced car that has left the listings", async () => {
const kv = new MemoryKv();
    await storePricingAttempts(kv, pricingAttemptsKey(watch), [
      { vin: elantraVin, attempts: 1, firstAt: NOW.toISOString(), lastAt: NOW.toISOString() },
    ]);
    const out = await judgeWith({ kv, listings: [sentra], book: new Map([[sentraVin, 12_900]]), fetchComps: emptyFetcher([]) });
    expect(out.markSeen.map((r) => r.vin.toUpperCase())).toContain(elantraVin);
    expect(out.pricingAttempts.map((r) => r.vin)).not.toContain(elantraVin);
    expect(out.journalStep.why).toMatch(/left the listings and was closed/);
  });
});
