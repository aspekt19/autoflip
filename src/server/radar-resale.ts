/**
 * Deal Radar for a Resale watch: each run judges new listings through the same chokepoint as
 * Resale chat (hard-eligibility gate → comps top-up → code-computed P&L → plausibility risk →
 * review graph decides → code caps). Code never swaps the car and never invents a profit.
 *
 * Alert rule (the only way a Resale watch sends "target met"):
 *   the review graph decided, it picked a car, the action is not pass, that car's profit is a
 *   computed number at or above the watch target, no price warning, and neither the estimate's
 *   nor the decision's confidence is low.
 * Anything else that still shows a computed profit at or above the target is at most a
 * "candidate" (in-app "check this one", never Telegram, never counted as an alert).
 */
import type { DecisionProofRecord } from "@/domain/decision-proof-record";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import { coherentConfidence } from "@/domain/resale-chat-card";
import type { RadarResaleNumbers, SavedSearch, WatchAlert } from "@/domain/radar-watch";
import type { Listing } from "@/domain/types";
import { isPriceDrop } from "@/domain/watch-queries";
import type { Kv } from "@/io/kv";
import { createResaleCompsFetcher, RESALE_COMPS_MAX_CALLS } from "@/server/resale-comps";
import {
  decideResaleFromAgentLoop,
  RESALE_GRAPH_DECIDE_PROFILE,
  RESALE_TARGET_MISS_PREFIX,
  type ResaleDecision,
} from "@/server/resale-graph-decide";
import type { runServGraph } from "@/server/serv/graph";
import type { RadarServActivity } from "./radar-serv";

/** Default minimum profit for a Resale watch when the shopper set none. */
export const RADAR_RESALE_DEFAULT_TARGET_USD = 1_500;
/** At most this many "candidate" rows per watch per run. */
export const RADAR_RESALE_MAX_CANDIDATES = 3;
/** Comps calls per watch per run (test mode keeps the provider spend small). */
export const RADAR_RESALE_COMPS_CALLS_TEST = 2;

export type RadarResaleRow = {
  kind: "alert" | "candidate";
  listing: Listing;
  pnl: ResaleCandidatePnl;
  why: string;
  resale: RadarResaleNumbers;
  priceDropFrom: number | null;
};

export type RadarResaleJudgement = {
  rows: RadarResaleRow[];
  /** VIN → asking price to store in the seen book after this run. */
  markSeen: Array<{ vin: string; priceUsd: number | null }>;
  activity: RadarServActivity | null;
  proofRecords: DecisionProofRecord[];
  notes: string[];
  compsCalls: number;
  graphRan: boolean;
  fresh: number;
  decision: ResaleDecision | null;
};

export function watchTargetUsd(search: Pick<SavedSearch, "criteria">): number {
  const t = search.criteria.minProfitUsd;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? Math.round(t) : RADAR_RESALE_DEFAULT_TARGET_USD;
}

/** The Resale search input a watch stands for (same fields Resale chat builds from its brief). */
export function resaleSearchInputForWatch(search: Pick<SavedSearch, "criteria">): ResaleSearchInput {
  const c = search.criteria;
  const brief = c.resaleBrief ?? null;
  return {
    budgetUsd: brief?.budget.maxUsd ?? c.priceMax,
    zip: brief?.zip ?? (c.zip || null),
    distanceMiles: brief?.radiusMi ?? (c.radiusMiles > 0 ? c.radiusMiles : null),
    bodyStyle: null,
    preferredMakes: [],
    preferredModels: [],
    yearMin: brief ? null : c.yearMin ?? null,
    yearMax: brief ? null : c.yearMax ?? null,
    milesMax: brief ? null : c.milesMax ?? null,
    repairAbility: c.repairAbility ?? "unknown",
    targetProfitUsd: watchTargetUsd(search),
    asIs: false,
    sellWithinDays: null,
    timeToSell: "any",
    resaleChannel: "private_party",
    freeText: c.freeText ?? null,
  };
}

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function carLabel(row: ResaleCandidatePnl): string {
  const l = row.listing;
  return `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""}`;
}

