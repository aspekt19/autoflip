import { describe, expect, it } from "vitest";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import { decoderDouble } from "@/io/vin-identity.test-support";
import { resaleAgentOk, resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import {
  decideResaleFromAgentLoop,
  shouldDeferResaleGraph,
} from "@/server/resale-graph-decide";
import { graphCallsFor, graphReviewNote, planGraphReview, roundsFor } from "@/domain/graph-review-plan";
import { proofsFromServSteps } from "@/server/run-sync";
import { resaleCarReviewNote } from "@/domain/resale-review-view";
import { applyObservation, createRun } from "@/domain/run";
import type { GraphRunResult } from "@/server/serv/graph";

const GRAPH = "gr_28beee6b8bffe5a9";
const brief = { goal: "flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 30_000 }, hardConstraints: [] } as unknown as ShopperBrief;
const searchInput: ResaleSearchInput = {
  budgetUsd: 30_000,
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

const MODELS = [
  ["Honda", "Accord", "1HGCV1F3"],
  ["Toyota", "Camry", "4T1B11HK"],
  ["Nissan", "Altima", "1N4BL4BV"],
  ["Hyundai", "Sonata", "5NPEH4J2"],
  ["Kia", "K5", "5XXG14J2"],
  ["Mazda", "Mazda6", "JM1GL1VM"],
] as const;

/** `n` eligible sedans; car i asks 12,000 + 300·i and its profit falls with i (all clear the target). */
function rows(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const [make, model, wmi] = MODELS[i % MODELS.length]!;
    const vin = `${wmi}0LA${String(100_000 + i).padStart(6, "0")}`;
    return resaleRow({
      listing: resaleListing({ vin, year: 2020, make, model, miles: 50_000 + i * 1_000, priceUsd: 12_000 + 300 * i }),
      resaleMidUsd: 17_000,
      profitMidUsd: 3_000 - 50 * i,
      targetProfitUsd: 1_000,
      distanceMiles: 10,
    });
  });
}

type Call = { keys: string[]; timeoutMs: number };

/** A graph double: picks the cheapest ask among its slots; `failWhen` makes a round time out. */
function cheapestGraph(calls: Call[], failWhen?: (keys: string[]) => boolean) {
  let n = 0;
  return async (args: { instructions: string; deps: { timeoutMs: number } }): Promise<GraphRunResult> => {
    const input = JSON.parse(args.instructions) as { cars: Array<{ slot: string; key: string; asking_price: number }> };
    const keys = input.cars.map((c) => c.key);
    calls.push({ keys, timeoutMs: args.deps.timeoutMs });
    n += 1;
    const runId = `graph-run-${n}`;
    if (failWhen?.(keys)) {
      return { ok: false, error: "timeout", transportErrorClass: "timeout", payload: null, meta: { graphId: GRAPH, runId, responseId: null, steps: null } as GraphRunResult["meta"] } as GraphRunResult;
    }
    const sorted = [...input.cars].sort((a, b) => a.asking_price - b.asking_price);
    const text = [
      `Pick: ${sorted[0]!.slot}`,
      "Action: buy",
      "Confidence: medium",
      "Review: kept",
      `Second: ${sorted[1]?.slot ?? "none"} — higher ask`,
      `Third: ${sorted[2]?.slot ?? "none"} — higher ask`,
      "Offer: 5% under — room under the ask",
      `${sorted[0]!.slot} has the lowest ask and clears the target.`,
      `Evidence: car:${sorted[0]!.key}`,
    ].join("\n");
    return { ok: true, text, payload: {}, meta: { graphId: GRAPH, runId, responseId: null, steps: null } as GraphRunResult["meta"] };
  };
}

async function decide(n: number, opts: { calls: Call[]; reviewAll?: boolean; remainingMs?: number; failWhen?: (keys: string[]) => boolean; order?: "reverse" }) {
  const all = rows(n);
  // The search agent's order: by default the most expensive car first, so the graph's pick is not the agent's first car.
  const agentOrder = [...all].reverse();
  const agent = resaleAgentOk(all, agentOrder.slice(0, 3).map((r) => ({ vin: r.vin, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null })));
  return decideResaleFromAgentLoop({
    agent,
    identity: decoderDouble(agent.listingsByVin.values()),
    searchInput,
    brief,
    graphId: GRAPH,
    servKey: "test-key",
    remainingMs: opts.remainingMs ?? 280_000,
    nowYear: 2026,
    sellerText: null,
    reviewAll: opts.reviewAll ?? true,
    // The graph's own knockout over every car (the path a failed screening falls back to).
    runScreen: null,
    runGraph: cheapestGraph(opts.calls, opts.failWhen) as never,
  });
}

describe("planGraphReview", () => {
  it("one group up to five cars; otherwise round-robin groups of at most five; rounds needed grow by fives", () => {
    expect(planGraphReview([1, 2, 3]).groups).toEqual([[1, 2, 3]]);
    expect(planGraphReview([1, 2, 3, 4, 5, 6, 7]).groups).toEqual([[1, 3, 5, 7], [2, 4, 6]]);
    expect(planGraphReview(Array.from({ length: 32 }, (_, i) => i)).groups).toHaveLength(7);
    expect([5, 6, 25, 26, 125, 126].map(roundsFor)).toEqual([1, 2, 2, 3, 3, 4]);
  });
});

describe("Flip: the review graph reviews every eligible car", () => {
  it("12 eligible cars: three parallel group rounds, then a final between the three winners decides", async () => {
    const calls: Call[] = [];
    const out = await decide(12, { calls });
    expect(calls).toHaveLength(4);
    const groupKeys = calls.slice(0, 3).flatMap((c) => c.keys);
    expect(new Set(groupKeys).size).toBe(12);
    expect(calls[3]!.keys).toHaveLength(3);
    // The cheapest car overall is the final's pick: chosen by the graph, not by code.
    const cheapest = rows(12)[0]!.vin.toUpperCase();
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.pickVin).toBe(cheapest);
    expect(out.decision.graphRunId).toBe("graph-run-4");
    expect(out.decision.review?.reviewed).toBe(12);
    expect(out.decision.review?.eligible).toBe(12);
    expect(out.decision.review?.note).toMatch(/^The review graph reviewed 12 of 12 eligible cars: 3 group rounds of up to 5 cars, then a final round between the 3 group winners\./);
    // Every round has its own SERV step and response id; the run record keeps them all.
    const steps = out.delivery.agentVerdict!.serv_steps;
    expect(steps.filter((s) => /^Review graph group/.test(s.decided ?? "")).map((s) => s.responseId)).toEqual(["graph-run-1", "graph-run-2", "graph-run-3"]);
    const run = applyObservation(
      createRun({ ownerId: "u", kind: "resale", inputs: { note: "n", clarifications: [], mode: "flip", vin: null, formEdits: null } }),
      { proofs: proofsFromServSteps(steps), terminal: true },
    );
    expect(run.steps.find((s) => s.step === "choose_car")?.responseIds).toEqual(["graph-run-1", "graph-run-2", "graph-run-3", "graph-run-4"]);
    expect(out.delivery.agentVerdict!.review?.reviewedKeys).toHaveLength(12);
    expect(out.delivery.agentVerdict!.review?.finalistKeys).toHaveLength(3);
    const notes = (steps.at(-1) as { notes?: Array<{ label: string; text: string }> }).notes ?? [];
    expect(notes.find((n) => n.label === "Graph review")?.text).toMatch(/reviewed 12 of 12/);
  });

  it("each group round keeps what the graph wrote, and a car that lost its group shows the graph's own line", async () => {
    const calls: Call[] = [];
    const out = await decide(12, { calls });
    const groups = out.decision.review!.rounds.filter((r) => r.kind === "group");
    expect(groups).toHaveLength(3);
    for (const g of groups) {
      expect(g.written?.why).toMatch(/has the lowest ask and clears the target/);
      expect(g.written?.ranking?.length).toBeGreaterThan(1);
    }
    // The same text is on the delivered verdict, which the run page reads.
    const stored = out.delivery.agentVerdict!.review!.rounds!.filter((r) => r.kind === "group");
    expect(stored.map((r) => r.written)).toEqual(groups.map((r) => r.written));
    const finalists = new Set(out.delivery.agentVerdict!.review!.finalistKeys);
    const loser = groups.flatMap((g) => g.keys).find((k) => !finalists.has(k) && groups.some((g) => g.written?.ranking?.some((e) => e.key === k && e.reason)))!;
    const line = resaleCarReviewNote({ vin: loser, isPick: false, review: out.delivery.agentVerdict!.review, ranking: out.delivery.agentVerdict!.ranking ?? null });
    expect(line).toMatch(/did not reach the final\. The graph's own line for it in that round, ranked #\d+: .*[Hh]igher ask\./);
  });

  it("five or fewer cars: one round, as before", async () => {
    const calls: Call[] = [];
    const out = await decide(4, { calls });
    expect(calls).toHaveLength(1);
    expect(out.decision.review?.note).toBe("The review graph reviewed 4 of 4 eligible cars in one round.");
  });

  it("a failed group is named, its cars are not counted as reviewed, and the final still runs", async () => {
    const calls: Call[] = [];
    const lost = rows(12)[1]!.vin.toUpperCase();
    const out = await decide(12, { calls, failWhen: (keys) => keys.length > 3 && keys.includes(lost) });
    expect(out.decision.decidedBy).toBe("graph");
    const failed = out.decision.review!.rounds.find((r) => r.status === "failed")!;
    expect(failed.kind).toBe("group");
    expect(out.decision.review!.reviewed).toBe(12 - failed.keys.length);
    expect(out.decision.review!.note).toMatch(new RegExp(`Group ${failed.index} \\(${failed.keys.length} cars\\) was not reviewed: the graph timed out \\(limit [0-9.]+ s\\) \\(also on the retry\\)\\.`));
    expect(failed.attempts).toBe(2);
    expect(out.decision.pickVin).not.toBe(lost);
  });

  it("every group failing is an explicit fallback, never a silent pick", async () => {
    const calls: Call[] = [];
    const out = await decide(8, { calls, failWhen: () => true });
    expect(out.decision.decidedBy).toBe("fallback");
    expect(out.decision.fallbackReason).toBe("no group round of the review graph returned a usable answer");
  });

  it("32 cars (round 8): three rounds review all of them when the time covers three rounds", async () => {
    const calls: Call[] = [];
    const out = await decide(32, { calls });
    // Known expected losses are not review opportunities; the graph reviews every remaining car.
    const nReview = out.decision.review!.eligible;
    expect(nReview).toBeGreaterThan(0);
    expect(nReview).toBeLessThanOrEqual(32);
    expect(calls).toHaveLength(graphCallsFor(nReview));
    expect(out.decision.review?.reviewed).toBe(nReview);
    expect(out.decision.review?.note).toMatch(
      new RegExp(`^The review graph reviewed ${nReview} of ${nReview} eligible cars:`),
    );
    expect(out.decision.pickVin).toBe(rows(32)[0]!.vin.toUpperCase());
    // Each round gets an equal share of the time left, at most 90 s.
    expect(calls.every((c) => c.timeoutMs <= 90_000 && c.timeoutMs >= 45_000)).toBe(true);
  });

  it("32 cars without time for three rounds: the 25 that fit in two rounds, and the note says why", async () => {
    const calls: Call[] = [];
    const out = await decide(32, { calls, remainingMs: 150_000 });
    expect(calls).toHaveLength(6);
    expect(out.decision.review?.reviewed).toBe(25);
    expect(out.decision.review?.timeLimited).toBe(true);
    expect(out.decision.review?.note).toMatch(/\d+ cars were past the 25 cars this request had time to review in 2 rounds and are not reviewed/);
  });

  it("a group that fails fast is retried once and its answer counts (the trail keeps both response ids)", async () => {
    const calls: Call[] = [];
    let failedOnce = false;
    const target = rows(12)[2]!.vin.toUpperCase();
    const out = await decide(12, {
      calls,
      failWhen: (keys) => {
        if (failedOnce || keys.length < 4 || !keys.includes(target)) return false;
        failedOnce = true;
        return true;
      },
    });
    const round = out.decision.review!.rounds.find((r) => r.keys.includes(target) && r.level === 1)!;
    expect(round.status).toBe("ok");
    expect(round.attempts).toBe(2);
    expect(round.responseIds).toHaveLength(2);
    expect(out.decision.review!.reviewed).toBe(12);
    expect(out.decision.review!.note).toMatch(/Group \d failed at first \(the graph timed out .*\) and answered on the retry\./);
    const steps = out.delivery.agentVerdict!.serv_steps.map((s) => s.decided);
    expect(steps.some((d) => /\(first attempt\)$/.test(d ?? ""))).toBe(true);
  });

  it("without time for two rounds: one round on the first five, and the note says why", async () => {
    const calls: Call[] = [];
    const out = await decide(12, { calls, remainingMs: 100_000 });
    expect(calls).toHaveLength(1);
    expect(out.decision.review?.timeLimited).toBe(true);
    expect(out.decision.review?.note).toMatch(/reviewed 5 of 12 eligible cars: not enough time was left in this request for group rounds/);
  });

  it("not asked for the full review (Deal Radar): one round on five, and the note says the graph compares five per round", async () => {
    const calls: Call[] = [];
    const out = await decide(12, { calls, reviewAll: false });
    expect(calls).toHaveLength(1);
    expect(out.decision.review?.note).toMatch(/reviewed 5 of 12 eligible cars in one round; the graph compares at most 5 cars per round/);
  });

  it("an unknown pick in a group is rejected like any v4 answer", async () => {
    const calls: Call[] = [];
    const good = cheapestGraph(calls);
    let n = 0;
    const all = rows(8);
    const agent = resaleAgentOk(all, []);
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 280_000,
      nowYear: 2026,
      sellerText: null,
      reviewAll: true,
      runScreen: null,
      runGraph: (async (args: { instructions: string; deps: { timeoutMs: number } }) => {
        n += 1;
        if (n === 1) return { ok: true, text: "Pick: car_9\nAction: buy\nConfidence: high\nReview: kept\nx", payload: {}, meta: { graphId: GRAPH, runId: "bad", responseId: null, steps: null } };
        return good(args);
      }) as never,
    });
    // Rejected (never replaced), then retried once: the retry's answer counts and the first failure is named.
    const bad = out.decision.review!.rounds.find((r) => r.responseIds.includes("bad"))!;
    expect(bad.attempts).toBe(2);
    expect(bad.firstFailure).toMatch(/not one of the permitted cars|could not be read/);
    expect(bad.pickKey).not.toBeNull();
  });
});

