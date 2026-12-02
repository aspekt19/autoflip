import { afterEach, describe, expect, it, vi } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import { graphCallsFor } from "@/domain/graph-review-plan";
import { decoderDouble } from "@/io/vin-identity.test-support";
import { resaleAgentOk, resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import {
  buildResaleDecideGraphInput,
  parkAgentForDecide,
  parkedReviewProgress,
  resaleEligibilityContext,
  restoreAgentForDecide,
  shopperWordsForGraph,
  stepResaleDecide,
  type ResaleReviewProgress,
} from "@/server/resale-graph-decide";
import type { GraphRunResult } from "@/server/serv/graph";
import type { ResaleScreenRunner } from "@/server/resale-screen";

const GRAPH = "gr_28beee6b8bffe5a9";
const brief = {
  summary: "Flip a compact SUV.",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 60_000, userQuote: null },
  notes: null,
  hardConstraints: [
    { key: "vehicle", value: "compact SUV" },
    { key: "title", value: "no title problems" },
  ],
  limits: briefLimits({ excludeTitleBrands: true }),
} as unknown as ShopperBrief;
const searchInput: ResaleSearchInput = {
  budgetUsd: 60_000,
  zip: "75201",
  distanceMiles: 50,
  bodyStyle: null,
  preferredMakes: [],
  preferredModels: [],
  yearMin: null,
  yearMax: null,
  milesMax: null,
  repairAbility: "unknown",
  targetProfitUsd: 1_000,
  asIs: false,
  sellWithinDays: null,
  timeToSell: "any",
  resaleChannel: "private_party",
  freeText: "",
};
const WMI = ["1HGCV1F3", "4T1B11HK", "1N4BL4BV", "5NPEH4J2", "5XXG14J2", "JM1GL1VM"] as const;
const MODELS = [["Honda", "Accord"], ["Toyota", "Camry"], ["Nissan", "Altima"], ["Hyundai", "Sonata"], ["Kia", "K5"], ["Mazda", "Mazda6"]] as const;

function rows(n: number, askUsd: (i: number) => number = (i) => 12_000 + 50 * i) {
  return Array.from({ length: n }, (_, i) => {
    const [make, model] = MODELS[i % MODELS.length]!;
    const vin = `${WMI[i % WMI.length]}0LA${String(100_000 + i).padStart(6, "0")}`;
    return resaleRow({
      listing: resaleListing({ vin, year: 2020, make, model, miles: 50_000 + i * 100, priceUsd: askUsd(i) }),
      resaleMidUsd: 40_000,
      profitMidUsd: 20_000 - 10 * i,
      targetProfitUsd: 1_000,
      distanceMiles: 10,
    });
  });
}

/** A graph double that picks the cheapest ask and moves a fake clock by `stepMs` per call (calls run 10 at a time, so a 40 s call costs about 4 s of the request). */
function slowCheapestGraph(clock: { t: number }, stepMs: number, calls: string[][]) {
  return async (args: { instructions: string }): Promise<GraphRunResult> => {
    clock.t += stepMs;
    const input = JSON.parse(args.instructions) as { cars: Array<{ slot: string; key: string; asking_price: number }> };
    calls.push(input.cars.map((c) => c.key));
    const sorted = [...input.cars].sort((a, b) => a.asking_price - b.asking_price);
    const text = [`Pick: ${sorted[0]!.slot}`, "Action: buy", "Confidence: medium", "Review: kept", `Second: ${sorted[1]?.slot ?? "none"} — x`, `Third: ${sorted[2]?.slot ?? "none"} — x`, "Offer: 5% under — room", `Evidence: car:${sorted[0]!.key}`].join("\n");
    return { ok: true, text, payload: {}, meta: { graphId: GRAPH, runId: `run-${calls.length}`, responseId: null, steps: null } as GraphRunResult["meta"] };
  };
}

const quietSeller = (asked: string[], branded: Set<string> = new Set()) =>
  (async (targets: ReadonlyArray<{ key: string }>) => {
    asked.push(...targets.map((t) => t.key));
    const byKey = new Map(
      targets.map((t) => [
        t.key,
        branded.has(t.key)
          ? { state: "known", reason: null, url: null, text: "Branded title", claims: [{ kind: "title_status", statement: "Branded.", quote: "Branded title", concern: true, conflictsWith: null, source: "seller_stated" }], droppedClaims: 0, checkedAt: null }
          : { state: "unknown", reason: null, url: null, text: null, claims: [], droppedClaims: 0, checkedAt: null },
      ] as const),
    );
    return { byKey, stats: { requested: targets.length, cacheHits: 0, pagesFetched: targets.length, pagesFailed: 0, servCalls: 1, noLink: 0, skippedOverCap: 0 } };
  }) as never;

