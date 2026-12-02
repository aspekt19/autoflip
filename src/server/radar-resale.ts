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
import { widenLabel, type WidenKey } from "@/domain/resale-comp-ladder";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import { coherentConfidence } from "@/domain/resale-chat-card";
import { criteriaKey, type RadarResaleNumbers, type SavedSearch, type WatchAlert } from "@/domain/radar-watch";
import type { Listing } from "@/domain/types";
import { isPriceDrop } from "@/domain/watch-queries";
import type { Kv } from "@/io/kv";
import { flipVinIdentityResolver, type VinIdentityResolver } from "@/io/vin-identity";
import { createResaleCompsFetcher, RESALE_COMPS_MAX_CALLS } from "@/server/resale-comps";
import {
  decideResaleFromAgentLoop,
  RESALE_GRAPH_DECIDE_PROFILE,
  RESALE_TARGET_MISS_PREFIX,
  type ResaleDecision,
} from "@/server/resale-graph-decide";
import type { runServGraph } from "@/server/serv/graph";
import type { RadarServActivity } from "./radar-serv";
import {
  readPricingAttempts,
  type RadarPricingAttempt,
} from "./radar-store";

/** Default minimum profit for a Resale watch when the shopper set none. */
export const RADAR_RESALE_DEFAULT_TARGET_USD = 1_500;
/** At most this many "candidate" rows per watch per run. */
export const RADAR_RESALE_MAX_CANDIDATES = 3;
/** Comps calls per watch per run (test mode keeps the provider spend small). */
export const RADAR_RESALE_COMPS_CALLS_TEST = 2;
/** A still-unpriced car is retried this many comps lookups, then closed. */
export const RADAR_RESALE_PRICE_ATTEMPTS = 3;
/** A still-unpriced car is also closed this many days after the first lookup. */
export const RADAR_RESALE_PRICE_RETRY_DAYS = 7;
const PRICE_RETRY_MS = RADAR_RESALE_PRICE_RETRY_DAYS * 24 * 60 * 60 * 1000;

export function pricingAttemptsKey(search: Pick<SavedSearch, "id" | "criteria">): string {
  return `${search.id}:${criteriaKey(search.criteria)}`;
}