describe("timing", () => {
  it("the full review never runs on what the search left: it is always parked for its own requests", () => {
    // Live Flip 10: the search, seller pages and comps used 202 s of the request; the final got 68 s and timed out.
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 285_000, reviewAll: true })).toBe(true);
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 100_000, reviewAll: true })).toBe(true);
    expect(shouldDeferResaleGraph({ graphId: null, servKey: "k", remainingMs: 1_000, reviewAll: true })).toBe(false);
  });

  it("note wording", () => {
    expect(
      graphReviewNote({
        eligible: 7,
        reviewed: 7,
        groups: 2,
        levels: 2,
        finalists: 2,
        beyondCap: 0,
        timeLimited: false,
        rounds: [1, 2].map((index) => ({ kind: "group" as const, level: 1, index, keys: [], status: "ok" as const, responseId: null, responseIds: [], attempts: 1, pickKey: "x", reason: null, firstFailure: null, durationMs: null, attemptTimes: [] })),
      }),
    ).toBe("The review graph reviewed 7 of 7 eligible cars: 2 group rounds of up to 5 cars, then a final round between the 2 group winners.");
  });

  it("a SERV rejection is named with its HTTP status, time and SERV's own text", async () => {
    const { graphFailureReason } = await import("@/server/resale-graph-decide");
    expect(
      graphFailureReason(
        { ok: false, error: "Too many concurrent runs", transportErrorClass: "http_4xx", payload: null, meta: { graphId: GRAPH, runId: "r", responseId: null, steps: null, durationMs: 1234, httpStatus: 429, usage: null } } as never,
        90_000,
      ),
    ).toBe("SERV rejected the call (HTTP 429, after 1.2 s: Too many concurrent runs)");
  });
});