/** Drive the decision like the chat does: one step per request, the progress saved (as JSON) between requests. */
async function runToEnd(n: number, opts: { stepMs: number; branded?: Set<string>; runScreen?: ResaleScreenRunner | null; firstRequestMs?: number; askUsd?: (i: number) => number }) {
  const clock = { t: 1_800_000_000_000 };
  vi.spyOn(Date, "now").mockImplementation(() => clock.t);
  const all = rows(n, opts.askUsd);
  const agent = resaleAgentOk(all, [...all].reverse().slice(0, 3).map((r) => ({ vin: r.vin, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null })));
  let parked = JSON.parse(JSON.stringify(parkAgentForDecide(agent)));
  const calls: string[][] = [];
  const asked: string[] = [];
  const runGraph = slowCheapestGraph(clock, opts.stepMs, calls);
  for (let request = 1; request <= 20; request += 1) {
    const step = await stepResaleDecide({
      agent: restoreAgentForDecide(parked),
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "test-key",
      // The first request is what the search left; every later one starts fresh (the chat step limit).
      remainingMs: request === 1 ? (opts.firstRequestMs ?? 285_000) : 285_000,
      nowYear: 2026,
      sellerText: quietSeller(asked, opts.branded),
      reviewAll: true,
      runScreen: opts.runScreen === undefined ? null : opts.runScreen,
      runGraph: runGraph as never,
      review: { resume: parkedReviewProgress(parked), pausable: true },
    });
    if (!step.pending) return { out: step.out!, calls, asked, requests: request, all };
    expect(step.note).toMatch(/^(The review graph is comparing all \d+ eligible cars|Search finished\. The screening model)/);
    parked = JSON.parse(JSON.stringify({ ...parked, review: step.pending satisfies ResaleReviewProgress }));
  }
  throw new Error("the review did not finish");
}

afterEach(() => vi.restoreAllMocks());