function resaleNumbers(
  row: ResaleCandidatePnl,
  decision: ResaleDecision,
  target: number,
  isPick: boolean,
  candidateReason: string | null,
): RadarResaleNumbers {
  return {
    targetProfitUsd: target,
    profitLowUsd: row.profitLowUsd,
    profitMidUsd: row.profitMidUsd,
    profitHighUsd: row.profitHighUsd,
    resaleMidUsd: row.resaleMidUsd,
    compCount: row.compCount,
    action: isPick && decision.decidedBy === "graph" ? decision.action : null,
    confidence: coherentConfidence(row.confidence, isPick && decision.decidedBy === "graph" ? decision.confidence : null),
    decidedBy: decision.decidedBy,
    graphRunId: decision.graphRunId,
    candidateReason,
  };
}

/** Why a target-meeting car is not a "target met" alert, or null when it is one. */
export function radarResaleAlertBlock(row: ResaleCandidatePnl, decision: ResaleDecision, target: number): string | null {
  if (row.profitMidUsd == null) return "the profit could not be calculated";
  if (row.profitMidUsd < target) return `the calculated profit is under the ${usd(target)} target`;
  if (decision.decidedBy !== "graph") return `the review graph did not run (${decision.fallbackReason ?? "no decision"})`;
  if (!decision.pickVin || decision.action === "pass") return "the review graph passed on it";
  if (decision.pickVin !== row.vin.toUpperCase()) return "the review graph picked a different car";
  if (decision.priceRisk) return `price warning: ${decision.priceRisk.text}`;
  if (decision.confidence === "low") return "the review's confidence is low";
  if (coherentConfidence(row.confidence, null) === "Low") return "the resale estimate's confidence is low";
  return null;
}