describe("runServGraph", () => {
  it("a timeout while the answer body is still arriving is reported as a timeout, not as an empty answer", async () => {
    const { runServGraph } = await import("@/server/serv/graph");
    const fetchImpl = (async (_url: string, init: { signal: AbortSignal }) => ({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === "x-openserv-request-id" ? "run-slow" : null) },
      json: () =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    })) as unknown as typeof fetch;
    const out = await runServGraph({ graphId: GRAPH, instructions: "{}", deps: { fetch: fetchImpl, apiKey: "k", timeoutMs: 20 } });
    expect(out.ok).toBe(false);
    expect(out.ok ? null : out.transportErrorClass).toBe("timeout");
    expect(out.meta.runId).toBe("run-slow");
  });
});

describe("Flip: every review round is in the saved decision (round 9 sealed only the final)", () => {
  it("journals and seals one step per group round with ids, attempts and times, and saves the per-round fields", async () => {
    const { stepsForReportSeal } = await import("@/server/seal-decision-audit");
    const calls: Call[] = [];
    let failedOnce = false;
    // Group 1's first attempt times out; its retry answers.
    const out = await decide(8, {
      calls,
      failWhen: (keys) => {
        if (failedOnce || keys.length !== 4 || !keys.includes(rows(8)[0]!.vin.toUpperCase())) return false;
        failedOnce = true;
        return true;
      },
    });
    expect(out.decision.decidedBy).toBe("graph");
    const journal = out.delivery.journal!;
    const roundSteps = journal.steps.filter((s) => s.kind === "review_round");
    expect(roundSteps.map((s) => s.decided)).toEqual(["Review graph group 1 of 2", "Review graph group 2 of 2"]);
    for (const s of roundSteps) {
      expect(s.responseId).toMatch(/^graph-run-/);
      expect(typeof s.latencyMs).toBe("number");
      expect(s.why).toMatch(/limit \d+\.\d s/);
      expect(s.inputsUsed).toHaveLength(4);
    }
    const retried = roundSteps.find((s) => /2 attempts/.test(s.why))!;
    expect(retried.why).toMatch(/First attempt failed: the graph timed out/);
    expect(retried.why).toMatch(/Response ids: graph-run-\d+, graph-run-\d+\./);
    // Four graph calls: two groups, one retry, the final.
    expect(calls).toHaveLength(4);
    const finalStep = journal.steps.at(-1)!;
    expect(finalStep.kind).toBe("pick");
    expect(finalStep.responseId).toBe(out.decision.graphRunId);
    // The sealed audit has the same per-round steps.
    const sealed = stepsForReportSeal({ agentVerdict: out.delivery.agentVerdict, resaleJournal: journal });
    const sealedIds = sealed.filter((s) => s.modelId?.startsWith("graph:")).map((s) => s.runId);
    expect(sealedIds).toEqual([...roundSteps.map((s) => s.responseId), out.decision.graphRunId]);
    expect(sealed.filter((s) => s.step === "review_round").every((s) => typeof s.latencyMs === "number")).toBe(true);
    // The saved review keeps every #271 field per round.
    const saved = out.delivery.agentVerdict!.review!.rounds!;
    expect(saved).toHaveLength(3);
    const g = saved.find((r) => r.attempts === 2)!;
    expect(g.firstFailure).toMatch(/timed out/);
    expect(g.responseIds).toHaveLength(2);
    expect(g.attemptTimes).toHaveLength(2);
    expect(saved.every((r) => typeof r.durationMs === "number")).toBe(true);
  });
});