export type RadarResaleJournalStep = {
  decided: "Resale judgement";
  why: string;
  actor: "code" | "SERV";
  responseId: string | null;
  model: string | null;
  counts: {
    new: number;
    eligible: number;
    priced: number;
    unknown: number;
    meetingTarget: number;
    retrying: number;
    /** Priced cars grouped by what actually widened (resale-comp-ladder.ts). "exact" or "years,trim". */
    matchSteps?: Record<string, number>;
  };
};

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Plain-words Resale judgement for the run journal (counts + why the graph was or was not called). */
export function formatResaleJudgementWhy(input: {
  targetUsd: number;
  newCount: number;
  retryingAtStart: number;
  eligible: number;
  priced: number;
  unknown: number;
  meetingTarget: number;
  retrying: number;
  exhausted: number;
  droppedOut: number;
  compsCalls: number;
  graphWhy: string;
  matchSteps?: Record<string, number>;
}): string {
  const judged = input.newCount + input.retryingAtStart;
  const who =
    input.retryingAtStart > 0 && input.newCount > 0
      ? `${judged} listing${judged === 1 ? "" : "s"} to judge (${input.newCount} new, ${input.retryingAtStart} still unpriced from earlier checks)`
      : input.retryingAtStart > 0
        ? `${input.retryingAtStart} listing${input.retryingAtStart === 1 ? "" : "s"} still unpriced from earlier checks`
        : `${input.newCount} new listing${input.newCount === 1 ? "" : "s"}`;
  const parts = [
    `${who}, ${input.eligible} eligible, ${input.priced} priced, ${input.unknown} with unknown profit, ${input.meetingTarget} meeting the ${usd(input.targetUsd)} target. ${input.graphWhy}`.trim(),
  ];
  const stepText = Object.entries(input.matchSteps ?? {})
    .filter(([, n]) => n > 0)
    .map(([key, n]) => {
      const widened = (key === "exact" ? [] : key.split(",")) as WidenKey[];
      return `${n} ${widenLabel(widened)}`;
    })
    .join("; ");
  if (stepText) parts.push(`Comparison used for priced cars: ${stepText}.`);
  if (input.compsCalls > 0) {
    parts.push(`${input.compsCalls} market-comps lookup${input.compsCalls === 1 ? "" : "s"}.`);
  }
  if (input.retrying > 0) {
    parts.push(
      `${input.retrying} car${input.retrying === 1 ? "" : "s"} remain unpriced and will be tried again (up to ${RADAR_RESALE_PRICE_ATTEMPTS} attempts or ${RADAR_RESALE_PRICE_RETRY_DAYS} days).`,
    );
  }
  if (input.exhausted > 0) {
    parts.push(
      `${input.exhausted} car${input.exhausted === 1 ? "" : "s"} reached the pricing-retry limit and ${input.exhausted === 1 ? "was" : "were"} closed.`,
    );
  }
  if (input.droppedOut > 0) {
    parts.push(
      `${input.droppedOut} previously unpriced car${input.droppedOut === 1 ? "" : "s"} left the listings and ${input.droppedOut === 1 ? "was" : "were"} closed.`,
    );
  }
  return parts.join(" ");
}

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
  journalStep: RadarResaleJournalStep;
  pricingAttempts: RadarPricingAttempt[];
  pricingAttemptsKey: string;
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
  if (decision.decidedBy === "fact") return (decision.why.replace(/\.\s*$/, "") || "no car could be reviewed");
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
  /** Test seam: inject a comps fetcher (production always builds one from autodevKey). */
  fetchComps?: import("@/server/resale-comps").ResaleCompsFetcher;
  /** VIN identity resolver (tests inject one; production builds it from the run's fetch and KV). */
  identity?: VinIdentityResolver;
}): Promise<RadarResaleJudgement> {
  const { search } = input;
  const target = watchTargetUsd(search);
  const notes: string[] = [];
  const iso = input.now.toISOString();
  const attemptsKey = pricingAttemptsKey(search);
  const attempts = await readPricingAttempts(input.kv, attemptsKey);
  const alertedVins = new Set(
    input.alerts
      .filter((a) => a.searchId === search.id && (a.status === "new" || a.status === "opened" || a.status === "skipped"))
      .map((a) => a.vin.toUpperCase()),
  );
  const pool = input.listings.filter((l) => l.vin?.trim());
  const poolVins = new Set(pool.map((l) => l.vin.toUpperCase()));

  // A car that left the page is closed: no more retries, and it is marked seen so it is not
  // reopened if it briefly reappears without a real price drop.
  const droppedOut: string[] = [];
  for (const [vin, row] of [...attempts.entries()]) {
    if (poolVins.has(vin)) continue;
    droppedOut.push(vin);
    attempts.delete(vin);
  }

  const fresh = new Map<string, { listing: Listing; priceDropFrom: number | null; wasRetry: boolean }>();
  for (const l of pool) {
    const vin = l.vin.toUpperCase();
    if (alertedVins.has(vin)) continue;
    const previous = input.book.get(l.vin) ?? input.book.get(vin);
    const seen = input.book.has(l.vin) || input.book.has(vin);
    const retrying = !seen && attempts.has(vin);
    if (seen && !isPriceDrop(previous ?? null, l.priceUsd)) continue;
    if (seen && isPriceDrop(previous ?? null, l.priceUsd)) attempts.delete(vin);
    fresh.set(vin, {
      listing: l,
      priceDropFrom: seen && previous != null ? previous : null,
      wasRetry: retrying,
    });
  }
  const seenOnly = pool.filter((l) => !fresh.has(l.vin.toUpperCase()));
  const markSeen: Array<{ vin: string; priceUsd: number | null }> = [
    ...seenOnly.map((l) => ({ vin: l.vin, priceUsd: l.priceUsd ?? null })),
    ...droppedOut.map((vin) => ({ vin, priceUsd: input.book.get(vin) ?? null })),
  ];
  const snapshotAttempts = () => [...attempts.values()].map((row) => ({ ...row, vin: row.vin.toUpperCase() }));

  const emptyCounts = {
    new: fresh.size,
    eligible: 0,
    priced: 0,
    unknown: 0,
    meetingTarget: 0,
    retrying: 0,
  };
  const journalOf = (why: string, counts: RadarResaleJournalStep["counts"], actor: "code" | "SERV" = "code", responseId: string | null = null, model: string | null = null): RadarResaleJournalStep => ({
    decided: "Resale judgement",
    why,
    actor,
    responseId,
    model,
    counts,
  });

  const base = (extra: Partial<RadarResaleJudgement> = {}): RadarResaleJudgement => ({
    rows: [],
    markSeen,
    activity: null,
    proofRecords: [],
    notes,
    compsCalls: 0,
    graphRan: false,
    fresh: fresh.size,
    decision: null,
    journalStep: journalOf("", emptyCounts),
    pricingAttempts: snapshotAttempts(),
    pricingAttemptsKey: attemptsKey,
    ...extra,
  });

  if (fresh.size === 0) {
    const why = formatResaleJudgementWhy({
      targetUsd: target,
      newCount: 0,
      retryingAtStart: 0,
      eligible: 0,
      priced: 0,
      unknown: 0,
      meetingTarget: 0,
      retrying: 0,
      exhausted: 0,
      droppedOut: droppedOut.length,
      compsCalls: 0,
      graphWhy: `No new listings since the last check (${pool.length} already seen). The review graph was not called.`,
    });
    notes.push(why);
    return base({ journalStep: journalOf(why, emptyCounts) });
  }

  const newCount = [...fresh.values()].filter((f) => !f.wasRetry).length;
  const retryingAtStart = [...fresh.values()].filter((f) => f.wasRetry).length;
  const searchInput = resaleSearchInputForWatch(search);
  // The whole page is pricing data; only new, price-dropped, or still-unpriced cars can be candidates.
  const agent = syntheticAgent(pool, `${fresh.size} listing${fresh.size === 1 ? "" : "s"} on this Radar run.`);
  const identity = input.identity ?? flipVinIdentityResolver({ fetch: input.fetchImpl, kv: input.kv });
  const fetchComps =
    input.fetchComps ??
    (input.autodevKey
      ? createResaleCompsFetcher({
          fetch: input.fetchImpl,
          autodevKey: input.autodevKey,
          zip: searchInput.zip,
          radiusMi: searchInput.distanceMiles,
          kv: input.kv,
          identity,
          maxCalls: input.testMode ? RADAR_RESALE_COMPS_CALLS_TEST : RESALE_COMPS_MAX_CALLS,
          now: () => input.now.getTime(),
        })
      : undefined);
  const attemptsByVin = new Map([...attempts.entries()].map(([vin, row]) => [vin, row.attempts] as const));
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
    identity,
    candidateVins: new Set(fresh.keys()),
    minProfitToDecideUsd: target,
    attemptsByVin,
    scope: `radar:${search.id}`,
  });
  const latencyMs = Date.now() - startedAt;
  const decision = settled.decision;
  const compsCalls = decision.comps?.autodevCalls ?? 0;
  const targetMiss = decision.decidedBy === "fallback" && (decision.fallbackReason ?? "").startsWith(RESALE_TARGET_MISS_PREFIX);
  const graphRan = decision.decidedBy === "graph";
  const graphFailed =
    !graphRan && !targetMiss && Boolean(input.graphId) && input.servAllowed && Boolean(input.servKey) && decision.eligible.length > 0;

  const eligibleByVin = new Map(decision.eligible.map((r) => [r.vin.toUpperCase(), r] as const));
  const meeting = decision.eligible.filter((r) => r.profitMidUsd != null && r.profitMidUsd >= target);
  const pricedCount = decision.eligible.filter((r) => r.profitMidUsd != null).length;
  const unknownEligible = decision.eligible.filter((r) => r.profitMidUsd == null);

  const attempted = new Set((decision.comps?.attemptedVins ?? []).map((vin) => vin.toUpperCase()));
  for (const vin of attempted) {
    const prior = attempts.get(vin);
    attempts.set(vin, {
      vin,
      attempts: (prior?.attempts ?? 0) + 1,
      firstAt: prior?.firstAt ?? iso,
      lastAt: iso,
    });
  }

  const exhausted: string[] = [];
  const retrying: string[] = [];
  const holdForGraph = graphFailed ? new Set(meeting.map((r) => r.vin.toUpperCase())) : new Set<string>();
  const isClosedUnknown = (vin: string) => {
    const rec = attempts.get(vin);
    if (!rec) return false;
    if (rec.attempts >= RADAR_RESALE_PRICE_ATTEMPTS) return true;
    return input.now.getTime() - Date.parse(rec.firstAt) >= PRICE_RETRY_MS;
  };

  for (const [vin, f] of fresh) {
    const row = eligibleByVin.get(vin);
    const priced = row != null && row.profitMidUsd != null;
    if (priced) attempts.delete(vin);
    if (holdForGraph.has(vin)) continue;
    if (priced) {
      markSeen.push({ vin: f.listing.vin, priceUsd: f.listing.priceUsd ?? null });
      continue;
    }
    if (!row) {
      // Failed a hard limit, or never became a P&L row: closed, no comps retry.
      markSeen.push({ vin: f.listing.vin, priceUsd: f.listing.priceUsd ?? null });
      attempts.delete(vin);
      continue;
    }
    if (isClosedUnknown(vin)) {
      markSeen.push({ vin: f.listing.vin, priceUsd: f.listing.priceUsd ?? null });
      attempts.delete(vin);
      exhausted.push(vin);
      continue;
    }
    retrying.push(vin);
  }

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
        `${pickRow.compMatch ? `${pickRow.compMatch.note} ` : ""}Review graph: ${decision.why}`.trim(),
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
        `(resale about ${usd(row.resaleMidUsd ?? 0)} from ${row.compCount} similar listings${row.compMatch && row.compMatch.stepIndex > 0 ? `, widened to ${row.compMatch.label}` : ""}). Not an alert: ${reason}.`,
    });
  }

  const graphWhy = targetMiss
    ? `The review graph was not called because no new car has a calculated profit of at least ${usd(target)}.`
    : graphRan
      ? `The review graph was called and ${decision.pickVin ? `picked the ${pickRow ? carLabel(pickRow) : decision.pickVin} (${decision.action})` : "passed"}.`
      : decision.eligible.length === 0
        ? "The review graph was not called because none of the listings passed the hard limits."
        : `The review graph did not decide (${decision.fallbackReason ?? "no decision"}).` +
          (holdForGraph.size
            ? ` ${holdForGraph.size} target-meeting car${holdForGraph.size === 1 ? "" : "s"} will be judged again next run.`
            : "");

  const matchSteps: Record<string, number> = {};
  for (const row of decision.eligible) {
    if (row.profitMidUsd == null || !row.compMatch) continue;
    const key = row.compMatch.widened.length === 0 ? "exact" : row.compMatch.widened.join(",");
    matchSteps[key] = (matchSteps[key] ?? 0) + 1;
  }
  const counts = {
    new: newCount,
    eligible: decision.eligible.length,
    priced: pricedCount,
    unknown: unknownEligible.length,
    meetingTarget: meeting.length,
    retrying: retrying.length,
    ...(Object.keys(matchSteps).length ? { matchSteps } : {}),
  };
  const why = formatResaleJudgementWhy({
    targetUsd: target,
    newCount,
    retryingAtStart,
    eligible: counts.eligible,
    priced: counts.priced,
    unknown: counts.unknown,
    meetingTarget: counts.meetingTarget,
    retrying: counts.retrying,
    exhausted: exhausted.length,
    droppedOut: droppedOut.length,
    compsCalls,
    graphWhy,
    matchSteps: counts.matchSteps,
  });
  notes.push(why);

  const activity: RadarServActivity | null =
    graphRan || graphFailed
      ? {
          at: iso,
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
          note: why,
          alerted: rows.some((r) => r.kind === "alert"),
        }
      : null;

  return base({
    rows,
    markSeen,
    activity,
    proofRecords: decision.proofRecords.map((p) => ({ ...p, searchId: search.id, ownerId: search.ownerId })),
    compsCalls,
    graphRan,
    decision,
    journalStep: journalOf(why, counts, graphRan ? "SERV" : "code", decision.graphRunId, decision.graphId ? `graph:${decision.graphId}` : null),
    pricingAttempts: snapshotAttempts(),
  });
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