export async function judgeRadarResaleWatch(input: {
  search: SavedSearch;
  listings: Listing[];
  /** Seen book for this watch (VIN → last asking price). */
  book: Map<string, number | null>;
  /** Existing alerts (any status) — a VIN already alerted for this watch is never alerted again. */
  alerts: readonly WatchAlert[];
  kv: Kv;
  now: Date;
  fetchImpl: typeof fetch;
  autodevKey?: string;
  servKey?: string;
  servBaseUrl?: string;
  graphId: string | null;
  /** False when the owner's monthly SERV allowance is used up: decide without the graph. */
  servAllowed: boolean;
  remainingMs: number;
  testMode: boolean;
  runGraph?: typeof runServGraph;
}): Promise<RadarResaleJudgement> {
  const { search } = input;
  const target = watchTargetUsd(search);
  const notes: string[] = [];
  const alertedVins = new Set(
    input.alerts
      .filter((a) => a.searchId === search.id && (a.status === "new" || a.status === "opened" || a.status === "skipped"))
      .map((a) => a.vin.toUpperCase()),
  );
  const pool = input.listings.filter((l) => l.vin?.trim());
  const fresh = new Map<string, { listing: Listing; priceDropFrom: number | null }>();
  for (const l of pool) {
    const vin = l.vin.toUpperCase();
    if (alertedVins.has(vin)) continue;
    const previous = input.book.get(l.vin) ?? input.book.get(vin);
    const seen = input.book.has(l.vin) || input.book.has(vin);
    if (seen && !isPriceDrop(previous ?? null, l.priceUsd)) continue;
    fresh.set(vin, { listing: l, priceDropFrom: seen && previous != null ? previous : null });
  }
  const seenOnly = pool.filter((l) => !fresh.has(l.vin.toUpperCase()));
  const base: RadarResaleJudgement = {
    rows: [],
    markSeen: seenOnly.map((l) => ({ vin: l.vin, priceUsd: l.priceUsd ?? null })),
    activity: null,
    proofRecords: [],
    notes,
    compsCalls: 0,
    graphRan: false,
    fresh: fresh.size,
    decision: null,
  };
  if (fresh.size === 0) {
    notes.push(`${search.name}: no new listings since the last check (${pool.length} already seen).`);
    return base;
  }

  const searchInput = resaleSearchInputForWatch(search);
  // The whole page is pricing data; only new (or price-dropped) cars can be candidates.
  const agent = syntheticAgent(pool, `${fresh.size} new listing${fresh.size === 1 ? "" : "s"} on this Radar run.`);
  const fetchComps = input.autodevKey
    ? createResaleCompsFetcher({
        fetch: input.fetchImpl,
        autodevKey: input.autodevKey,
        zip: searchInput.zip,
        radiusMi: searchInput.distanceMiles,
        kv: input.kv,
        maxCalls: input.testMode ? RADAR_RESALE_COMPS_CALLS_TEST : RESALE_COMPS_MAX_CALLS,
        now: () => input.now.getTime(),
      })
    : undefined;
  const startedAt = Date.now();
  const settled = await decideResaleFromAgentLoop({
    agent,
    searchInput,
    brief: search.criteria.resaleBrief ?? null,
    graphId: input.servAllowed ? input.graphId : null,
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl: input.fetchImpl,
    remainingMs: input.remainingMs,
    now: input.now,
    nowYear: input.now.getFullYear(),
    runGraph: input.runGraph,
    fetchComps,
    candidateVins: new Set(fresh.keys()),
    minProfitToDecideUsd: target,
    scope: `radar:${search.id}`,
  });
  const latencyMs = Date.now() - startedAt;
  const decision = settled.decision;
  const compsCalls = decision.comps?.autodevCalls ?? 0;
  const targetMiss = decision.decidedBy === "fallback" && (decision.fallbackReason ?? "").startsWith(RESALE_TARGET_MISS_PREFIX);
  const graphRan = decision.decidedBy === "graph";
  const graphFailed =
    !graphRan && !targetMiss && Boolean(input.graphId) && input.servAllowed && Boolean(input.servKey) && decision.eligible.length > 0;

  const meeting = decision.eligible.filter((r) => r.profitMidUsd != null && r.profitMidUsd >= target);
  const rows: RadarResaleRow[] = [];
  const pickRow = decision.pickVin ? decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin) ?? null : null;
  if (pickRow && radarResaleAlertBlock(pickRow, decision, target) == null) {
    const f = fresh.get(pickRow.vin.toUpperCase())!;
    rows.push({
      kind: "alert",
      listing: f.listing,
      pnl: pickRow,
      priceDropFrom: f.priceDropFrom,
      resale: resaleNumbers(pickRow, decision, target, true, null),
      why:
        `Profit target met: about ${usd(pickRow.profitMidUsd!)} calculated profit ` +
        `(range ${usd(pickRow.profitLowUsd ?? pickRow.profitMidUsd!)}–${usd(pickRow.profitHighUsd ?? pickRow.profitMidUsd!)}) ` +
        `against your ${usd(target)} target, resale about ${usd(pickRow.resaleMidUsd ?? 0)} from ${pickRow.compCount} similar listings. ` +
        `Review graph: ${decision.why}`.trim(),
    });
  }
  for (const row of meeting) {
    if (rows.length >= RADAR_RESALE_MAX_CANDIDATES + 1) break;
    if (rows.some((r) => r.pnl.vin === row.vin)) continue;
    const reason = radarResaleAlertBlock(row, decision, target) ?? "not confirmed by the review graph";
    const f = fresh.get(row.vin.toUpperCase());
    if (!f) continue;
    rows.push({
      kind: "candidate",
      listing: f.listing,
      pnl: row,
      priceDropFrom: f.priceDropFrom,
      resale: resaleNumbers(row, decision, target, row.vin.toUpperCase() === decision.pickVin, reason),
      why:
        `Candidate to check: calculated profit about ${usd(row.profitMidUsd!)} against your ${usd(target)} target ` +
        `(resale about ${usd(row.resaleMidUsd ?? 0)} from ${row.compCount} similar listings). Not an alert: ${reason}.`,
    });
  }

  // Seen book: every new car was judged once. When the graph should have run but did not, cars
  // that meet the target stay unseen so the next run judges them again.
  const retry = graphFailed ? new Set(meeting.map((r) => r.vin.toUpperCase())) : new Set<string>();
  for (const [vin, f] of fresh) {
    if (retry.has(vin)) continue;
    base.markSeen.push({ vin: f.listing.vin, priceUsd: f.listing.priceUsd ?? null });
  }

  const best = [...decision.eligible].filter((r) => r.profitMidUsd != null).sort((a, b) => b.profitMidUsd! - a.profitMidUsd!)[0] ?? null;
  const unknownProfit = decision.eligible.filter((r) => r.profitMidUsd == null).length;
  const summary = targetMiss
    ? `${search.name}: no new car reaches the ${usd(target)} profit target. ${fresh.size} new listing${fresh.size === 1 ? "" : "s"}, ` +
      `${decision.eligible.length} passed the hard limits${best ? `; best calculated profit ${usd(best.profitMidUsd!)} (${carLabel(best)})` : ""}` +
      `${unknownProfit ? `; ${unknownProfit} with unknown profit (too few similar listings)` : ""}. The review graph was not called.`
    : graphRan
      ? `${search.name}: review graph ${decision.pickVin ? `picked ${pickRow ? carLabel(pickRow) : decision.pickVin} (${decision.action})` : "passed"}` +
        `${rows.some((r) => r.kind === "alert") ? " — profit target met, alert created." : rows.length ? " — no alert; target-meeting cars listed as candidates." : " — no alert."}`
      : decision.eligible.length === 0
        ? `${search.name}: none of the ${fresh.size} new listing${fresh.size === 1 ? "" : "s"} passed the hard limits.`
        : `${search.name}: the review graph did not decide (${decision.fallbackReason ?? "no decision"}); no alert.` +
          `${retry.size ? ` ${retry.size} target-meeting car${retry.size === 1 ? "" : "s"} will be judged again next run.` : ""}`;
  notes.push(summary);
  if (decision.comps && compsCalls > 0) notes.push(`${search.name}: ${compsCalls} market-comps lookup${compsCalls === 1 ? "" : "s"} for thin or unpriced cars.`);

  const activity: RadarServActivity | null =
    graphRan || graphFailed
      ? {
          at: input.now.toISOString(),
          searchId: search.id,
          vin: decision.pickVin ?? "",
          profile: RESALE_GRAPH_DECIDE_PROFILE,
          modelRequested: decision.graphId ? `graph:${decision.graphId}` : "graph",
          modelReported: decision.graphId ? `graph:${decision.graphId}` : "graph",
          callId: decision.graphRunId ?? `radar-resale:${search.id}:${input.now.getTime()}`,
          responseId: decision.graphRunId,
          latencyMs,
          ok: graphRan,
          decision: graphRan ? (rows.some((r) => r.kind === "alert") ? "alert" : decision.pickVin ? decision.action : "pass") : "error",
          note: summary.replace(`${search.name}: `, ""),
          alerted: rows.some((r) => r.kind === "alert"),
        }
      : null;

  return {
    ...base,
    rows,
    activity,
    proofRecords: decision.proofRecords.map((p) => ({ ...p, searchId: search.id, ownerId: search.ownerId })),
    compsCalls,
    graphRan,
    decision,
  };
}

function syntheticAgent(pool: Listing[], summary: string): Parameters<typeof decideResaleFromAgentLoop>[0]["agent"] {
  return {
    ok: true,
    agentMode: "tools",
    requestedMode: "auto",
    toolRounds: 0,
    verdictReached: true,
    verdict: { summary, confidence: "medium", picks: [], relaxedConditions: [] },
    relaxedConditions: [],
    journal: [],
    knownVins: pool.map((l) => l.vin.toUpperCase()),
    listingsByVin: new Map(pool.map((l) => [l.vin.toUpperCase(), l] as const)),
    pnlByVin: new Map(),
    droppedPicks: [],
    featureRejections: [],
    featureFlags: [],
    servFeatures: null as never,
  } as Parameters<typeof decideResaleFromAgentLoop>[0]["agent"];
}

/** Telegram / in-app line for a Resale alert. */
export function radarResaleProfitLine(resale: RadarResaleNumbers | null | undefined): string | null {
  if (!resale || resale.profitMidUsd == null) return null;
  return `Profit about ${usd(resale.profitMidUsd)} (target ${usd(resale.targetProfitUsd)}) · resale about ${usd(resale.resaleMidUsd ?? 0)} from ${resale.compCount} similar listings`;
}