describe("Flip: the review graph has its own budget across requests (live Flip 10)", () => {
  it("without a screening, the graph's own knockout reviews every eligible car over several requests, no round starved of time", async () => {
    const n = 130;
    const { out, calls, asked, requests, all } = await runToEnd(n, { stepMs: 10_000 });
    expect(out.decision.decidedBy).toBe("graph");
    const nReview = out.decision.review!.eligible;
    expect(nReview).toBeGreaterThan(0);
    expect(nReview).toBeLessThanOrEqual(n);
    expect(out.decision.review?.reviewed).toBe(nReview);
    expect(out.decision.review?.beyondCap).toBe(0);
    expect(out.decision.review?.timeLimited).toBe(false);
    expect(calls).toHaveLength(graphCallsFor(nReview));
    expect(out.decision.review!.rounds.every((r) => r.attemptTimes.every((a) => a.timeoutMs === 90_000))).toBe(true);
    if (requests > 1) {
      expect(out.decision.review?.note).toMatch(new RegExp(`The review ran over ${requests} requests`));
    }
    expect(out.decision.review?.note).toMatch(new RegExp(`^The review graph reviewed ${nReview} of ${nReview} eligible cars:`));
    expect(out.decision.pickVin).toBe(all[0]!.vin.toUpperCase());
    const firstRoundGroups = Math.ceil(nReview / 5);
    expect(new Set(asked).size).toBe(firstRoundGroups);
    expect(asked.length).toBe(firstRoundGroups);
  });

  it("the fallback knockout's ceiling at run 10's size: 524 eligible cars in 132 graph calls over several requests", async () => {
    const { out, calls, requests } = await runToEnd(524, { stepMs: 4_000 });
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.review?.reviewed).toBe(524);
    expect(calls).toHaveLength(132);
    expect(requests).toBeGreaterThan(1);
    expect(out.decision.review?.note).toMatch(/^The review graph reviewed 524 of 524 eligible cars: 105 group rounds of up to 5 cars, 21 second-round groups between the 105 group winners, 5 third-round groups between the 21 second-round winners, then a final round between the 5 third-round winners\./);
  }, 60_000);

  it("524 eligible cars: the screening model reads all of them in ONE call, the graph decides on its shortlist", async () => {
    const n = 524;
    const screenCalls: Array<{ lines: string[]; shopper: string }> = [];
    // A double that shortlists the 7 cheapest asks (the real model chooses freely), plus one id that is not a car.
    const runScreen: ResaleScreenRunner = async (body) => {
      const input = JSON.parse(body.user) as { cars: string; shopper: string; columns: string };
      const lines = input.cars.split("\n");
      screenCalls.push({ lines, shopper: input.shopper });
      const byAsk = lines.map((l) => l.split("|")).sort((a, b) => Number(a[5]) - Number(b[5]));
      const shortlist = [...byAsk.slice(0, 7).map((c) => ({ key: c[0]!, reason: `Ask ${c[5]} with profit mid ${c[9]}.` })), { key: "1HGCV1F30LA999999", reason: "not a car in the table" }];
      return { ok: true, text: JSON.stringify({ shortlist, others: "The rest ask more for the same profit." }), model: "test", shadowOutcome: "", rawStatus: 200, proof: { openserv: { id: "chatcmpl-screen-1" } }, httpAttempts: 1, transportPolicy: "production", responseShape: null } as never;
    };
    const { out, calls, asked, requests, all } = await runToEnd(n, { stepMs: 4_000, runScreen });
    expect(screenCalls).toHaveLength(1);
    expect(screenCalls[0]!.lines).toHaveLength(n);
    expect(screenCalls[0]!.shopper).toMatch(/compact SUV/);
    expect(out.decision.decidedBy).toBe("graph");
    // 7 shortlisted: two groups of up to five, then the final between their winners.
    expect(calls).toHaveLength(3);
    expect(new Set(calls.flat()).size).toBe(7);
    expect(out.decision.pickVin).toBe(all[0]!.vin.toUpperCase());
    // Seller pages only for the shortlist.
    expect(new Set(asked).size).toBe(7);
    expect(requests).toBe(1);
    const screen = out.decision.review?.screen;
    expect(screen?.ok && screen.shortlist).toHaveLength(7);
    expect(screen?.ok && screen.ignoredKeys).toEqual(["1HGCV1F30LA999999"]);
    expect(out.decision.review?.note).toMatch(/^The screening model read all 524 eligible cars in one call and chose 7 for the final decision, each with its own reason, in [\d.]+ s\. 1 id it named is not in the table and was ignored\. The review graph reviewed 7 of the 7 shortlisted cars/);
    // The screening is its own journal step (sealed with the decision), with its response id and every reason.
    const step = out.delivery.journal?.steps.find((s) => s.kind === "triage" && s.model === "serv:resale_screen");
    expect(step?.responseId).toBe("chatcmpl-screen-1");
    expect(step?.why).toMatch(/Ask \d+ with profit mid/);
    expect(step?.rejected).toMatch(/ignored ids not in the table: 1HGCV1F30LA999999/);
  });

  it("live Flip 11: a shortlisted car set aside on its seller page is still named, and the verdict carries each shortlisted car's name and reason", async () => {
    const n = 12;
    const all = rows(n);
    const branded = new Set([all[0]!.vin.toUpperCase()]);
    const runScreen: ResaleScreenRunner = async (body) => {
      const input = JSON.parse(body.user) as { cars: string };
      const byAsk = input.cars.split("\n").map((l) => l.split("|")).sort((a, b) => Number(a[5]) - Number(b[5]));
      const shortlist = byAsk.slice(0, 5).map((c) => ({ key: c[0]!, reason: `Ask ${c[5]}.` }));
      return { ok: true, text: JSON.stringify({ shortlist, others: "The rest ask more for the same profit." }), model: "test", shadowOutcome: "", rawStatus: 200, proof: { openserv: { id: "chatcmpl-screen-2" } }, httpAttempts: 1, transportPolicy: "production", responseShape: null } as never;
    };
    const { out } = await runToEnd(n, { stepMs: 4_000, runScreen, branded });
    const screen = out.delivery.agentVerdict?.review?.screen;
    expect(screen?.ok).toBe(true);
    if (!screen?.ok) return;
    expect(screen.shortlist).toHaveLength(5);
    for (const p of screen.shortlist) expect(p.car).toMatch(/^2020 \w+ [\w\d]+.* \(\$[\d,]+\)$/);
    const step = out.delivery.journal?.steps.find((s) => s.kind === "triage" && s.model === "serv:resale_screen");
    expect(step?.why).not.toMatch(/no car/);
    expect(step?.why).toContain("the 2020 Honda Accord");
    expect(out.delivery.agentVerdict?.review?.reviewedKeys).not.toContain(all[0]!.vin.toUpperCase());
  });

  it("the screening starts only with its full time; otherwise it runs at the start of the next request", async () => {
    let screens = 0;
    const runScreen: ResaleScreenRunner = async (body) => {
      screens += 1;
      const first = (JSON.parse(body.user) as { cars: string }).cars.split("\n").slice(0, 5).map((l) => ({ key: l.split("|")[0]!, reason: "r" }));
      return { ok: true, text: JSON.stringify({ shortlist: first, others: "o" }), model: "test", shadowOutcome: "", rawStatus: 200, proof: {}, httpAttempts: 1, transportPolicy: "production", responseShape: null } as never;
    };
    const { out, requests } = await runToEnd(40, {
      stepMs: 4_000,
      runScreen,
      firstRequestMs: 100_000,
      // Wide ask spread so cheaper cars keep a positive expected profit after the pool's mid is computed.
      askUsd: (i) => (i < 20 ? 5_000 : 30_000),
    });
    expect(screens).toBe(1);
    expect(out.decision.decidedBy).toBe("graph");
    expect(requests).toBeGreaterThan(1);
  });

  it("a failed screening falls back to the graph's own knockout over every eligible car, and the note says why", async () => {
    const runScreen: ResaleScreenRunner = async () =>
      ({ ok: false, error: "timeout", status: 0, proof: {}, fallback: "x", httpAttempts: 1, transportPolicy: "production", responseShape: null, transportErrorClass: "timeout" }) as never;
    const { out, calls } = await runToEnd(12, { stepMs: 4_000, runScreen });
    expect(out.decision.decidedBy).toBe("graph");
    expect(calls).toHaveLength(graphCallsFor(12));
    expect(out.decision.review?.note).toMatch(/^The screening model was given all 12 eligible cars in one call but gave no usable shortlist: the screening call did not answer: it timed out after [\d.]+ s \(limit 90\.0 s\)\. The review graph compared every eligible car instead\. The review graph reviewed 12 of 12 eligible cars/);
  });

  it("a group winner whose seller page shows a branded title is set aside before the next round, never published", async () => {
    // The double picks the cheapest of each group: car 0 wins its first group; its seller page says branded title.
    const first = rows(12)[0]!.vin.toUpperCase();
    const { out } = await runToEnd(12, { stepMs: 40_000, branded: new Set([first]) });
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.pickVin).not.toBe(first);
    expect(out.decision.dropped).toContainEqual({ vin: first, reason: "title_brand" });
    expect(out.decision.review?.note).toMatch(/1 car was set aside between rounds because a fact learned late breaks a hard limit/);
  });

  it("the parked search is stored compressed and comes back the same", () => {
    const all = rows(40);
    const agent = resaleAgentOk(all, []);
    const parked = parkAgentForDecide(agent);
    expect("z" in parked && parked.v === 2).toBe(true);
    const back = restoreAgentForDecide(JSON.parse(JSON.stringify(parked)));
    expect([...back.listingsByVin.keys()]).toEqual([...agent.listingsByVin.keys()]);
    expect(JSON.stringify(parked).length).toBeLessThan(JSON.stringify({ ...agent, listingsByVin: [...agent.listingsByVin], pnlByVin: [...agent.pnlByVin] }).length);
  });

  it("the graph gets the shopper's own requirements to weigh (a compact SUV is not a code rule)", () => {
    const words = shopperWordsForGraph(brief);
    expect(words).toBe("Flip a compact SUV. Must have: vehicle: compact SUV; title: no title problems.");
    const built = buildResaleDecideGraphInput({ rows: rows(3), ctx: resaleEligibilityContext({ brief, searchInput }), shopperWords: words });
    expect(built.input.shopper_requirements).toMatch(/The shopper's own requirements, in their words: Flip a compact SUV\. Must have: vehicle: compact SUV/);
    expect(built.input.shopper_requirements).toMatch(/weigh every other requirement yourself from each car's facts \(for example its size from the VIN decode\)/);
  });
});
