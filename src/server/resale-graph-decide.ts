/**
 * Resale (flip) final decision — same architecture as Find.
 *
 * The agentic Resale loop gathers listings, code-computed P&L and a tentative pick. Then:
 *   1. Graph input gate: every car must pass the shared hard-eligibility check
 *      (`findHardConstraintRejection`, the same function Find uses) before it is sent.
 *   2. A SERV graph (`SERV_GRAPH_RESALE_DECIDE_ID`) chooses the car and the action from
 *      code-computed numbers. Code never asks it to calculate.
 *   3. Graph output gate: an ineligible or unknown pick is rejected, never swapped.
 *   4. Code caps the action (no positive profit → pass; too-good-to-be-true price or a
 *      stop-level recall → needs_inspection) and runs the publish gate again.
 * When the graph is off or fails, the loop's own eligible pick is published and the
 * trail says "Decided by fallback:" with the reason. A rejected pick is never replaced
 * by a different car.
 */
import { configuredGraphId } from "@/server/serv/graph-registry";
import { judgedLimitLines } from "@/domain/brief-limits";
import { HARD_LIMIT_PHRASE, searchCountsFrom, searchCountsLine, type SearchCounts } from "@/domain/search-outcome";
import { searchCountsFromHardLimits } from "@/server/serv/mode-graph-chain";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AgentSecondPassResult, AgentTrailStep, AgentVerdict } from "@/domain/agent-verdict-schema";
import { RESALE_JUDGE_RUBRIC_ID, buildDecisionProofRecord } from "@/domain/decision-proof-record";
import type { DecisionProofRecord } from "@/domain/decision-proof-view";
import { parseFindDecideGraphOutput } from "@/domain/find-decide-graph-output";
import {
  findEligibilityContextFrom,
  findHardConstraintRejection,
  screenHardLimits,
  type FindEligibilityContext,
} from "@/domain/find-hard-eligibility";
import { hardLimitLabel } from "@/domain/find-publish-eligibility";
import { loopRecallFacts, withLoopRecalls } from "@/domain/loop-recalls";
import { estimateWithLadder, LADDER_MIN_COMPS } from "@/domain/resale-comp-ladder";
import { comparablesIndex } from "@/domain/vehicle-identity";
import type { VinIdentityResolver, VinIdentityStats } from "@/io/vin-identity";
import { buildSameModelCompsGroups, decodeScanIdentity } from "@/server/scan-evidence";
import { rankFlipCandidates } from "@/domain/flip-rank";
import { comparisonSentenceWithLookup, profitAtOffer, resaleCarOutcome, resaleMaxAskUsd, resaleProfitBasis } from "@/domain/resale-chat-card";
import { comparisonSummary } from "@/domain/comparison-outcome";
import { carSourceRows, RESALE_EVIDENCE_SOURCES } from "@/domain/car-sources";
import { formatSourcesCheckedLine, type EvidenceSourceRow } from "@/domain/serv-evidence-gate";
import { THIN_COMPARISON_BELOW, priceRiskFor, resaleGapRisk, type PriceRisk } from "@/domain/price-risk";
import { buildResaleCandidatePnl } from "@/domain/resale-pnl";
import { stateFromZip } from "@/domain/zip-to-state";
import type { Listing } from "@/domain/types";
import type { ResaleAgentPick } from "@/domain/resale-agent";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";
import { appendJournalStep } from "@/domain/resale-decision-journal";
import type { CompsLookup, ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { ResaleAgentLoopResult } from "@/server/resale-agent/loop";
import { mapResaleAgentLoopToSettle } from "@/server/resale-agent/map-to-settle";
import {
  graphCarLabel,
  resolveFindDecideGraphSlots,
  SLOT_LINE,
  validateFindDecideGraphInputFor,
  type FindDecideGraphInputV3,
} from "@/server/find-decide-graph-input";
import {
  deserializeListingsByVin,
  deserializePnlByVin,
  serializeListingsByVin,
  serializePnlByVin,
} from "@/server/serv/agent-loop-checkpoint";
import { isDecideGraphV4, isGraphId, runServGraph, type GraphRunResult } from "@/server/serv/graph";
import { resaleDecideInstructionsPayload } from "@/server/serv/graph-resale-decide-input";
import { GRAPH_OFFER_OPTION_IDS, rankingNoteFor, readGraphOffer, readGraphRanking, validateGraphOffer, type GraphRankEntry } from "@/domain/decide-graph-v4";
import { carMentions, nameGraphSlots } from "@/domain/graph-slot-names";
import { checkProseMoney, moneyMismatchLine, type MoneyFacts, type MoneyMismatch } from "@/domain/prose-money-check";
import { resaleMoneyFacts } from "@/domain/resale-money-facts";
import { alternativesToShow } from "@/domain/resale-review-view";
import { graphReviewNote, graphReviewProgressNote, runGraphKnockout, setAsideWhen, type SetAsideStage, type GraphReviewCoverage, type GraphReviewRound, type GraphRoundWritten, type KnockoutProgress } from "@/domain/graph-review-plan";
import { buildCarDossier, dossierCardView, dossierEvidenceRecords, dossierPromptText, type CarDossier } from "@/domain/car-dossier";
import { listingFactsFromListing, sellerClaimContext } from "@/domain/car-dossier-inputs";
import type { SellerTextResult } from "@/domain/seller-claims";
import { resaleScreenNote, resaleScreenTargetMiss, runResaleScreen, type ResaleScreenOutcome, type ResaleScreenRunner } from "@/server/resale-screen";
import type { FindAgentToolDeps } from "@/server/find-agent/tools";
import { runRequestedChecks } from "@/server/serv/triage-checks";
import { formatUsd } from "@/domain/format";
import {
  brandedTitleFromClaims,
  mergeSellerTextStats,
  SELLER_TEXT_MAX_CARS,
  SELLER_TEXT_MAX_ROUNDS,
  productionSellerTextEnricher,
  sellerPagesNote,
  type SellerTextEnricher,
  type SellerTextStats,
} from "@/server/car-dossier-enrich";
import {
  RESALE_COMPS_MAX_GROUPS,
  RESALE_COMPS_MIN_MS,
  RESALE_COMPS_RESERVE_MS,
  type ResaleCompsFetcher,
  type ResaleCompsGroup,
} from "@/server/resale-comps";

export const RESALE_GRAPH_DECIDE_PROFILE = "resale_graph_decide";
export const RESALE_GRAPH_MAX_CARS = 5;

/** R_SCREEN runs only when more cars remain than one decide call can take. Otherwise R_DECIDE reviews them directly. */
export function resaleAfterSearchDecideNote(pickCount: number): string {
  if (pickCount > RESALE_GRAPH_MAX_CARS) {
    return "A screening model now reads every eligible car and shortlists the strongest, documenting why; the review graph then compares the shortlist and decides…";
  }
  if (pickCount > 0) {
    return `The review graph will compare ${pickCount} car${pickCount === 1 ? "" : "s"} next and decide…`;
  }
  return "The review graph is next…";
}

export function resaleReviewContinuationNote(input: { eligibleCount: number; screenStarted: boolean }): string {
  if (input.eligibleCount > RESALE_GRAPH_MAX_CARS && !input.screenStarted) {
    return "Search finished. The screening model reads every eligible car next and chooses the shortlist for the review graph. Continuing…";
  }
  return "Search finished. The review graph compares the cars chosen for review next and decides…";
}

export const RESALE_GRAPH_MAX_MS = 90_000;
export const RESALE_GRAPH_MIN_MS = 20_000;
export const RESALE_GRAPH_SAFETY_MS = 15_000;
/**
 * A group round gets at least this long, or the full review is not attempted in this request (then one round on the
 * first five cars, and the note says so). Live v4 calls took 12–65 s.
 */
export const RESALE_GROUP_ROUND_MIN_MS = 45_000;

type AgentOk = Extract<ResaleAgentLoopResult, { ok: true }>;
type ResaleAction = ResaleAgentPick["action"];
const SLOTS = ["car_1", "car_2", "car_3", "car_4", "car_5"] as const;

/** Configured Resale decide graph id. Empty / malformed → null (graph path off, fallback labelled). */
export function resaleDecideGraphId(env: Record<string, string | undefined> = process.env): string | null {
  // v4 (ranks the cars and proposes the example offer) when set; v3 otherwise. Unsetting v4 is the rollback.
  // Expansion Round: Resale's own decide graph (SERV_GRAPH_R_DECIDE_ID) wins over the shared v4/v3 graphs.
  const own = configuredGraphId("R_DECIDE", env);
  if (own) return own;
  const v4 = env.SERV_GRAPH_RESALE_DECIDE_V4_ID?.trim();
  if (isGraphId(v4)) return v4;
  const raw = env.SERV_GRAPH_RESALE_DECIDE_ID?.trim();
  return isGraphId(raw) ? raw : null;
}

/** Graph calls of the full review that run at once (each is one SERV graph run). */
export const RESALE_GRAPH_CONCURRENCY = 10;
/** Time kept for reading the seller pages of a round's cars before that round starts. */
export const RESALE_SELLER_PAGES_RESERVE_MS = 40_000;
/** Requests one full review may use before it is closed as an explicit fallback (a safety stop, not a budget). */
export const RESALE_REVIEW_MAX_REQUESTS = 12;
/** The screening call (every eligible car in one table) gets the same full limit as a graph call. */
export const RESALE_SCREEN_TIMEOUT_MS = 90_000;

/** Where a full review spread over several requests stands (saved with the parked search between requests). */
export type ResaleReviewProgress = {
  v: 1;
  /** Requests the review has used (including the one that saved this). */
  requests: number;
  /** Null until the first round started. */
  knockout: KnockoutProgress | null;
  sellerText: Array<[string, SellerTextResult]>;
  sellerStats: SellerTextStats | null;
  asked: string[];
  lateDropped: Array<{ vin: string; reason: string }>;
  compsReport: ResaleCompsReport | null;
  /** The screening's answer once it ran (the shortlist the graph decides on); absent before. */
  screen?: ResaleScreenOutcome | null;
  /** Eligible cars at the time this progress was saved (for honest next-step copy). */
  eligibleCount?: number;
};

export function resaleGraphTimeoutMs(remainingMs: number): number {
  return Math.max(0, Math.min(RESALE_GRAPH_MAX_MS, remainingMs - RESALE_GRAPH_SAFETY_MS));
}

/** Hard limits for a Resale run: the confirmed brief (chat) or the job form (API / MCP). */
export function resaleEligibilityContext(input: {
  brief?: ShopperBrief | null;
  searchInput?: Partial<ResaleSearchInput> | null;
}): FindEligibilityContext {
  const s = input.searchInput ?? null;
  const fromForm =
    s && (s.bodyStyle || s.milesMax || s.yearMin || s.yearMax || s.preferredMakes?.length || (s.budgetUsd ?? 0) > 1)
      ? {
          bodyStyle: s.bodyStyle ?? null,
          budgetUsd: s.budgetUsd != null && s.budgetUsd > 1 ? s.budgetUsd : null,
          budgetKnown: s.budgetUsd != null && s.budgetUsd > 1,
          milesMax: s.milesMax ?? null,
          yearMin: s.yearMin ?? null,
          yearMax: s.yearMax ?? null,
          distanceMiles: s.distanceMiles ?? null,
          preferredMakes: s.preferredMakes ?? [],
          make: null,
          // Unset unless the form names makes, so the brief's make rule is not overridden.
          openToOtherMakes: s.preferredMakes?.length ? false : undefined,
        }
      : null;
  return findEligibilityContextFrom({ need: fromForm as Parameters<typeof findEligibilityContextFrom>[0]["need"], brief: input.brief ?? null });
}

/** The shared hard-eligibility check applied to one listing (fair value optional). Missing facts never reject. */

function triageOutcomeFromJournal(
  journal: readonly { kind?: string; name?: string; args?: unknown }[],
): { ran: boolean; received: number; picked: number; skipped: boolean; note: string | null } {
  const row = [...journal].reverse().find((entry) => entry.kind === "tool" && entry.name === "search_triage");
  const args =
    row && row.args && typeof row.args === "object" && !Array.isArray(row.args)
      ? (row.args as { cars?: unknown; picked?: unknown; skipped?: unknown; note?: unknown })
      : null;
  if (!args) return { ran: false, received: 0, picked: 0, skipped: false, note: null };
  const received = typeof args.cars === "number" && Number.isFinite(args.cars) ? args.cars : 0;
  const picked = typeof args.picked === "number" && Number.isFinite(args.picked) ? args.picked : 0;
  const skipped = args.skipped === true;
  const note = typeof args.note === "string" && args.note.trim() ? args.note.trim() : null;
  return { ran: !skipped, received, picked, skipped, note };
}

export function resaleListingRejection(
  l: Listing,
  ctx: FindEligibilityContext,
  extra: { askingUsd?: number | null; fairValueUsd?: number | null } = {},
): string | null {
  return findHardConstraintRejection(
    {
      vin: l.vin,
      year: l.year,
      make: l.make,
      model: l.model,
      bodyStyle: l.bodyStyle ?? null,
      style: l.style ?? null,
      priceUsd: extra.askingUsd ?? l.priceUsd ?? null,
      fairValueUsd: extra.fairValueUsd ?? null,
      miles: l.miles ?? null,
      distanceMiles: l.distanceMiles ?? null,
      accidentCount: l.accidentCount ?? null,
      titleBrand: (l as { titleBrand?: string | null }).titleBrand ?? null,
      usageType: l.usageType ?? null,
    },
    ctx,
  );
}

/** The shared hard-eligibility check applied to a Resale P&L row. */
/**
 * The no-branded-title limit, as the graph reads it (live Flip 16): code leaves out only a title brand somebody
 * stated. No VIN-level title source (NMVTIS) is connected, so every other car's title is unknown, never clean.
 */
export const TITLE_LIMIT_LINE =
  "Title limit: the shopper rules out branded titles. Our software left out only cars whose title brand the listing or the seller's page states; no VIN title report is run, so every other car's title is UNKNOWN (not clean). Weigh that yourself and say so in the reason.";

export function resaleCandidateRejection(row: ResaleCandidatePnl, ctx: FindEligibilityContext): string | null {
  return resaleListingRejection(row.listing, ctx, { askingUsd: row.askingUsd, fairValueUsd: row.resaleMidUsd });
}

/**
 * Whether an existing row stays instead of the freshly computed one. A fresh row always carries the full
 * pool and the tightest working comparison, so it replaces a prior row unless that would lose a value
 * (never replace a priced row with an unpriced one) or swap in a thinner comparison that is also under the
 * known-profit minimum.
 */
function keepPriorRow(prior: ResaleCandidatePnl, next: ResaleCandidatePnl): boolean {
  const priorValue = prior.resaleMidUsd != null && prior.profitMidUsd != null;
  const nextValue = next.resaleMidUsd != null && next.profitMidUsd != null;
  if (priorValue && !nextValue) return true;
  if (prior.compCount > next.compCount && next.compCount < LADDER_MIN_COMPS) return true;
  return false;
}

/**
 * Code-computed P&L for EVERY eligible car the loop saw, not only the ones the loop happened to price.
 * The estimator withholds a profit for a car with fewer than 3 similar listings in the scan; those cars
 * still get a row (offer, tax, title, recon computed; resale value and profit explicitly unknown) so the
 * review graph always sees them. A missing source never empties the shortlist.
 */
export function completeResalePnl(input: {
  agent: AgentOk;
  ctx: FindEligibilityContext;
  searchInput: Pick<ResaleSearchInput, "repairAbility" | "resaleChannel" | "asIs" | "sellWithinDays" | "targetProfitUsd" | "zip" | "budgetUsd" | "distanceMiles">;
  now?: Date;
  /** Match cars on their VIN-decoded identity (see estimateWithLadder). Every production flip path sets this. */
  requireIdentity?: boolean;
}): { rows: Map<string, ResaleCandidatePnl>; dropped: Array<{ vin: string; reason: string }>; added: number } {
  // Every published figure is recomputed here from the final pool, so one validated comparison
  // (same model, close years, trim and condition adjusted, outliers banded) backs every card.
  // The loop's rows were priced against whatever pool it had at that moment (check-9: the pick was
  // first priced before its same-model listings arrived); a loop row is kept only when its listing
  // is not in the pool or it was priced on more similar listings.
  const rows = new Map(input.agent.pnlByVin);
  const dropped: Array<{ vin: string; reason: string }> = [];
  const known = [...input.agent.listingsByVin.values()];
  // The loop priced its rows on listing text. When identity decides, every car is re-priced from its decode,
  // so no text-matched row survives for any car the scan holds.
  if (input.requireIdentity) for (const l of known) if (l.vin) rows.delete(l.vin.trim().toUpperCase());
  const pending = known.filter((l) => {
    const vin = l.vin?.trim().toUpperCase();
    if (!vin || !(typeof l.priceUsd === "number" && l.priceUsd > 0)) return false;
    const reason = resaleListingRejection(l, input.ctx);
    if (reason) {
      dropped.push({ vin, reason });
      return false;
    }
    return true;
  });
  if (pending.length === 0) return { rows, dropped, added: 0 };
  const s = input.searchInput;
  const options = {
    repairAbility: s.repairAbility,
    resaleChannel: s.resaleChannel,
    asIs: s.asIs,
    sellWithinDays: s.sellWithinDays,
    targetProfitUsd: s.targetProfitUsd,
    taxState: stateFromZip(s.zip),
    includeUnpriced: true,
  };
  // Comps are the whole scan (every car the loop saw). Each car is priced against the tightest comparison
  // that works (resale-comp-ladder.ts), the same estimator underneath.
  const rankOptions = {
    repairAbility: s.repairAbility,
    targetProfitUsd: s.targetProfitUsd,
    asIs: s.asIs,
    sellWithinDays: s.sellWithinDays,
    watchRadiusMi: input.ctx.maxRadiusMi ?? null,
    requireIdentity: input.requireIdentity === true,
  };
  const now = input.now ?? new Date();
  let added = 0;
  // Each car is compared only with the rows the comparable rule accepts (looked up, not scanned): same result.
  const comparables = comparablesIndex(known, input.requireIdentity === true);
  for (const subject of pending) {
    const vin = subject.vin.trim().toUpperCase();
    const { estimate, match } = estimateWithLadder(subject, comparables(subject), now, rankOptions);
    const pnl = buildResaleCandidatePnl(estimate, { ...options, compMatch: match });
    if (!pnl) continue;
    const prior = rows.get(vin);
    if (prior && keepPriorRow(prior, pnl)) continue;
    if (!prior) added += 1;
    rows.set(vin, pnl);
  }
  // A hard-limited car never keeps a loop row either.
  for (const d of dropped) rows.delete(d.vin);
  return { rows, dropped, added };
}

/** Too-good-to-be-true ask: far below the resale comparison, or a near-new car with no comparison. */
export function resalePriceRisk(row: ResaleCandidatePnl, nowYear?: number): PriceRisk | null {
  return (
    priceRiskFor({
      priceUsd: row.askingUsd,
      fairValueUsd: row.resaleMidUsd,
      compCount: row.compCount,
      year: row.listing.year,
      miles: row.listing.miles,
      nowYear,
    }) ??
    resaleGapRisk({
      askingUsd: row.askingUsd,
      resaleMidUsd: row.resaleMidUsd,
      compCount: row.compCount,
      year: row.listing.year,
      miles: row.listing.miles,
      accidentCount: row.listing.accidentCount,
      askingPriceKind: row.listing.askingPriceKind ?? null,
      nowYear,
    })
  );
}

/**
 * The price risk is part of the car's facts before anything decides: it leads the card's risks
 * (and the graph's public_record_results) and the row's confidence is Low. Numbers are unchanged.
 */
export function withResalePriceRisk(row: ResaleCandidatePnl, nowYear?: number): ResaleCandidatePnl {
  const risk = resalePriceRisk(row, nowYear);
  if (!risk || row.risks.includes(risk.text)) return row;
  return {
    ...row,
    risks: [risk.text, ...row.risks],
    confidence: "Low",
    confidenceBasis: `${row.confidenceBasis} Lowered to Low: the ask is far below the comparison, so the profit is unverified.`.trim(),
  };
}



const RESALE_ACTION_WORD: Record<string, string> = {
  buy: "Buy",
  negotiate: "Negotiate",
  needs_inspection: "Inspect first",
  pass: "Skip",
};

/** "2022 Honda HR-V Sport ($12,878)": the name the screening and the coverage note use for a car. */
function rowTitle(r: ResaleCandidatePnl): string {
  const l = r.listing;
  return `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""} (${usd(r.askingUsd)})`;
}

/**
 * The exact fact that set a shortlisted car aside once its seller page was read, and where it came from. Copied
 * from the record (seller claim quote, listing feed field); null when the hard limit came from neither.
 */
export function lateFact(
  before: ResaleCandidatePnl,
  after: ResaleCandidatePnl,
  seller: import("@/domain/seller-claims").SellerTextResult | null,
): { fact: string | null; source: string | null } {
  const claim = seller?.claims.find((c) => c.kind === "title_status" && c.concern) ?? null;
  if (claim && !before.listing.titleBrand && after.listing.titleBrand) {
    let host: string | null = null;
    try {
      host = seller?.url ? new URL(seller.url).hostname.replace(/^www\./i, "") : null;
    } catch {
      host = null;
    }
    return { fact: `the seller's page says "${claim.quote.trim()}"`, source: `seller's listing page${host ? ` on ${host}` : ""}` };
  }
  const l = after.listing;
  if (l.accidentCount != null && l.accidentCount > 0) {
    return { fact: `${l.accidentCount} reported accident${l.accidentCount === 1 ? "" : "s"}`, source: "listing feed vehicle history" };
  }
  if (l.titleBrand?.trim()) return { fact: `title brand "${l.titleBrand.trim()}"`, source: "listing feed" };
  return { fact: null, source: null };
}

/** The trail and audit title of one review round ("Review graph group 2 of 5", "… final round"). */
export function reviewRoundTitle(r: GraphReviewRound, rounds: readonly GraphReviewRound[]): string {
  const count = rounds.filter((x) => x.level === r.level && x.index !== null).length;
  if (r.index === null) return "Review graph final round";
  return r.level === 1 ? `Review graph group ${r.index} of ${count}` : `Review graph round ${r.level} group ${r.index} of ${count}`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** One audit line for a review round: outcome, attempts, times, response ids and the exact failure, nothing invented. */
export function reviewRoundAuditLine(r: GraphReviewRound, carName: (vin: string) => string): string {
  const outcome =
    r.status === "ok"
      ? r.kind === "group"
        ? `Compared ${r.keys.length} cars and sent ${r.pickKey ? carName(r.pickKey) : "no car"} to the next round.`
        : `Compared ${r.keys.length} cars and chose ${r.pickKey ? carName(r.pickKey) : "no car"}.`
      : `Not reviewed: ${r.reason ?? "the graph did not answer"}${r.attempts > 1 ? " (also on the retry)" : ""}.`;
  const times = r.attemptTimes.length
    ? ` ${r.attempts === 1 ? "1 attempt" : `${r.attempts} attempts`}: ${r.attemptTimes.map((t) => `${seconds(t.durationMs)} (limit ${seconds(t.timeoutMs)})`).join(", then ")}.`
    : ` ${r.attempts === 1 ? "1 attempt" : `${r.attempts} attempts`}.`;
  const retried = r.attempts > 1 && r.firstFailure ? ` First attempt failed: ${r.firstFailure}.` : "";
  const ids = r.responseIds.length ? ` Response ids: ${r.responseIds.join(", ")}.` : " No response id was returned.";
  return `${outcome}${times}${retried}${ids}`;
}

/** Plain-English count of the cars removed by hard limits; the raw VIN list stays in Technical details. */
export function summarizeHardLimitDrops(
  dropped: ReadonlyArray<{ vin: string; reason: string }>,
  eligible: readonly ResaleCandidatePnl[] = [],
  listingsByVin?: ReadonlyMap<string, Listing>,
  /**
   * Cars the decision journal records as set aside late (review.setAside, with when): one source of truth for when a
   * car left (live Flip 17: a late branded title was counted "before the review" here and "between rounds" in the
   * review note).
   */
  lateSetAside: ReadonlyArray<{ key: string; stage?: SetAsideStage | null }> = [],
): string | null {
  const stageOf = new Map(lateSetAside.map((x) => [x.key.toUpperCase(), x.stage ?? "between_rounds"] as const));
  const late = new Set(stageOf.keys());
  const lateLine =
    (["after_shortlist", "between_rounds"] as const)
      .map((stage) => {
        const n = dropped.filter((d) => stageOf.get(d.vin.toUpperCase()) === stage).length;
        return n ? `${n} car${n === 1 ? " was" : "s were"} set aside ${setAsideWhen(stage)} because a fact learned late breaks a hard limit (named in the review note).` : null;
      })
      .filter(Boolean)
      .join(" ") || null;
  const before = dropped.filter((d) => !late.has(d.vin.toUpperCase()));
  if (before.length === 0) return lateLine;
  const withLate = (line: string) => (lateLine ? `${line} ${lateLine}` : line);
  const counts = new Map<string, number>();
  for (const d of before) counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${n} ${HARD_LIMIT_PHRASE[reason] ?? "outside another hard limit"}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  const n = before.length;
  let line = `${n} car${n === 1 ? " was" : "s were"} set aside before the review: ${list}.`;
  // Over-budget cars of a shortlisted model are still the market for that model.
  const models = new Set(eligible.map((r) => `${r.listing.make} ${r.listing.model}`.toLowerCase()));
  const comps = listingsByVin
    ? before.filter((d) => {
        if (d.reason !== "price") return false;
        const l = listingsByVin.get(d.vin);
        return l ? models.has(`${l.make} ${l.model}`.toLowerCase()) : false;
      }).length
    : 0;
  if (comps > 0) {
    line += ` ${comps} of the cars over the budget are the same model as a shortlisted car: they cannot be bought within the budget, but their asking prices still count as similar listings for the resale value.`;
  }
  return withLate(line);
}

/** The one figure for "highest ask that still clears the target": the card shows the same number. */
export function resaleMaxBuyUsd(row: ResaleCandidatePnl): number | null {
  return resaleMaxAskUsd(row);
}

/**
 * In the Resale graph input, fair_value carries the most a reseller can pay and still clear the profit
 * target. Name it that way in shopper-facing text so "fair value" never reads as a market value.
 */
export function resaleReasonWording(text: string): string {
  const max = "the maximum buy price for your profit target";
  return text
    // "below its $16,911 fair value" → "below its maximum buy price for your profit target ($16,911)"
    .replace(/\b(?:(its|their|the)\s+)?(\$\d[\d,]*)\s+fair value\b/gi, (_m, det: string | undefined, amount: string) => `${det ?? "the"} maximum buy price for your profit target (${amount})`)
    .replace(/\b(its|their)\s+fair value\b/gi, (_m, det: string) => `${det} maximum buy price for your profit target`)
    .replace(/\b(at or )?below (the )?fair value\b/gi, (_m, atOr) => `${atOr ? "at or " : ""}below ${max}`)
    .replace(/\babove (the )?fair value\b/gi, `above ${max}`)
    .replace(/\b(the )?fair value\b/gi, max);
}

type GraphRoundOk = {
  run: { text: string };
  pickVin: string;
  decide: { confidenceWhy?: string };
  prepared: { slotToKey: Map<string, string>; input: { permitted_car_keys: string[] } };
  mentions: ReadonlyMap<string, string>;
};

/** Dollar figures in the graph's verdict, its ranking reasons and its offer reason that contradict the computed figures. */
export function graphNumberChecks(
  res: GraphRoundOk,
  facts: readonly MoneyFacts[],
  /** Run-level figures the model was given (the budget). */
  extra: ReadonlyArray<number | null | undefined> = [],
): Array<{ where: string; key: string; line: string; mismatch: MoneyMismatch }> {
  const carName = (key: string) => facts.find((f) => f.key === key.toUpperCase())?.car ?? key;
  const texts: Array<{ where: string; key: string; text: string | null | undefined }> = [
    { where: "the review graph's verdict", key: res.pickVin, text: res.decide.confidenceWhy },
  ];
  const ranking = readGraphRanking({ text: res.run.text, slotToKey: res.prepared.slotToKey, permittedKeys: res.prepared.input.permitted_car_keys, labelByKey: res.mentions, pickKey: res.pickVin });
  if (ranking?.ok) for (const e of ranking.entries) if (e.reason) texts.push({ where: `the review graph's reason for the ${carName(e.key)}`, key: e.key, text: e.reason });
  const offer = readGraphOffer(res.run.text);
  if (offer?.reason) texts.push({ where: "the review graph's offer reason", key: res.pickVin, text: nameGraphSlots(offer.reason, res.prepared.slotToKey, res.mentions) });
  return texts.flatMap((t) => checkProseMoney(t.text, facts, t.key, extra).map((m) => ({ where: t.where, key: t.key.toUpperCase(), line: moneyMismatchLine(t.where, m), mismatch: m })));
}

/** The trail's "Number check" line: what was checked, whether the graph was asked again, and what is still wrong. */
export function numberChecksTrailText(c: ResaleNumberChecks): string {
  const retry =
    c.retry === "used"
      ? "A quoted figure did not match our computed figure, so the review graph was asked once more with the mismatch pointed out; its second answer is the one used. "
      : c.retry === "failed"
        ? "A quoted figure did not match our computed figure; the review graph was asked once more but did not answer, so the first answer stands. "
        : "";
  return c.lines.length
    ? `${retry}${c.lines.map((l) => l.line).join(" ")}`
    : `${retry}Every dollar figure in its second answer matches our computed figures.`;
}

/** The trail's "Offer" line when the graph's offer was used. */
export function graphOfferTrailText(offerUsd: number, percentUnder: number | null): string {
  const step = percentUnder == null ? "proposed" : percentUnder === 0 ? "chose the asking price," : `chose ${percentUnder}% under the ask,`;
  return `The review graph ${step} ${usd(offerUsd)} (example, not a seller quote); the profit at that offer is our math.`;
}

function usd(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? "unknown" : formatUsd(n);
}

function flipText(row: ResaleCandidatePnl): string {
  // The same outcome object the card reads, so the graph and the shopper see one account of comps and target.
  const outcome = resaleCarOutcome(row);
  const atAsk = profitAtOffer(row, row.askingUsd);
  const maxBuy = resaleMaxBuyUsd(row);
  const taxAtAsk = row.salesTaxUsd;
  const bits = [
    `${row.listing.year} ${row.listing.make} ${row.listing.model}`,
    row.resaleMidUsd == null
      ? `estimated resale value UNKNOWN (${comparisonSentenceWithLookup(row)})`
      : `estimated resale value ${usd(row.resaleMidUsd)} (range ${usd(row.resaleLowUsd)} to ${usd(row.resaleHighUsd)}, ${row.compCount} similar listings, ${row.resaleChannel.replace(/_/g, " ")}; this is what the car may sell for, not its fair value)`,
    // Every profit figure the graph reads is at the asking price: the base its offer steps (asking price, 3/5/8/12%
    // under) are measured from, and the price the card's headline uses when the graph offers the ask. Live Flip 11:
    // the graph was given profit at an assumed 5% discount, offered the ask, and the card showed the discounted low.
    row.profitMidUsd == null
      ? "expected profit UNKNOWN: the resale value could not be estimated, so profit is not calculated"
      : `expected profit after costs if bought at the ${usd(row.askingUsd)} asking price: ${usd(atAsk.profitMidUsd)}, range ${usd(atAsk.profitLowUsd)} to ${usd(atAsk.profitHighUsd)}${row.profitScopeLabel ? ` ${row.profitScopeLabel}` : ""}`,
    `profit target at the asking price: ${row.profitMidUsd == null ? outcome.target.sentence : atAsk.target.sentence}`,
    // The shared decide graph's prompt compares the ask with "fair value" (live Flip 14: it called the $14,600 resale
    // estimate the fair value). For a flip, fair value IS this maximum buy price; the text says so in its own words.
    maxBuy != null ? `fair value for this flip (fair_value), which is the maximum buy price for the profit target: ${usd(maxBuy)}, the highest buy price that still reaches the profit target at the middle estimate; a lower offer adds to the profit, and our software computes the profit at the offer you choose` : null,
    `how dependable this estimate is: ${row.confidence} (${row.confidenceBasis.replace(/^Confidence (?:High|Medium|Low):\s*/i, "").trim() || "no basis given"})`,
    `costs at the asking price: sales tax ${usd(taxAtAsk)}, title and fees ${usd(row.titleFeeAssumptionUsd)}, reconditioning ${usd(row.reconUsd)}`,
    row.estimatedDaysToSell != null ? `about ${row.estimatedDaysToSell} days to sell` : "days to sell unknown",
    (row.listing as { distanceMiles?: number | null }).distanceMiles != null
      ? `${Math.round((row.listing as { distanceMiles: number }).distanceMiles)} miles from the reseller`
      : null,
  ].filter(Boolean);
  return bits.join("; ").slice(0, 1500);
}

/** Graph input in the calling convention of the Find decide graph (v3 schema): numbers from code, slots per car. */
export function buildResaleDecideGraphInput(input: {
  rows: readonly ResaleCandidatePnl[];
  ctx: FindEligibilityContext;
  targetProfitUsd?: number | null;
  loopPickVin?: string | null;
  /** What the seller's page said, by VIN (uppercase). A car without an entry is "not checked". */
  sellerText?: ReadonlyMap<string, SellerTextResult>;
  /** The v4 graph is asked for its second and third car and an offer step; v3 input stays as it was. */
  v4?: boolean;
  /** The shopper's own requirements, verbatim from the confirmed brief (the graph weighs what code does not check). */
  shopperWords?: string | null;
  /** Figures a previous answer for these cars quoted wrongly, each with the computed figure (one retry, live Flip 14). */
  corrections?: readonly string[];
}): { input: FindDecideGraphInputV3; slotToKey: Map<string, string>; errors: string[]; dossiers: CarDossier[] } {
  const rows = input.rows.slice(0, RESALE_GRAPH_MAX_CARS);
  const slotToKey = new Map<string, string>();
  const evidence: Array<{ id: string; content: string }> = [];
  const dossiers: CarDossier[] = [];
  const cars = rows.map((row, index) => {
    const slot = SLOTS[index]!;
    const key = row.vin.toUpperCase();
    slotToKey.set(slot, key);
    const maxBuy = resaleMaxBuyUsd(row);
    const l = row.listing;
    // One dossier per car from every source we hold; the same object feeds the graph input and the card.
    const dossier = buildCarDossier({
      key,
      listing: listingFactsFromListing(l),
      // Not looked up = null (not checked); a lookup that did not answer = false ("NHTSA did not answer").
      gov: { recallsAvailable: row.recallsChecked === true ? true : row.recallsUnavailable ? false : null, openParkIt: row.openParkIt ?? null, openParkOutside: row.openParkOutside ?? null, recallCampaignCount: row.recallCampaignCount ?? null },
      market: { fairValueUsd: row.resaleMidUsd, fairLowUsd: row.resaleLowUsd, fairHighUsd: row.resaleHighUsd, compCount: row.compCount },
      pnlLines: [flipText(row)],
      seller: input.sellerText?.get(key) ?? null,
    });
    dossiers.push(dossier);
    evidence.push(...dossierEvidenceRecords(dossier));
    const flip = flipText(row);
    const listingTextOut = [dossierPromptText(dossier, Math.max(0, 1500 - flip.length - 2)), flip].filter(Boolean).join("; ").slice(0, 1500);
    evidence.push(
      { id: `car:${key}`, content: `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""}; ${l.miles != null ? `${l.miles} miles` : "miles unknown"}; asking ${usd(row.askingUsd)}.` },
      { id: `ask:${key}`, content: `Asking price ${usd(row.askingUsd)} from the listing feed.` },
      { id: `max_buy:${key}`, content: `Maximum buy price for the profit target (this car's fair_value): ${usd(maxBuy)}, the highest buy price that still reaches the reseller's profit target at the middle estimate (computed by our software from the profit estimate). It is not the car's market or resale value.` },
      { id: `pnl:${key}`, content: flipText(row) },
    );
    return {
      slot,
      key,
      asking_price: Number.isFinite(row.askingUsd) ? Math.round(row.askingUsd) : null,
      miles: l.miles != null && Number.isFinite(l.miles) ? Math.round(l.miles) : null,
      drivetrain: l.drivetrain ?? null,
      reported_accidents: l.accidentCount != null ? `${l.accidentCount} reported` : null,
      owners: l.ownerCount != null ? Math.round(l.ownerCount) : null,
      fair_value: maxBuy,
      fair_range_upper_bound: null,
      similar_cars_compared: Number.isFinite(row.compCount) ? row.compCount : null,
      open_recalls: [
        ...(row.openParkIt ? ["Open recall: do not drive the car (park it)."] : []),
        ...(row.openParkOutside ? ["Open recall: park the car outside."] : []),
      ],
      public_record_results: row.risks.length ? row.risks.slice(0, 4).join(" ") : null,
      listing_text: listingTextOut,
    };
  });
  const limits = [
    input.ctx.budgetUsd ? `buy price at most ${usd(input.ctx.budgetUsd)}` : null,
    input.ctx.milesMax ? `under ${input.ctx.milesMax.toLocaleString("en-US")} miles` : null,
    input.ctx.yearMin ? `model year ${input.ctx.yearMin} or newer` : null,
    input.ctx.yearMax ? `model year ${input.ctx.yearMax} or older` : null,
    input.ctx.maxRadiusMi ? `within ${input.ctx.maxRadiusMi} miles` : null,
  ].filter(Boolean);
  const target = input.targetProfitUsd != null && input.targetProfitUsd > 0 ? usd(input.targetProfitUsd) : null;
  const shopper_requirements = [
    "The shopper is a reseller who buys a used car to sell it again for a profit (a flip).",
    "The best car is the one with the most dependable expected profit after all costs, not the one a driver would like most.",
    `Profit target: ${target ?? "none set; the car must at least break even after costs"}.`,
    limits.length ? `Hard limits (every car below already meets them): ${limits.join("; ")}.` : "No hard limits beyond the budget.",
    input.ctx.excludeTitleBrands ? TITLE_LIMIT_LINE : null,
    input.shopperWords?.trim()
      ? `The shopper's own requirements, in their words: ${input.shopperWords.trim()} Our software checks only the hard limits above; weigh every other requirement yourself from each car's facts (for example its size from the VIN decode), and say so in the reason when a car does not fit one.`
      : null,
    "Wherever your instructions say fair value, they mean each car's fair_value field: the maximum buy price for the profit target, the highest buy price at which the middle profit estimate still reaches the profit target, computed by our software. Every car with a resale estimate has this number; fair_value is null only for a car whose resale value is unknown. Compare the asking price with it as your instructions say: an ask at or below it reaches the target at the asking price; an ask above it needs a lower price. Never write that a fair value is missing or not provided when the car's fair_value has a number. It is not a market value: the car's market value is its 'estimated resale value' (low, middle and high), a different number.",
    "When the reason quotes a dollar figure, copy it exactly from the input and name it with its label: asking price, estimated resale value (low, middle or high), expected profit after costs, profit target, or maximum buy price for the profit target (the fair_value field; in the reason call it the maximum buy price for the profit target, never a fair value). Never calculate a new dollar figure; our software checks that every quoted figure is one it computed.",
    "Every profit figure is at the asking price. A lower offer raises the profit; our software computes the profit and the target check at the offer you choose and shows those to the reseller. Actions: buy = the ask itself is acceptable and nothing has to be negotiated; negotiate = the car is worth buying only if the seller comes down from the ask, so say the price to aim for and why the ask is too high; inspect_first = an unknown must be resolved before any offer; pass = it does not clear the target. The reason text must agree with the action it comes with: do not call an offer optional and then choose negotiate.",
    "Some cars have an UNKNOWN resale value, so their profit is unknown (fair_value is null). Never choose such a car as buy or negotiate; if no car has a known profit that clears the target, choose inspect_first or pass.",
    "listing_text and the pnl evidence give the estimated resale value, the expected profit after costs and its range, the costs, whether the profit target is reached, and how dependable each estimate is. Copy these numbers; never calculate.",
    "You weigh the cars: a larger middle profit with a Low-dependability estimate or a low end under the target is not automatically better than a smaller, more dependable one. Choose the car you would stake the reseller's money on, set your confidence from the evidence, and say in the reason how the chosen car stands against the profit target (use its 'profit target' line) and why you preferred it over the strongest other car.",
    "Each car's listing_text and its dossier:* evidence records list facts with their source in [brackets]. A fact marked UNKNOWN or NOT CHECKED is missing, not clean: do not treat it as good news. 'Seller states' items are the seller's own words, unverified; a CONFLICT line means the seller's words disagree with our data. Name the source when a reason relies on a fact.",
    ...(input.corrections ?? []),
    input.loopPickVin ? `The search loop's tentative pick is ${input.loopPickVin.toUpperCase()}; it is a suggestion, not a requirement.` : null,
    SLOT_LINE,
    input.v4
      ? `Once the pick is settled, name the second-best and third-best flip by slot (or none when fewer cars remain), each with a short reason a reseller can read. For a buy or negotiate, choose an opening offer for the chosen car and write it on the Offer line as exactly one of these option ids: ${GRAPH_OFFER_OPTION_IDS.join(", ")} (asking_price is the ask itself; the others are that share under it), followed by the reason for that step` +
        (input.ctx.budgetUsd ? `; our software turns it into dollars and drops it if it is above the buyer's maximum price of ${usd(input.ctx.budgetUsd)}` : "; our software turns it into dollars") +
        ". It is an example for the reseller, never a quote from the seller; our software computes the profit at your offer."
      : null,
  ]
    .filter(Boolean)
    .join("\n");
  const built: FindDecideGraphInputV3 = {
    shopper_requirements,
    permitted_car_keys: cars.map((c) => c.key),
    cars: cars as FindDecideGraphInputV3["cars"],
    evidence_records: evidence,
  } as FindDecideGraphInputV3;
  return { input: built, slotToKey, errors: validateFindDecideGraphInputFor(built, "v3"), dossiers };
}

const GRAPH_ACTION: Record<string, ResaleAction> = {
  buy: "buy",
  negotiate: "negotiate",
  inspect_first: "needs_inspection",
  needs_inspection: "needs_inspection",
  pass: "pass",
};

/** Fallback reason when Radar skips the graph because no new car reaches the profit target. */
export const RESALE_TARGET_MISS_PREFIX = "no new car has a calculated profit of at least";

/** Dollar figures in model prose that contradict the computed figures, and whether the graph was asked once more. */
export type ResaleNumberChecks = {
  retry: "none" | "used" | "failed";
  lines: Array<{ key: string; where: string; line: string; amountUsd: number; meaning: string; computed: number[] }>;
};

export type ResaleDecision = {
  decidedBy: "graph" | "fallback" | "fact";
  fallbackReason: string | null;
  graphId: string | null;
  graphRunId: string | null;
  /** OpenServ response id (resp_…) when the decide graph returned one. */
  graphResponseId?: string | null;
  /** Published car (null = no flip published). */
  pickVin: string | null;
  action: ResaleAction;
  confidence: "high" | "medium" | "low";
  why: string;
  loopPickVin: string | null;
  /** Cars removed by the hard-eligibility gate, with the limit they broke. */
  dropped: Array<{ vin: string; reason: string }>;
  /** Code caps applied after the decision (named, each once). */
  caps: string[];
  /** Facts code computed about the published car (profit, price risk, recalls), shown next to SERV's decision. */
  warnings?: string[];
  priceRisk: PriceRisk | null;
  eligible: ResaleCandidatePnl[];
  proofRecords: DecisionProofRecord[];
  rawResponse: string | null;
  /** Market-comps top-up outcome; null when no comps fetcher was configured. */
  comps: ResaleCompsReport | null;
  /** One evidence dossier per car sent to the graph (the same objects the graph input and the card read). */
  dossiers?: CarDossier[];
  /** How the seller pages went for the cars sent (null/omitted = the step did not run). */
  sellerStats?: SellerTextStats | null;
  /** The graph's validated ranking of the cars it was given (v4), best first; null when none was usable. */
  graphRanking?: GraphRankEntry[] | null;
  /** One plain sentence on where the order of the cars came from. */
  rankingNote?: string | null;
  /** The graph's validated example offer for the pick (v4); null when none was usable. */
  graphOffer?: { usd: number; reason: string | null; percentUnder?: number | null } | null;
  /** Why the graph's offer was not used (null when it was, or when no offer applies). */
  offerNote?: string | null;
  /** How many eligible cars the graph reviewed, in which rounds, with each round's response id and outcome. */
  review?: (GraphReviewCoverage & { note: string; screen?: ResaleScreenOutcome | null; numberChecks?: ResaleNumberChecks }) | null;
};

/** The published car first, then the graph's ranking, then every other eligible car in its existing order. */
export function orderByGraphRanking(
  rows: readonly ResaleCandidatePnl[],
  pickVin: string | null,
  ranking: readonly GraphRankEntry[] | null | undefined,
): ResaleCandidatePnl[] {
  const byVin = new Map(rows.map((r) => [r.vin.toUpperCase(), r] as const));
  const order = [pickVin, ...(ranking ?? []).map((e) => e.key.toUpperCase())].filter((v): v is string => Boolean(v));
  const out: ResaleCandidatePnl[] = [];
  const seen = new Set<string>();
  for (const vin of order) {
    const row = byVin.get(vin.toUpperCase());
    if (row && !seen.has(vin.toUpperCase())) {
      seen.add(vin.toUpperCase());
      out.push(row);
    }
  }
  return [...out, ...rows.filter((r) => !seen.has(r.vin.toUpperCase()))];
}

/**
 * Known profit first (highest), then cars with unknown profit: more similar listings, then fewer miles.
 * Code only orders what the graph sees; the graph chooses.
 */
function rankRows(rows: readonly ResaleCandidatePnl[]): ResaleCandidatePnl[] {
  const val = (r: ResaleCandidatePnl) => r.rankingProfitMidUsd ?? r.profitMidUsd;
  return [...rows].sort((a, b) => {
    const av = val(a);
    const bv = val(b);
    if (av != null && bv != null && av !== bv) return bv - av;
    if ((av != null) !== (bv != null)) return av != null ? -1 : 1;
    if (a.compCount !== b.compCount) return b.compCount - a.compCount;
    return (a.listing.miles ?? Number.POSITIVE_INFINITY) - (b.listing.miles ?? Number.POSITIVE_INFINITY);
  });
}

/** The search agent's picked VINs (actionable first, then the rest), in the agent's order. */
function agentPickOrder(picks: ReadonlyArray<{ vin: string; action: string }>): string[] {
  const out: string[] = [];
  for (const p of [...picks.filter((x) => x.action !== "pass"), ...picks.filter((x) => x.action === "pass")]) {
    const vin = p.vin?.trim().toUpperCase();
    if (vin && !out.includes(vin)) out.push(vin);
  }
  return out;
}

/** Eligible rows with the agent's picks first (its order), then the rest in the order they already had.
 *  This only orders the field the screening / decide graph may read; it does not drop or profit-rank cars. */
export function shortlistInAgentOrder(
  eligible: readonly ResaleCandidatePnl[],
  picks: ReadonlyArray<{ vin: string; action: string }>,
): ResaleCandidatePnl[] {
  const byVin = new Map(eligible.map((r) => [r.vin.toUpperCase(), r] as const));
  const first = agentPickOrder(picks).map((vin) => byVin.get(vin)).filter((r): r is ResaleCandidatePnl => Boolean(r));
  const taken = new Set(first.map((r) => r.vin.toUpperCase()));
  return [...first, ...eligible.filter((r) => !taken.has(r.vin.toUpperCase()))];
}

/** What the market-comps top-up did this run (shown in the trail; counts are what the report quotes). */
export type ResaleCompsReport = {
  /** Why nothing was fetched, or null when the top-up ran. */
  skipped: string | null;
  groups: Array<{ label: string; compsFound: number; source: "cache" | "live" | "failed"; message?: string }>;
  /** Billed Auto.dev calls this run (cache hits cost none). */
  autodevCalls: number;
  /** Cars that now have a code-computed resale value and profit. */
  pricedVins: string[];
  /** Cars still unknown (fewer than 3 similar listings even after the top-up). */
  stillUnknownVins: string[];
  /** VINs whose model group was actually priced this run (live, cache, or a non-cap failure). */
  attemptedVins?: string[];
  /**
   * What the lookup did for each car that had no value or a thin comparison: looked up (cache or live) and how many
   * listings matched, failed, or not run and why. One record per car, read by the card, the sources line and the graph.
   */
  lookups?: Record<string, CompsLookup>;
  /** VIN-decode work this run (vPIC batches, cache hits) and the cars left without an identity. */
  identity?: VinIdentityStats;
};

const hasResaleValue = (row: ResaleCompsRow) => row.resaleMidUsd != null && row.profitMidUsd != null;
type ResaleCompsRow = ResaleCandidatePnl;

/** A car is worth extra same-model listings when it has no value or a thin comparison. */
export function needsResaleComps(row: ResaleCandidatePnl): boolean {
  return !hasResaleValue(row) || row.compCount < THIN_COMPARISON_BELOW;
}

/**
 * Comps groups for the top candidates that have no resale value or a thin one (under 5 similar
 * listings). Fewest pricing attempts first (Deal Radar retries), then unpriced before thin, then
 * the graph's rank. Bounded by RESALE_COMPS_MAX_GROUPS and the fetcher's call cap.
 */
export function selectResaleCompsGroups(
  eligible: readonly ResaleCandidatePnl[],
  opts?: {
    attemptsByVin?: ReadonlyMap<string, number>;
    requireIdentity?: boolean;
    /** The search agent's picks: the agent chose these cars, so they get the deeper market look first. */
    agentPicks?: ReadonlyArray<{ vin: string; action: string }>;
  },
): ResaleCompsGroup[] {
  const ranked = opts?.agentPicks?.length ? shortlistInAgentOrder(eligible, opts.agentPicks) : rankRows(eligible);
  const agentChosen = new Set(agentPickOrder(opts?.agentPicks ?? []));
  const chosenFirst = (r: ResaleCandidatePnl) => (agentChosen.has(r.vin.toUpperCase()) ? 0 : 1);
  const rank = new Map(ranked.map((r, i) => [r.vin.toUpperCase(), i] as const));
  const attemptsOf = (r: ResaleCandidatePnl) => opts?.attemptsByVin?.get(r.vin.toUpperCase()) ?? 0;
  const unpriced = ranked.filter((r) => !hasResaleValue(r));
  const thin = ranked.filter((r) => hasResaleValue(r) && needsResaleComps(r));
  const ordered = [...unpriced, ...thin].sort((a, b) => {
    const byChoice = chosenFirst(a) - chosenFirst(b);
    if (byChoice !== 0) return byChoice;
    const byAttempts = attemptsOf(a) - attemptsOf(b);
    if (byAttempts !== 0) return byAttempts;
    const unpricedDelta = (hasResaleValue(a) ? 1 : 0) - (hasResaleValue(b) ? 1 : 0);
    if (unpricedDelta !== 0) return unpricedDelta;
    return (rank.get(a.vin.toUpperCase()) ?? 0) - (rank.get(b.vin.toUpperCase()) ?? 0);
  });
  // Last ladder step: a car tried once already with no usable comparison is looked up over a wider radius.
  return buildSameModelCompsGroups(
    ordered.map((row) => ({ vin: row.vin, listing: row.listing, wide: attemptsOf(row) >= 1 })),
    { requireIdentity: opts?.requireIdentity },
  );
}

/** The row with what the extra same-model lookup did for this car (see {@link CompsLookup}); unchanged when none was recorded. */
export function withCompsLookup(row: ResaleCandidatePnl, lookups: Readonly<Record<string, CompsLookup>>): ResaleCandidatePnl {
  const lookup = lookups[row.vin.toUpperCase()];
  return lookup ? { ...row, compsLookup: lookup } : row;
}

/** Why a car that needed extra same-model listings is in no lookup group. A recorded fact, not a guess. */
function whyNoCompsGroup(row: ResaleCandidatePnl, groupCount: number, requireIdentity: boolean | undefined): string {
  if (requireIdentity && !row.listing.vehicleIdentity) return "its VIN did not decode to a make and model, so same-model listings cannot be matched";
  if (groupCount >= RESALE_COMPS_MAX_GROUPS) return `a search looks up at most ${RESALE_COMPS_MAX_GROUPS} models for extra listings, and this car's model was past that limit`;
  return "no same-model lookup was set up for it";
}

/**
 * Real profit numbers for cars the scan could not value. Fetches same-model comps for the top candidates,
 * then re-runs the same deterministic estimator over the scan plus those comps. Comps are pricing data only:
 * they never become candidates. Under 3 similar listings the value stays unknown (never guessed).
 */
export async function topUpResaleComps(input: {
  agent: AgentOk;
  rows: Map<string, ResaleCandidatePnl>;
  eligible: readonly ResaleCandidatePnl[];
  searchInput: Pick<ResaleSearchInput, "repairAbility" | "resaleChannel" | "asIs" | "sellWithinDays" | "targetProfitUsd" | "zip" | "budgetUsd" | "distanceMiles">;
  fetchComps: ResaleCompsFetcher;
  budgetMs: number;
  now?: Date;
  attemptsByVin?: ReadonlyMap<string, number>;
  /** The shopper's radius: comps inside it match first, comps beyond it are the last widening step. */
  watchRadiusMi?: number | null;
  requireIdentity?: boolean;
}): Promise<{ rows: Map<string, ResaleCandidatePnl>; report: ResaleCompsReport }> {
  const groups = selectResaleCompsGroups(input.eligible, {
    attemptsByVin: input.attemptsByVin,
    requireIdentity: input.requireIdentity,
    agentPicks: input.agent.verdict.picks,
  });
  const unknown = input.eligible.filter((r) => !hasResaleValue(r)).map((r) => r.vin.toUpperCase());
  const lookups: Record<string, CompsLookup> = {};
  const capHit = (message?: string) => /per-run Auto\.dev comps limit was reached/i.test(message ?? "");
  if (groups.length === 0) {
    for (const row of input.eligible.filter(needsResaleComps)) {
      lookups[row.vin.toUpperCase()] = { outcome: "not_looked_up", reason: whyNoCompsGroup(row, 0, input.requireIdentity) };
    }
    return {
      rows: input.rows,
      report: { skipped: "every candidate already has a resale value from at least 5 similar listings", groups: [], autodevCalls: 0, pricedVins: [], stillUnknownVins: unknown, attemptedVins: [], lookups },
    };
  }
  const fetched = await input.fetchComps(groups, { budgetMs: input.budgetMs });
  for (const r of fetched.results) {
    for (const vin of r.group.vins) {
      lookups[vin.toUpperCase()] =
        r.source !== "failed"
          ? { outcome: "looked_up", source: r.source, found: r.listings.length }
          : capHit(r.message)
            ? { outcome: "not_looked_up", reason: "the run's limit on Auto.dev lookups was reached" }
            : { outcome: "failed", reason: (r.message ?? "the lookup did not return data").trim().replace(/[.]$/, "") };
    }
  }
  for (const row of input.eligible.filter(needsResaleComps)) {
    const vin = row.vin.toUpperCase();
    if (!lookups[vin]) lookups[vin] = { outcome: "not_looked_up", reason: whyNoCompsGroup(row, groups.length, input.requireIdentity) };
  }
  const known = [...input.agent.listingsByVin.values()];
  const pool = new Map<string, Listing>();
  for (const l of known) if (l.vin) pool.set(l.vin.trim().toUpperCase(), l);
  for (const r of fetched.results) {
    for (const l of r.listings) {
      const vin = l.vin?.trim().toUpperCase();
      if (vin && !pool.has(vin)) pool.set(vin, l);
    }
  }
  const s = input.searchInput;
  const options = {
    repairAbility: s.repairAbility,
    resaleChannel: s.resaleChannel,
    asIs: s.asIs,
    sellWithinDays: s.sellWithinDays,
    targetProfitUsd: s.targetProfitUsd,
    taxState: stateFromZip(s.zip),
    includeUnpriced: true,
  };
  const rankOptions = {
    repairAbility: s.repairAbility,
    targetProfitUsd: s.targetProfitUsd,
    asIs: s.asIs,
    sellWithinDays: s.sellWithinDays,
    watchRadiusMi: input.watchRadiusMi ?? null,
    requireIdentity: input.requireIdentity === true,
  };
  const want = new Set(groups.flatMap((g) => g.vins));
  const rows = new Map(input.rows);
  const pricedVins: string[] = [];
  const comparables = comparablesIndex([...pool.values()], input.requireIdentity === true);
  for (const vin of want) {
    // Only cars that were already candidates are re-priced. A comps row is never added.
    const prior = rows.get(vin);
    const subject = pool.get(vin);
    if (!prior || !subject) continue;
    const { estimate, match } = estimateWithLadder(subject, comparables(subject), input.now ?? new Date(), rankOptions);
    const pnl = buildResaleCandidatePnl(estimate, { ...options, compMatch: match });
    if (!pnl) continue;
    if (keepPriorRow(prior, pnl)) continue;
    rows.set(vin, pnl);
    if (hasResaleValue(pnl) && !hasResaleValue(prior)) pricedVins.push(vin);
  }
  const attemptedVins = [
    ...new Set(
      fetched.results
        .filter((r) => r.source === "cache" || r.source === "live" || (r.source === "failed" && !capHit(r.message)))
        .flatMap((r) => r.group.vins.map((vin) => vin.toUpperCase())),
    ),
  ];
  return {
    rows,
    report: {
      skipped: null,
      groups: fetched.results.map((r) => ({
        label: `${r.group.yearMin}-${r.group.yearMax} ${r.group.make} ${r.group.model}`,
        compsFound: r.listings.length,
        source: r.source,
        ...(r.message ? { message: r.message } : {}),
      })),
      autodevCalls: fetched.calls,
      pricedVins,
      stillUnknownVins: unknown.filter((vin) => !pricedVins.includes(vin)),
      attemptedVins,
      lookups,
    },
  };
}

/** Plain-words account of the comps top-up for the trail. */
export function resaleCompsNote(report: ResaleCompsReport | null, shown: readonly ResaleCandidatePnl[] = []): string {
  // The count is over the cars the page shows, from the same outcome object each card reads.
  const summary = shown.length ? comparisonSummary(shown.map((r) => resaleCarOutcome(r).comparison)) : null;
  if (!report) return summary ?? "No price comparison was run.";
  if (report.skipped) return [summary, `No extra same-model listings were fetched: ${report.skipped}.`].filter(Boolean).join(" ");
  const used = report.groups.filter((g) => g.source !== "failed").length;
  const failed = report.groups.filter((g) => g.source === "failed").length;
  const cached = report.groups.filter((g) => g.source === "cache").length;
  return [
    summary,
    `Fetched extra same-model listings for ${used} model${used === 1 ? "" : "s"} (${report.autodevCalls} extra Auto.dev call${report.autodevCalls === 1 ? "" : "s"}${cached ? `, ${cached} from cache` : ""}); that gave ${report.pricedVins.length} more car${report.pricedVins.length === 1 ? "" : "s"} a value.`,
    failed ? `${failed} lookup${failed === 1 ? "" : "s"} did not return data.` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Pure decision step (graph call injected through `runGraph`) — no KV, no credits. */
/**
 * A real step of the decision, as it happens, for the chat's status poll (live Flip 17: only a timer showed during
 * decide). Best effort: a slow or failing write never delays or changes the decision.
 */
export type ResaleDecideProgress = (line: string) => void;

export async function decideResalePick(input: {
  /** Called with a plain line at each real step (screening done, seller pages read, a graph round started). */
  onProgress?: ResaleDecideProgress | null;
  agent: AgentOk;
  ctx: FindEligibilityContext;
  searchInput: Pick<ResaleSearchInput, "repairAbility" | "resaleChannel" | "asIs" | "sellWithinDays" | "targetProfitUsd" | "zip" | "budgetUsd" | "distanceMiles">;
  now?: Date;
  targetProfitUsd?: number | null;
  graphId: string | null;
  servKey: string | null | undefined;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  remainingMs: number;
  nowYear?: number;
  runGraph?: typeof runServGraph;
  /** Fetches same-model comps for the top unpriced candidates (omit to skip the top-up). */
  fetchComps?: ResaleCompsFetcher;
  /**
   * Radar: only these VINs may be candidates (new or price-dropped listings). Every other car the
   * scan saw is still pricing data for its model.
   */
  candidateVins?: ReadonlySet<string> | null;
  /** Radar: skip the graph when no eligible car has a computed profit of at least this much. */
  minProfitToDecideUsd?: number | null;
  /** Radar: prefer cars with fewer comps lookups when choosing top-up groups. */
  attemptsByVin?: ReadonlyMap<string, number>;
  /**
   * VIN identity resolver. When given, cars are matched on the make and model their VIN decodes to; a car
   * whose VIN does not decode has no comps-based profit. Omitted only by unit tests of the text-free math.
   */
  identity?: VinIdentityResolver;
  /** Reads the shortlist's seller pages (see car-dossier-enrich.ts). Omitted or null = not run: seller text is "not checked". */
  sellerText?: SellerTextEnricher | null;
  /**
   * Review every eligible car (up to the cap) with the graph in group rounds and a final round, instead of only the
   * first five. Flip searches set it; Deal Radar does not (scheduled scans, cost).
   */
  reviewAll?: boolean;
  /**
   * The full review in its own budget across requests: a graph call starts only when its full time fits, and what
   * does not fit comes back as `pendingReview` for the next request (`resume`). Flip chat and job steps set it.
   */
  review?: { resume: ResaleReviewProgress | null; pausable: boolean } | null;
  /** The shopper's own requirements, for the graph to weigh (code checks only the hard limits). */
  shopperWords?: string | null;
  /** The screening call: undefined = SERV `resale_screen`; a double in tests; null = no screening (the graph's knockout over every car). */
  runScreen?: ResaleScreenRunner | null;
  /** Checks R_TRIAGE named, per review VIN. Missing or empty means no checks are run, and that is stated. */
  triageChecks?: Record<string, string[]> | null;
  checkToolDeps?: FindAgentToolDeps | null;
}): Promise<ResaleDecision & { pendingReview?: ResaleReviewProgress }> {
  // A finished step stays on the status line next to the step now running (live Flip 18: "Screening done" and
  // "Seller pages read" were overwritten within milliseconds by the next start, so a 5 s poll never saw them).
  let lastDone: string | null = null;
  const emit = (line: string) => {
    try {
      input.onProgress?.(line);
    } catch {
      /* status only */
    }
  };
  const progressDone = (line: string) => {
    lastDone = line;
    emit(line);
  };
  const progress = (line: string) => emit(lastDone ? `${lastDone} ${line}` : line);
  const recordedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const tStart = performance.now();
  const requireIdentity = Boolean(input.identity);
  // Identity first: decode every priced listing the scan holds that is not decoded yet (candidates first), then
  // match everything on the decode. A VIN vPIC gave no answer for (failed POST, cap or time spent) keeps what it
  // had: never stamped as "does not decode" (live Flip 16: the pick lost its decode and with it every comp).
  let agent = input.agent;
  if (input.identity) {
    const stamped = await decodeScanIdentity(input.agent.listingsByVin, input.identity, input.candidateVins ?? null);
    agent = { ...input.agent, listingsByVin: stamped };
  }
  // Gate 1 — graph input: only eligible cars go anywhere.
  // The loop's own P&L rows plus code-computed rows for every other car it saw (unknowns explicit).
  const tIdentity = performance.now();
  const completed = completeResalePnl({ agent, ctx: input.ctx, searchInput: input.searchInput, now: input.now, requireIdentity });
  const tPnl = performance.now();
  const isCandidate = (vin: string) => !input.candidateVins || input.candidateVins.has(vin.toUpperCase());
  const dropped: ResaleDecision["dropped"] = completed.dropped.filter((d) => isCandidate(d.vin));
  // The loop's recall lookups ride on the cars they were for: one fact for the risk line and the sources line.
  const recallFacts = loopRecallFacts(input.agent.journal ?? []);
  const gate = (rows: Iterable<ResaleCandidatePnl>) => {
    const out: ResaleCandidatePnl[] = [];
    const rejected: ResaleDecision["dropped"] = [];
    for (const row of rows) {
      if (!isCandidate(row.vin)) continue;
      const reason = resaleCandidateRejection(row, input.ctx);
      if (reason) rejected.push({ vin: row.vin.toUpperCase(), reason });
      else out.push(withLoopRecalls(withResalePriceRisk(withCompsLookup(row, compsLookups), input.nowYear), recallFacts));
    }
    return { eligible: rankRows(out), rejected };
  };
  // Filled once the top-up has run; rows gated before it carry no lookup record.
  let compsLookups: Record<string, CompsLookup> = {};
  let gated = gate(completed.rows.values());
  // Real profit numbers: fetch same-model comps for the top unpriced candidates, then re-price and re-gate.
  let compsReport: ResaleCompsReport | null = null;
  if (input.fetchComps && gated.eligible.length > 0) {
    const budgetMs = Math.min(40_000, input.remainingMs - RESALE_GRAPH_MIN_MS - RESALE_GRAPH_SAFETY_MS - 5_000);
    if (budgetMs < RESALE_COMPS_MIN_MS) {
      compsReport = {
        skipped: "not enough time left in this request",
        groups: [],
        autodevCalls: 0,
        pricedVins: [],
        stillUnknownVins: gated.eligible.filter((r) => !hasResaleValue(r)).map((r) => r.vin.toUpperCase()),
        attemptedVins: [],
        lookups: Object.fromEntries(
          gated.eligible.filter(needsResaleComps).map((r) => [r.vin.toUpperCase(), { outcome: "not_looked_up", reason: "not enough time was left in this request" } as CompsLookup] as const),
        ),
      };
    } else {
      const topped = await topUpResaleComps({
        agent,
        requireIdentity,
        rows: completed.rows,
        eligible: gated.eligible,
        searchInput: input.searchInput,
        fetchComps: input.fetchComps,
        budgetMs,
        now: input.now,
        attemptsByVin: input.attemptsByVin,
        watchRadiusMi: input.ctx.maxRadiusMi ?? null,
      });
      compsReport = topped.report;
      compsLookups = topped.report.lookups ?? {};
      gated = gate(topped.rows.values());
    }
  }
  if (compsReport?.lookups) {
    compsLookups = compsReport.lookups;
    gated = { ...gated, eligible: gated.eligible.map((r) => withCompsLookup(r, compsLookups)) };
  }
  if (compsReport && input.identity) compsReport = { ...compsReport, identity: input.identity.stats() };
  // A triage pick must not vanish: if it is still in the scan and was not hard-limit dropped, keep it eligible
  // even when a P&L row was not built (the review graph can still see the listing).
  if (input.candidateVins && input.candidateVins.size > 0) {
    const droppedVins = new Set([...completed.dropped, ...gated.rejected].map((d) => d.vin.toUpperCase()));
    const eligibleVins = new Set(gated.eligible.map((r) => r.vin.toUpperCase()));
    const recovered: ResaleCandidatePnl[] = [];
    for (const raw of input.candidateVins) {
      const vin = raw.trim().toUpperCase();
      if (!vin || eligibleVins.has(vin) || droppedVins.has(vin)) continue;
      const row = completed.rows.get(vin);
      if (row) {
        const reason = resaleCandidateRejection(row, input.ctx);
        if (reason) gated.rejected.push({ vin, reason });
        else recovered.push(withLoopRecalls(withResalePriceRisk(row, input.nowYear), recallFacts));
        continue;
      }
      // Priced listing with no row: leave a note in dropped so the shopper is not told the search found nothing.
      const listing = agent.listingsByVin.get(vin);
      if (!listing) continue;
      if (!(typeof listing.priceUsd === "number" && listing.priceUsd > 0)) {
        gated.rejected.push({ vin, reason: "price" });
        continue;
      }
      const reason = resaleListingRejection(listing, input.ctx, { askingUsd: listing.priceUsd });
      gated.rejected.push({ vin, reason: reason ?? "price" });
    }
    if (recovered.length) gated = { eligible: rankRows([...gated.eligible, ...recovered]), rejected: gated.rejected };
  }
  console.info(
    `[resale_decide] prepare listings=${agent.listingsByVin.size} eligible=${gated.eligible.length} dropped=${completed.dropped.length + gated.rejected.length}` +
      ` identity_ms=${Math.round(tIdentity - tStart)} pnl_ms=${Math.round(tPnl - tIdentity)} comps_ms=${Math.round(performance.now() - tPnl)}`,
  );
  dropped.push(...gated.rejected);
  // Eligible cars with the search agent's picks first, then the rest in arrival order.
  let eligible = shortlistInAgentOrder(gated.eligible, input.agent.verdict.picks);
  // Every eligible car's computed figures, before any late fact sets one aside: the prose checks compare against them.
  const moneyFacts = gated.eligible.map(resaleMoneyFacts);
  const runMoney = [input.ctx.budgetUsd ?? null, input.targetProfitUsd ?? null];
  // The graph's time budget shrinks by what the comps step used.
  const remainingMs = input.remainingMs - (Date.now() - startedAtMs);
  let eligibleByVin = new Map(eligible.map((r) => [r.vin.toUpperCase(), r] as const));
  const loopActionable = input.agent.verdict.picks.find((p) => p.action !== "pass") ?? null;
  const loopVin = loopActionable?.vin.toUpperCase() ?? null;
  // A loop pick that breaks a hard limit is rejected, not replaced.
  let loopPick = loopVin && eligibleByVin.has(loopVin) ? loopActionable : null;

  const fallback = (reason: string, extra: Partial<ResaleDecision> = {}): ResaleDecision => ({
    decidedBy: "fallback",
    fallbackReason: reason,
    graphId: input.graphId,
    graphRunId: null,
    pickVin: loopPick ? loopPick.vin.toUpperCase() : null,
    action: loopPick ? loopPick.action : "pass",
    confidence: input.agent.verdict.confidence,
    why: loopPick?.why?.trim() || input.agent.verdict.summary,
    loopPickVin: loopVin,
    dropped,
    caps: loopVin && !loopPick ? [`The search loop's pick broke the ${hardLimitLabel(dropped.find((d) => d.vin === loopVin)?.reason ?? "")}; no car was published in its place.`] : [],
    priceRisk: null,
    eligible,
    proofRecords: [],
    rawResponse: null,
    comps: compsReport,
    ...extra,
  });
  // An empty pool is a recorded fact, not a code judgment and not a fallback decision.
  const fact = (why: string, extra: Partial<ResaleDecision> = {}): ResaleDecision => ({
    decidedBy: "fact",
    fallbackReason: null,
    graphId: input.graphId,
    graphRunId: null,
    pickVin: null,
    action: "pass",
    confidence: input.agent.verdict.confidence,
    why,
    loopPickVin: loopVin,
    dropped,
    caps: [],
    priceRisk: null,
    eligible,
    proofRecords: [],
    rawResponse: null,
    comps: compsReport,
    ...extra,
  });
  const hardScreen = screenHardLimits(input.agent.listingsByVin.values(), input.ctx);
  const inventoryDrops = hardScreen.dropped.filter((d) => input.agent.listingsByVin.get(d.vin)?.marketBand !== "comps");
  const poolCounts = () =>
    searchCountsFrom({
      journal: input.agent.journal ?? [],
      passedLimits: hardScreen.passed,
      dropped: inventoryDrops,
      found: hardScreen.inventory,
      comparisonBand: hardScreen.comps,
    });
  const emptyPoolFact = (pickingChoseNone: boolean, lookedAt: number = hardScreen.passed, graphNote: string | null = null) => {
    const counts = poolCounts();
    const seen = searchCountsLine(counts);
    // comparisonBand is already in searchCountsLine; do not append a second comps sentence.
    if (pickingChoseNone) {
      const why = graphNote ? ` Its own reason: "${graphNote.replace(/\s+/g, " ").replace(/[.]$/, "")}".` : "";
      return `${seen} The triage graph kept no cars, so the screen graph and the final review were not run.${why}`;
    }
    return seen;
  };

  // Deal Radar only: the watch's explicit alert threshold, so a recurring watch spends no graph call when no new car
  // can alert. Flip and Find never pass it: there the profit target is SERV's to weigh after the P&L (Flip 15).
  const minProfit = input.minProfitToDecideUsd;
  if (eligible.length > 0 && minProfit != null && !eligible.some((r) => r.profitMidUsd != null && r.profitMidUsd >= minProfit)) {
    return fallback(`${RESALE_TARGET_MISS_PREFIX} ${usd(minProfit)}`);
  }
  if (!input.graphId) return fallback("no resale decide graph is configured");
  if (!input.servKey?.trim()) return fallback("no SERV key is configured");
  if (eligible.length === 0) {
    const triage = triageOutcomeFromJournal(input.agent.journal ?? []);
    const pickingChoseNone =
      triage.ran && triage.received > 0 && Boolean(input.candidateVins) && input.candidateVins!.size === 0;
    return fact(emptyPoolFact(pickingChoseNone, triage.received, triage.note));
  }
  const resume = input.review?.resume ?? null;
  const pausable = input.reviewAll === true && input.review?.pausable === true;
  const timeoutMs = resaleGraphTimeoutMs(remainingMs);
  if (timeoutMs < RESALE_GRAPH_MIN_MS) {
    if (pausable && (resume?.requests ?? 0) < RESALE_REVIEW_MAX_REQUESTS) {
      // Not enough time left after preparing the cars: the review starts (or continues) on a fresh request.
      return {
        ...fallback("the review continues on the next request"),
        pendingReview: resume
          ? { ...resume, requests: resume.requests + 1 }
          : { v: 1, requests: 1, knockout: null, sellerText: [], sellerStats: null, asked: [], lateDropped: [], compsReport, screen: null },
      };
    }
    return fallback("not enough time left in this request");
  }

  // The review shortlist is only cars with a positive expected profit. Eligible stays the full
  // hard-limit-passing set so the page can still show a loss-making car honestly.
  if (eligible.length > 0 && eligible.every(isKnownExpectedLoss)) {
    return fact(RESALE_NO_PROFIT_FACT);
  }
  // The review shortlist excludes known expected losses; judgement among the rest stays with the graph.
  let peers = shortlistInAgentOrder(eligible.filter((r) => !isKnownExpectedLoss(r)), input.agent.verdict.picks);
  // Seller text for the cars the graph will see (at most five). A page that does not answer leaves that car
  // "not checked"; it never blocks the run. Facts learned here (a title brand the seller states) go through the
  // same hard limits as every other fact BEFORE the graph sees the shortlist: a car that now breaks a limit is set
  // aside and the shortlist is refilled from the eligible cars in the same order, so the graph only ever chooses
  // among cars that may be published.
  const sellerText = new Map<string, SellerTextResult>(resume?.sellerText ?? []);
  let sellerStats: SellerTextStats | null = resume?.sellerStats ?? null;
  const asked = new Set<string>(resume?.asked ?? []);
  const lateDropped: Array<{ vin: string; reason: string }> = [...(resume?.lateDropped ?? [])];
  // The trail reports the comps step of the request that fetched them (later requests read the same cache).
  if (resume?.compsReport) compsReport = resume.compsReport;
  // A title brand the seller states (the model's reading, quoted) rides on the car so the hard limits see it.
  const withBrand = (r: ResaleCandidatePnl): ResaleCandidatePnl => {
    const brand = brandedTitleFromClaims(sellerText.get(r.vin.toUpperCase()));
    return brand && !r.listing.titleBrand ? { ...r, listing: { ...r.listing, titleBrand: brand } } : r;
  };
  // The full review reads the seller page of every car it will review (in parallel batches), so every round sees the
  // same kind of evidence and a late fact sets a car aside before any round, not after.
  const readSellerPages = async (rows: readonly ResaleCandidatePnl[]) => {
    const toRead = rows.filter((r) => !asked.has(r.vin.toUpperCase()));
    if (!input.sellerText || !toRead.length) return;
    for (const r of toRead) asked.add(r.vin.toUpperCase());
    progress(`Reading ${toRead.length} seller page${toRead.length === 1 ? "" : "s"}…`);
    const batches: ResaleCandidatePnl[][] = [];
    for (let i = 0; i < toRead.length; i += SELLER_TEXT_MAX_CARS) batches.push(toRead.slice(i, i + SELLER_TEXT_MAX_CARS));
    const startedAt = Date.now();
    const reads = await Promise.all(
      batches.map((batch) =>
        input.sellerText!(
          batch.map((r) => ({ key: r.vin.toUpperCase(), vdp: r.listing.vdp, context: sellerClaimContext({ ...r.listing }) })),
        ).catch((error: unknown) => {
          console.error(`[resale_decide] seller text: ${error instanceof Error ? error.message : "failed"}`);
          return null;
        }),
      ),
    );
    for (const enriched of reads) {
      if (!enriched) continue;
      for (const [k, v] of enriched.byKey) sellerText.set(k, v);
      sellerStats = mergeSellerTextStats(sellerStats, enriched.stats ?? null);
    }
    console.info(`[resale_decide] seller_pages asked=${toRead.length} batches=${batches.length} elapsed_ms=${Date.now() - startedAt}`);
    const readNow = toRead.filter((r) => sellerText.has(r.vin.toUpperCase())).length;
    progressDone(`Seller pages read: ${readNow} of ${toRead.length}.`);
  };
  // Facts learned on an earlier request of the same review still apply.
  if (lateDropped.length) {
    const out = new Set(lateDropped.map((d) => d.vin));
    for (const d of lateDropped) if (!dropped.some((x) => x.vin === d.vin)) dropped.push(d);
    eligible = eligible.filter((r) => !out.has(r.vin.toUpperCase()));
  }
  eligible = eligible.map(withBrand);
  peers = shortlistInAgentOrder(eligible.filter((r) => !isKnownExpectedLoss(r)), input.agent.verdict.picks);
  // Deal Radar (one round of five): read the five cars' seller pages before the round. The full review reads them
  // only for the cars still in the running, before each later round and the final (see prepareEntrants below).
  for (let round = 0; round < SELLER_TEXT_MAX_ROUNDS && !input.reviewAll; round += 1) {
    await readSellerPages(peers.slice(0, RESALE_GRAPH_MAX_CARS));
    eligible = eligible.map(withBrand);
    const late = eligible
      .map((r) => ({ vin: r.vin.toUpperCase(), reason: resaleCandidateRejection(r, input.ctx) }))
      .filter((d): d is { vin: string; reason: string } => Boolean(d.reason));
    if (late.length) {
      const out = new Set(late.map((d) => d.vin));
      dropped.push(...late);
      eligible = eligible.filter((r) => !out.has(r.vin.toUpperCase()));
    }
    peers = shortlistInAgentOrder(eligible.filter((r) => !isKnownExpectedLoss(r)), input.agent.verdict.picks);
    if (!late.length) break;
  }
  eligibleByVin = new Map(eligible.map((r) => [r.vin.toUpperCase(), r] as const));
  if (loopPick && !eligibleByVin.has(loopPick.vin.toUpperCase())) loopPick = null;
  if (eligible.length === 0) {
    const triage = triageOutcomeFromJournal(input.agent.journal ?? []);
    const pickingChoseNone =
      triage.ran && triage.received > 0 && Boolean(input.candidateVins) && input.candidateVins!.size === 0;
    return fact(emptyPoolFact(pickingChoseNone, triage.received, triage.note), { sellerStats });
  }
  if (eligible.every(isKnownExpectedLoss)) {
    return fact(RESALE_NO_PROFIT_FACT, { sellerStats });
  }
  const graphModel = `graph:${input.graphId}`;
  const allDossiers = new Map<string, CarDossier>();
  const expectV4 = isDecideGraphV4(input.graphId);
  const graphId = input.graphId!;
  const servKey = input.servKey!;
  const proof = (
    status: "ok" | "failed",
    detail: string | null,
    run: GraphRunResult | null,
    verdict: string | null,
    permitted: readonly string[],
  ) =>
    buildDecisionProofRecord({
      purpose: RESALE_GRAPH_DECIDE_PROFILE,
      rubricId: RESALE_JUDGE_RUBRIC_ID,
      status,
      recordedAt,
      responseId: run?.meta.runId ?? null,
      model: graphModel,
      inputs: { permitted: [...permitted], loopPickVin: loopVin, dropped },
      verdict,
      detail,
      rawResponse: run && run.ok ? run.text : null,
      graph: run ? { graphId, runId: run.meta.runId, steps: run.meta.steps } : undefined,
    });

  /**
   * One call of the decide graph on at most five cars. The answer passes the same checks in every round: the pick
   * must be one of this round's permitted, eligible cars (an unknown id is rejected, never replaced), it must still
   * meet the hard limits, and the action and confidence must be valid.
   */
  const runRound = async (rows: readonly ResaleCandidatePnl[], timeoutMs: number, corrections?: readonly string[]) => {
    const roundRows = rows.slice(0, RESALE_GRAPH_MAX_CARS);
    const loopInRound = loopPick && roundRows.some((r) => r.vin.toUpperCase() === loopPick!.vin.toUpperCase());
    const prepared = buildResaleDecideGraphInput({
      v4: expectV4,
      sellerText,
      rows: roundRows,
      ctx: input.ctx,
      targetProfitUsd: input.targetProfitUsd,
      loopPickVin: loopInRound ? loopPick!.vin : null,
      shopperWords: input.shopperWords ?? null,
      corrections,
    });
    const permitted = prepared.input.permitted_car_keys;
    for (const d of prepared.dossiers) allDossiers.set(d.key, d);
    const failed = (reason: string, run: GraphRunResult | null) =>
      ({ ok: false as const, reason, run, prepared, rows: roundRows, proof: proof("failed", reason, run, null, permitted) });
    if (prepared.errors.length) return failed("the graph input failed its schema check", null);
    const own = resaleDecideInstructionsPayload(graphId, prepared.input);
    if (own.errors.length) return failed("the graph input failed its schema check", null);
    const run = await (input.runGraph ?? runServGraph)({
      graphId,
      instructions: JSON.stringify(own.payload),
      deps: { fetch: input.fetchImpl, apiKey: servKey, baseUrl: input.servBaseUrl, timeoutMs },
    });
    if (!run.ok) return failed(graphFailureReason(run, timeoutMs), run);
    const labels = new Map(
      roundRows.map((r) => [
        r.vin.toUpperCase(),
        graphCarLabel({ year: r.listing.year, make: r.listing.make, model: r.listing.model, priceUsd: r.askingUsd, miles: r.listing.miles }),
      ] as const),
    );
    const mentionCars = roundRows.map((r) => ({
      key: r.vin.toUpperCase(),
      year: r.listing.year,
      make: r.listing.make,
      model: r.listing.model,
      priceUsd: r.askingUsd,
      miles: r.listing.miles,
    }));
    const parsed = resolveFindDecideGraphSlots(parseFindDecideGraphOutput(run.text), prepared.slotToKey, labels, mentionCars);
    if (!parsed) return failed("the graph answer could not be read", run);
    const decide = parsed.decide as { pickKey?: string; action?: string; confidence?: string; confidenceWhy?: string };
    const pickVin = String(decide.pickKey ?? "").trim().toUpperCase();
    const action = GRAPH_ACTION[String(decide.action ?? "").trim().toLowerCase()];
    const confidence = (["high", "medium", "low"] as const).find((c) => c === String(decide.confidence ?? "").toLowerCase());
    // Gate 2 — graph output: the pick must be a permitted, eligible car. Never swapped.
    if (!permitted.includes(pickVin) || !eligibleByVin.has(pickVin)) return failed("the graph's pick was not one of the permitted cars", run);
    const recheck = resaleCandidateRejection(eligibleByVin.get(pickVin)!, input.ctx);
    if (recheck) return failed(`the graph's pick breaks the ${hardLimitLabel(recheck)}`, run);
    if (!action || !confidence) return failed("the graph answer had no valid action or confidence", run);
    const mentions = carMentions(mentionCars);
    // What the graph wrote this round, kept as written: its reason for the choice and its own ranking lines.
    const rankingRead = readGraphRanking({ text: run.text, slotToKey: prepared.slotToKey, permittedKeys: permitted, labelByKey: mentions, pickKey: pickVin });
    const written: GraphRoundWritten = {
      why: typeof decide.confidenceWhy === "string" && decide.confidenceWhy.trim() ? decide.confidenceWhy.trim() : null,
      ranking: rankingRead?.ok ? rankingRead.entries : null,
    };
    return {
      ok: true as const,
      run,
      prepared,
      rows: roundRows,
      pickVin,
      action,
      confidence,
      decide,
      mentions,
      written,
      proof: proof("ok", null, run, action, permitted),
    };
  };

  // Which cars the graph reviews, and in how many rounds (graph-review-plan.ts): five or fewer, one round as before;
  // more, when the caller asks for the full review, a knockout in as many rounds as the cars need and the time left
  // allows, each failed round retried once when the time left still covers it.
  const elapsed = () => Date.now() - startedAtMs;
  const left = () => input.remainingMs - elapsed();
  const roundProofs: DecisionProofRecord[] = [];
  type RoundResult = Awaited<ReturnType<typeof runRound>>;
  let roundNo = 0;
  // Seller pages only for the cars still in the running, then the same hard limits on what they said.
  const prepareRows = async (rows: readonly ResaleCandidatePnl[]) => {
    await readSellerPages(rows);
    const kept: ResaleCandidatePnl[] = [];
    const setAside: Array<{ key: string; reason: string; car: string; fact: string | null; source: string | null }> = [];
    for (const row of rows) {
      const r = withBrand(row);
      const reason = resaleCandidateRejection(r, input.ctx);
      if (!reason) {
        kept.push(r);
        continue;
      }
      const vin = r.vin.toUpperCase();
      setAside.push({ key: vin, reason: hardLimitLabel(reason), car: rowTitle(r), ...lateFact(row, r, sellerText.get(vin) ?? null) });
      if (!lateDropped.some((d) => d.vin === vin)) lateDropped.push({ vin, reason });
      if (!dropped.some((d) => d.vin === vin)) dropped.push({ vin, reason });
    }
    const out = new Set(setAside.map((x) => x.key));
    eligible = eligible.filter((r) => !out.has(r.vin.toUpperCase())).map(withBrand);
    eligibleByVin = new Map(eligible.map((r) => [r.vin.toUpperCase(), r] as const));
    if (loopPick && !eligibleByVin.has(loopPick.vin.toUpperCase())) loopPick = null;
    return { kept, setAside };
  };
  const pendingProgress = (knockout: KnockoutProgress | null, requests: number): ResaleReviewProgress => ({
    v: 1,
    requests,
    knockout,
    sellerText: [...sellerText],
    sellerStats,
    asked: [...asked],
    lateDropped,
    compsReport,
    screen,
    eligibleCount: eligible.length,
  });

  // Screening (live Flip 10, owner t755u): with more cars than one graph call takes, the screening model reads EVERY
  // eligible car in one call and chooses the shortlist itself, with a reason for each. Only the shortlist gets the
  // slow facts (seller pages), and the decide graph makes the final decision on it. The call starts only with its
  // full time; otherwise it runs at the start of the next request. A failed screen falls back to the graph's own
  // knockout over every eligible car, and the review note says why.
  let screen: ResaleScreenOutcome | null = resume?.screen ?? null;
  const screenSetAside: Array<{ key: string; reason: string; stage: SetAsideStage }> = [];
  if (input.reviewAll && input.runScreen !== null && eligible.length > RESALE_GRAPH_MAX_CARS && !screen && !resume?.knockout) {
    const requests = (resume?.requests ?? 0) + 1;
    if (left() - RESALE_GRAPH_SAFETY_MS < RESALE_SCREEN_TIMEOUT_MS && pausable && requests < RESALE_REVIEW_MAX_REQUESTS) {
      console.info(`[resale_decide] screen_deferred request=${requests} left_ms=${left()}`);
      return { ...fallback("the review continues on the next request"), pendingReview: pendingProgress(null, requests) };
    }
    const screenTimeout = Math.min(RESALE_SCREEN_TIMEOUT_MS, Math.max(0, left() - RESALE_GRAPH_SAFETY_MS));
    progress(`Screening ${eligible.length} eligible car${eligible.length === 1 ? "" : "s"}…`);
    const reviewVins = eligible.map((row) => row.vin.trim().toUpperCase()).filter(Boolean);
    const checksByVin =
      input.triageChecks && Object.keys(input.triageChecks).length > 0
        ? input.triageChecks
        : Object.fromEntries(reviewVins.map((vin) => [vin, [] as string[]]));
    let screenEvidence: { rows: readonly unknown[]; note: string } | undefined;
    if (input.checkToolDeps) {
      const ran = await runRequestedChecks({
        checksByVin,
        listings: input.agent.listingsByVin,
        shopperFacts: {
          budgetUsd: input.searchInput.budgetUsd ?? null,
          zip: input.searchInput.zip ?? null,
          radiusMi: input.searchInput.distanceMiles ?? null,
        },
        toolDeps: input.checkToolDeps,
      });
      screenEvidence = { rows: ran.evidence, note: ran.note };
      console.info(
        `[serv_graph] triage_checks product=resale named=${ran.named} evidence=${ran.evidence.length} cars=${reviewVins.length}`,
      );
    } else {
      const named = Object.values(checksByVin).reduce((n, list) => n + (list as string[]).length, 0);
      screenEvidence = {
        rows: [],
        note: named
          ? "The triage graph named checks, but this path had no tool runner, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself."
          : "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.",
      };
    }
    screen = await runResaleScreen({
      rows: eligible,
      shopperWords: input.shopperWords ?? null,
      servKey,
      servBaseUrl: input.servBaseUrl,
      fetchImpl: input.fetchImpl,
      timeoutMs: screenTimeout,
      run: input.runScreen ?? undefined,
      evidence: screenEvidence,
      brief: {
        reseller_words: input.shopperWords ?? null,
        budget_usd: input.searchInput.budgetUsd ?? null,
        zip: input.searchInput.zip ?? null,
        radius_mi: input.searchInput.distanceMiles ?? null,
        profit_target_usd: input.targetProfitUsd ?? input.searchInput.targetProfitUsd ?? null,
        as_is: input.searchInput.asIs === true,
        repair_ability: input.searchInput.repairAbility ?? null,
        sell_within_days: input.searchInput.sellWithinDays ?? null,
      },
    });
    console.info(
      `[resale_decide] screen ok=${screen.ok} read=${screen.read} eligible=${screen.eligible} ms=${screen.durationMs} timeout_ms=${screenTimeout}` +
        (screen.ok ? ` shortlist=${screen.shortlist.length} ignored=${screen.ignoredKeys.length}` : ` reason=${JSON.stringify(screen.reason)}`) +
        ` response=${screen.responseId ?? "none"}`,
    );
  }
  if (screen) {
    progressDone(
      resaleScreenTargetMiss(screen)
        ? `Screening done: nothing meets the confirmed profit target (${screen.droppedForTarget.length} shortlisted car${screen.droppedForTarget.length === 1 ? "" : "s"} dropped).`
        : screen.ok
        ? `Screening done: ${screen.shortlist.length} of ${screen.read} cars shortlisted for the review graph.`
        : `Screening did not answer; the review graph compares every eligible car.`,
    );
  }
  if (resaleScreenTargetMiss(screen)) {
    // Confirmed profit target is a hard limit: code drops the shortlist, and does not pick or review in its place.
    return fact(resaleScreenNote(screen), {
      review: {
        reviewed: 0,
        eligible: eligible.length,
        groups: 0,
        levels: 0,
        finalists: 0,
        beyondCap: 0,
        timeLimited: false,
        rounds: [],
        screen,
        note: resaleScreenNote(screen),
        setAside: screen.droppedForTarget.map((d) => ({
          key: d.key,
          reason: d.line,
          car: (eligibleByVin.get(d.key) ? rowTitle(eligibleByVin.get(d.key)!) : d.key),
          fact: `known high-end profit at the asking price is ${usd(d.profitHighUsd)}`,
          source: "computed profit range",
          stage: "after_shortlist" as const,
        })),
      },
    });
  }
  if (screen?.ok) {
    const shortRows = screen.shortlist.map((s) => eligibleByVin.get(s.key)).filter((r): r is ResaleCandidatePnl => Boolean(r));
    const prepared = await prepareRows(shortRows);
    screenSetAside.push(...prepared.setAside.map((x) => ({ ...x, stage: "after_shortlist" as const })));
    screenSetAside.push(
      ...screen.droppedForTarget.map((d) => ({
        key: d.key,
        reason: d.line,
        car: (eligibleByVin.get(d.key) ? rowTitle(eligibleByVin.get(d.key)!) : d.key),
        fact: `known high-end profit at the asking price is ${usd(d.profitHighUsd)}`,
        source: "computed profit range",
        stage: "after_shortlist" as const,
      })),
    );
    // A shortlisted car whose computed profit is a known loss never reaches the review graph (the Flip hard limit).
    // It is named here with the figure, so every shortlisted car is either reviewed or listed as set aside.
    screenSetAside.push(
      ...prepared.kept.filter(isKnownExpectedLoss).map((r) => ({
        key: r.vin.toUpperCase(),
        reason: "its expected profit after costs is not above zero, which breaks the Flip hard limit",
        car: rowTitle(r),
        fact: `the middle profit estimate at the asking price is ${usd(expectedProfitMid(r))}`,
        source: "computed profit range",
        stage: "after_shortlist" as const,
      })),
    );
    peers = prepared.kept.filter((r) => !isKnownExpectedLoss(r));
    if (!peers.length) {
      // Every shortlisted car broke a hard limit once its seller page was read: the graph reviews every remaining car.
      peers = shortlistInAgentOrder(eligible.filter((r) => !isKnownExpectedLoss(r)), input.agent.verdict.picks);
    }
  }
  const knock = await runGraphKnockout<ResaleCandidatePnl, RoundResult>({
    rows: peers,
    keyOf: (r) => r.vin.toUpperCase(),
    runRound: async (rows, timeoutMs) => {
      // Rounds of a level run in parallel: take this call's number before awaiting, never read the shared counter after.
      const n = ++roundNo;
      const startedAt = Date.now();
      progress(`Review graph round ${n} started (${rows.length} car${rows.length === 1 ? "" : "s"}).`);
      const res = await runRound(rows, timeoutMs);
      roundProofs.push(res.proof);
      console.info(
        `[resale_decide] graph_round n=${n} cars=${rows.length} timeout_ms=${timeoutMs} elapsed_ms=${Date.now() - startedAt} ok=${res.ok}` +
          (res.ok ? "" : ` class=${res.run && !res.run.ok ? res.run.transportErrorClass : "answer"} status=${res.run?.meta.httpStatus ?? "none"} reason=${JSON.stringify(res.reason)}`) +
          ` run=${res.run?.meta.runId ?? "none"}`,
      );
      return {
        ok: res.ok,
        pickKey: res.ok ? res.pickVin : null,
        reason: res.ok ? null : res.reason,
        responseId: res.run?.meta.runId ?? null,
        retryable: res.ok || res.run !== null,
        result: res,
        written: res.ok ? res.written : null,
      };
    },
    timeLeftMs: left,
    safetyMs: RESALE_GRAPH_SAFETY_MS,
    minRoundMs: RESALE_GROUP_ROUND_MIN_MS,
    maxRoundMs: RESALE_GRAPH_MAX_MS,
    reviewAll: input.reviewAll === true,
    pausable: pausable ? { concurrency: RESALE_GRAPH_CONCURRENCY, prepareMs: RESALE_SELLER_PAGES_RESERVE_MS } : null,
    resume: resume?.knockout ?? null,
    prepareEntrants: input.reviewAll ? prepareRows : undefined,
  });
  if (knock.pending) {
    const requests = (resume?.requests ?? 0) + 1;
    const progress = pendingProgress(knock.pending, requests);
    console.info(`[resale_decide] review_pending request=${requests} level=${knock.pending.level} groups_done=${knock.pending.outcomes.filter((o) => o?.done).length}/${knock.pending.groups.length} rounds=${knock.pending.rounds.length}`);
    if (requests < RESALE_REVIEW_MAX_REQUESTS) {
      return { ...fallback("the review continues on the next request"), pendingReview: progress };
    }
  }
  const screened = Boolean(screen?.ok && peers.length && peers.every((r) => screen!.ok && screen!.shortlist.some((s) => s.key === r.vin.toUpperCase())));
  const coverage: GraphReviewCoverage = {
    ...knock.coverage,
    ...(screened && screen?.ok ? { shortlistOf: screen.read, shortlisted: screen.shortlist.length + (screen.droppedForTarget?.length ?? 0) } : {}),
    setAside: [...screenSetAside, ...(knock.coverage.setAside ?? [])],
  };
  const review = {
    ...coverage,
    screen,
    note: [screen ? resaleScreenNote(screen) : null, screen && !screened ? "The review graph compared every eligible car instead." : null, graphReviewNote(coverage)]
      .filter(Boolean)
      .join(" "),
  };
  const dossiers = [...allDossiers.values()];
  if (!knock.final) {
    const failedRes = knock.lastFailure?.result ?? null;
    const multi = knock.coverage.rounds.some((r) => r.kind === "group");
    const reason = knock.pending
      ? `the review did not finish within ${RESALE_REVIEW_MAX_REQUESTS} requests`
      : !multi
      ? (failedRes && !failedRes.ok ? failedRes.reason : "the graph did not answer")
      : knock.coverage.rounds.some((r) => r.kind === "final")
        ? `the final round failed: ${failedRes && !failedRes.ok ? failedRes.reason : "the graph did not answer"}`
        : "no group round of the review graph returned a usable answer";
    return fallback(reason, {
      graphRunId: failedRes?.run?.meta.runId ?? null,
      graphResponseId: failedRes?.run?.meta.responseId ?? null,
      rawResponse: failedRes?.run && failedRes.run.ok ? failedRes.run.text : null,
      proofRecords: roundProofs,
      dossiers,
      sellerStats,
      review,
    });
  }
  let final = knock.final.result;
  if (!final.ok) throw new Error("unreachable: knockout final is ok");
  // Every dollar figure the graph quotes is checked against the computed figures (live Flip 14). A mismatch gets one
  // more graph call with the mismatch pointed out when the time left covers a full round; whatever remains is shown
  // next to the text with both numbers. The graph's text is never rewritten.
  let numberChecks = graphNumberChecks(final, moneyFacts, runMoney);
  let numberRetry: "none" | "used" | "failed" = "none";
  if (numberChecks.length && resaleGraphTimeoutMs(left()) >= RESALE_GROUP_ROUND_MIN_MS) {
    const n = ++roundNo;
    const t0 = Date.now();
    const timeout = resaleGraphTimeoutMs(left());
    const again = await runRound(final.rows, timeout, [
      `A previous answer for these cars quoted figures that do not match the input. ${numberChecks.map((c) => c.line).join(" ")} Decide again from the input and copy every figure with its label.`,
    ]);
    roundProofs.push(again.proof);
    console.info(`[resale_decide] graph_number_retry n=${n} mismatches=${numberChecks.length} timeout_ms=${timeout} elapsed_ms=${Date.now() - t0} ok=${again.ok} run=${again.run?.meta.runId ?? "none"}`);
    if (again.ok) {
      final = again;
      numberChecks = graphNumberChecks(again, moneyFacts, runMoney);
      numberRetry = "used";
    } else numberRetry = "failed";
  }
  // An offer the graph gave in an unusable form, or that contradicts its own action (negotiate at or above the ask),
  // is invalid output: it gets one more call with the reason; if still invalid, no offer is shown (never a number from code).
  if ((final.action === "negotiate" || final.action === "buy") && resaleGraphTimeoutMs(left()) >= RESALE_GROUP_ROUND_MIN_MS) {
    const askNow = eligibleByVin.get(final.pickVin)?.askingUsd ?? null;
    const first = validateGraphOffer(readGraphOffer(final.run.text), { askUsd: askNow, maxBuyUsd: input.ctx.budgetUsd ?? null, belowAsk: final.action === "negotiate" });
    if (!first.ok && first.retry) {
      const n = ++roundNo;
      const t0 = Date.now();
      const timeout = resaleGraphTimeoutMs(left());
      const again = await runRound(final.rows, timeout, [
        `A previous answer's offer was unusable: ${first.reason}. Give the offer as exactly one of the allowed offer options (${GRAPH_OFFER_OPTION_IDS.join(", ")}); for negotiate it must be a step below the asking price. Decide again from the input.`,
      ]);
      roundProofs.push(again.proof);
      console.info(`[resale_decide] graph_offer_retry n=${n} timeout_ms=${timeout} elapsed_ms=${Date.now() - t0} ok=${again.ok} run=${again.run?.meta.runId ?? "none"}`);
      if (again.ok) {
        final = again;
        numberChecks = graphNumberChecks(again, moneyFacts, runMoney);
      }
    }
  }
  const screenChecks = screen?.ok
    ? screen.shortlist.flatMap((p) => {
        const where = `the screening model's reason for the ${moneyFacts.find((f) => f.key === p.key.toUpperCase())?.car ?? p.key}`;
        return checkProseMoney(p.reason, moneyFacts, p.key, runMoney).map((m) => ({ where, key: p.key.toUpperCase(), line: moneyMismatchLine(where, m), mismatch: m }));
      })
    : [];
  const allChecks = [...screenChecks, ...numberChecks];
  const reviewOut = {
    ...review,
    ...(allChecks.length || numberRetry !== "none"
      ? {
          numberChecks: {
            retry: numberRetry,
            lines: allChecks.map((c) => ({ key: c.key, where: c.where, line: c.line, amountUsd: c.mismatch.amountUsd, meaning: "unmatched", computed: [] })),
          },
        }
      : {}),
  };
  const { run, prepared, pickVin, action, confidence, decide, mentions } = final;
  const pickRow = eligibleByVin.get(pickVin)!;

  // v4: the graph's own ranking of the cars and its example offer. Both are checked against the input; a bad
  // ranking falls back to the search agent's order and a bad offer to the profit math's example, each said so.
  const rankingRead = readGraphRanking({ text: run.text, slotToKey: prepared.slotToKey, permittedKeys: prepared.input.permitted_car_keys, labelByKey: mentions, pickKey: pickVin });
  const graphRanking = rankingRead?.ok ? rankingRead.entries : null;
  const rankingNote = rankingRead?.ok
    ? rankingNoteFor(rankingRead.entries.length, prepared.input.permitted_car_keys.length)
    : rankingRead && !rankingRead.ok
      ? `The review graph's ranking was not used (${rankingRead.reason}); the other cars are in the search agent's order.`
      : expectV4
        ? "The review graph gave no ranking; the other cars are in the search agent's order."
        : "The other cars are in the search agent's order (this review graph does not rank them).";
  let graphOffer: ResaleDecision["graphOffer"] = null;
  let offerNote: string | null = null;
  if (action === "buy" || action === "negotiate") {
    const raw = readGraphOffer(run.text);
    if (raw || expectV4) {
      const checked = validateGraphOffer(raw, { askUsd: pickRow.askingUsd, maxBuyUsd: input.ctx.budgetUsd ?? null, belowAsk: action === "negotiate" });
      if (checked.ok)
        graphOffer = {
          usd: checked.usd,
          reason: checked.reason ? resaleReasonWording(nameGraphSlots(checked.reason, prepared.slotToKey, mentions)) : null,
          percentUnder: raw?.percentUnder ?? null,
        };
      else {
        // The technical reason stays in the log; the page says only that no usable offer was given.
        console.info(`[resale_decide] offer_not_used reason=${JSON.stringify(checked.reason)}`);
        offerNote = "The review graph did not give a usable example offer, so none is shown.";
      }
    }
  }
  // Finalists right after the decision's own ranking on the page; every other car keeps the search agent's order.
  const finalKeys = new Set(final.rows.map((r) => r.vin.toUpperCase()));
  const ordered = [...eligible.filter((r) => finalKeys.has(r.vin.toUpperCase())), ...eligible.filter((r) => !finalKeys.has(r.vin.toUpperCase()))];

  return {
    graphRanking,
    rankingNote,
    graphOffer,
    offerNote,
    decidedBy: "graph",
    fallbackReason: null,
    graphId: input.graphId,
    graphRunId: run.meta.runId,
    graphResponseId: run.meta.responseId ?? null,
    pickVin: action === "pass" ? null : pickVin,
    action,
    confidence,
    why: resaleReasonWording((decide.confidenceWhy ?? "").trim()) || "The review graph chose this car.",
    loopPickVin: loopVin,
    dropped,
    caps: [],
    priceRisk: null,
    eligible: ordered,
    proofRecords: roundProofs,
    rawResponse: run.text,
    comps: compsReport,
    sellerStats,
    dossiers: [...allDossiers.values()],
    review: reviewOut,
  };
}

/**
 * A failed graph call in plain words, with what the call returned: the class, HTTP status, time taken and SERV's own
 * error text, so the trail says exactly why a round has no answer.
 */
export function graphFailureReason(run: Extract<GraphRunResult, { ok: false }>, timeoutMs: number): string {
  const secs = (ms: number | null | undefined) => (typeof ms === "number" && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "unknown time");
  if (run.transportErrorClass === "timeout") {
    return typeof run.meta.durationMs === "number"
      ? `the graph timed out after ${secs(run.meta.durationMs)} (limit ${secs(timeoutMs)})`
      : `the graph timed out (limit ${secs(timeoutMs)})`;
  }
  const what: Record<string, string> = {
    http_4xx: "SERV rejected the call",
    http_5xx: "SERV returned a server error",
    empty: "the graph returned no text",
    tool_call: "the graph paused for a tool call",
  };
  const detail = [run.meta.httpStatus ? `HTTP ${run.meta.httpStatus}` : null, `after ${secs(run.meta.durationMs)}`].filter(Boolean).join(", ");
  const said = run.error?.replace(/\s+/g, " ").trim().slice(0, 160);
  return `${what[run.transportErrorClass ?? ""] ?? "the graph did not answer"} (${detail}${said ? `: ${said}` : ""})`;
}

/** The example offer the page shows for the pick: the graph's when it validated, else "not given" with the reason. */
function publishedOffer(decision: ResaleDecision, row: ResaleCandidatePnl | null): AgentVerdict["offer"] {
  if (!row || !decision.pickVin || (decision.action !== "buy" && decision.action !== "negotiate")) return null;
  if (decision.graphOffer) return { usd: decision.graphOffer.usd, reason: decision.graphOffer.reason, source: "graph", note: null };
  // No usable graph offer: no number is shown (usd 0 means "not given"; the note says why).
  return { usd: 0, reason: null, source: "code", note: decision.offerNote ?? "No example offer was given." };
}


/** Mode hard limit: a resale with known mid-profit ≤ 0 is not a resale opportunity. Unknown profit is not a known loss. */
export const RESALE_NO_PROFIT_FACT =
  "No car has a positive expected profit after costs, so no resale opportunity was published.";

export const RESALE_NO_PROFIT_CAP =
  "No car was published: expected profit after costs is not positive, so this is not a resale opportunity.";

export function expectedProfitMid(row: { profitMidUsd?: number | null; rankingProfitMidUsd?: number | null }): number | null {
  const mid = row.profitMidUsd ?? row.rankingProfitMidUsd;
  return mid != null && Number.isFinite(mid) ? mid : null;
}

export function hasPositiveExpectedProfit(row: { profitMidUsd?: number | null; rankingProfitMidUsd?: number | null }): boolean {
  const mid = expectedProfitMid(row);
  return mid != null && mid > 0;
}

export function isKnownExpectedLoss(row: { profitMidUsd?: number | null; rankingProfitMidUsd?: number | null }): boolean {
  const mid = expectedProfitMid(row);
  return mid != null && mid <= 0;
}

/** Code caps: never change the car, only lower the action. Each cap is named once. */
export function capResaleDecision(decision: ResaleDecision, nowYear?: number): ResaleDecision {
  if (!decision.pickVin) return decision;
  const row = decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin);
  // Shape check only: the chosen car must be one of the cars it was given.
  if (!row) return { ...decision, pickVin: null, action: "pass", caps: [...decision.caps, "The chosen car was not in the eligible list; no car was published."] };
  // Hard limit of the mode: a known expected loss is not a resale opportunity. Code un-publishes;
  // it never swaps in another car. Judgement among profitable cars stays with the graph.
  const warnings = [...(decision.warnings ?? [])];
  const profit = row.profitMidUsd ?? row.rankingProfitMidUsd;
  const risk = resalePriceRisk(row, nowYear);
  if (risk) warnings.push(`Price warning: ${risk.text}`);
  if (row.openParkIt || row.openParkOutside) warnings.push("An open recall says not to drive the car or to park it outside.");
  if (profit != null && profit <= 0) {
    return {
      ...decision,
      pickVin: null,
      action: "pass",
      warnings: [...warnings, `The expected profit after costs is ${usd(profit)}.`],
      priceRisk: risk,
      caps: [...decision.caps, RESALE_NO_PROFIT_CAP],
    };
  }
  if (profit == null) warnings.push("The resale value could not be estimated (fewer than 3 similar listings), so the profit is unknown.");
  return { ...decision, warnings, priceRisk: risk };
}

/** The cars the result page shows, in its order: the published car, then up to eight others. */
export function shownRows(decision: Pick<ResaleDecision, "pickVin" | "eligible"> & { review?: { screen?: ResaleScreenOutcome | null } | null }): ResaleCandidatePnl[] {
  const pick = decision.pickVin ? decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin) ?? null : null;
  const screen = decision.review?.screen;
  const keys = screen && screen.ok ? screen.shortlist.map((s) => s.key) : null;
  return [...(pick ? [pick] : []), ...alternativesToShow(decision.eligible.filter((r) => r !== pick), keys)];
}

/**
 * Where the search loop's tentative pick went (live Flip 16: "the 2013 Honda CR-V ($9,990)" stood alone, a car
 * that was not among the reviewed ones and was never explained). Read from the decision's own records only.
 */
export function loopPickNote(
  decision: Pick<ResaleDecision, "loopPickVin" | "pickVin" | "dropped" | "review">,
  label: string,
): string {
  const vin = decision.loopPickVin?.toUpperCase() ?? "";
  const head = `The search loop's tentative pick was the ${label}; it is a suggestion only.`;
  const dropped = decision.dropped.find((d) => d.vin.toUpperCase() === vin);
  if (dropped) return `${head} It breaks your ${hardLimitLabel(dropped.reason)}, so it was left out.`;
  const review = decision.review ?? null;
  const setAside = review?.setAside?.find((x) => x.key.toUpperCase() === vin);
  if (setAside) return `${head} It was set aside ${setAsideWhen(setAside.stage)}${setAside.fact ? ` (${setAside.fact}${setAside.source ? `; source: ${setAside.source}` : ""})` : ""}.`;
  const reviewed = (review?.rounds ?? []).filter((r) => r.status === "ok").flatMap((r) => r.keys);
  if (reviewed.some((k) => k.toUpperCase() === vin)) return `${head} The review graph compared it with the others and chose a different car.`;
  if (review?.screen?.ok && !review.screen.shortlist.some((x) => x.key.toUpperCase() === vin)) {
    return `${head} The screening model did not shortlist it, so the review graph did not compare it.`;
  }
  return head;
}

/** The no-branded-title limit on the result: what code could and could not check (live Flip 16). */
export function titleLimitNote(rows: readonly ResaleCandidatePnl[]): string {
  const unknown = rows.filter((r) => !r.listing.titleBrand?.trim()).length;
  const shown = rows.length;
  const base = "Your no-branded-title limit leaves out only a title brand the listing or the seller's page states; no VIN title report is run.";
  if (shown === 0) return base;
  if (unknown === 0) return `${base} Every car shown has a stated title.`;
  return `${base} The title of ${unknown === shown ? (shown === 1 ? "the car" : `all ${shown} cars`) : `${unknown} of the ${shown} cars`} shown is unknown, not clean: check it before buying.`;
}

/** What happened, in one place: a car was published or none was, and the one sentence that says why. */
export function resaleOutcome(
  decision: Pick<ResaleDecision, "pickVin" | "decidedBy" | "why" | "fallbackReason" | "eligible" | "dropped">,
  uniqueCaps: readonly string[],
  loopSummary: string | null | undefined,
  counts?: SearchCounts | null,
): { published: boolean; summary: string } {
  if (decision.pickVin) {
    return {
      published: true,
      summary: decision.decidedBy === "graph" ? decision.why : loopSummary?.trim() || decision.why,
    };
  }
  if (uniqueCaps.length) return { published: false, summary: uniqueCaps.join(" ") };
  if (decision.decidedBy === "graph" || decision.decidedBy === "fact") return { published: false, summary: decision.why };
  if (decision.eligible.length === 0) {
    // The counts say which empty it was: the provider refused, the searches returned nothing, or every car broke a limit.
    if (counts) return { published: false, summary: `${searchCountsLine(counts)} No flip was published.` };
    return {
      published: false,
      summary: decision.dropped.length
        ? "No car met the hard limits, so no flip was published."
        : "The search found no car to review, so no flip was published.",
    };
  }
  return { published: false, summary: `No flip was published: ${decision.fallbackReason ?? "the review graph did not decide"}.` };
}

/**
 * The one Resale publish path for chat and job: gate → decide (graph or labelled fallback) →
 * cap → publish gate → delivery. Both `resale-chat` and `resale-job` call this, never
 * `mapResaleAgentLoopToSettle` directly.
 */
export type ResaleDecideInput = {
  agent: AgentOk;
  searchInput: ResaleSearchInput;
  brief?: ShopperBrief | null;
  graphId?: string | null;
  servKey: string | null | undefined;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  remainingMs: number;
  priorJournal?: ResaleDecisionJournal | null;
  providerQueriesUsed?: number;
  scope?: string | null;
  nowYear?: number;
  now?: Date;
  runGraph?: typeof runServGraph;
  fetchComps?: ResaleCompsFetcher;
  candidateVins?: ReadonlySet<string> | null;
  minProfitToDecideUsd?: number | null;
  attemptsByVin?: ReadonlyMap<string, number>;
  /** Required on every production path: identity comes from the VIN decode, not listing text. */
  identity: VinIdentityResolver;
  /** `undefined` = the production enricher (reads the shortlist's seller pages). `null` = do not read them. */
  sellerText?: SellerTextEnricher | null;
  /** Review every eligible car in group rounds + a final round (Flip searches). */
  reviewAll?: boolean;
  /** The screening call (tests pass a double). */
  runScreen?: ResaleScreenRunner | null;
  /** Real decision steps for the chat's status poll. */
  onProgress?: ResaleDecideProgress | null;
  /** Checks R_TRIAGE named, per review VIN. Missing or empty means no checks are run, and that is stated. */
  triageChecks?: Record<string, string[]> | null;
  /** Required to execute named checks; when omitted, named checks cannot be run and the screen is told so. */
  checkToolDeps?: FindAgentToolDeps | null;
};

/** The confirmed brief's own words (summary and stated requirements), for the graph; null when there is no brief. */
export function shopperWordsForGraph(brief: ShopperBrief | null): string | null {
  if (!brief) return null;
  const rows = (list: ReadonlyArray<{ key: string; value: string }> | undefined) =>
    (list ?? []).map((c) => `${c.key.trim()}: ${c.value.trim()}`).filter((t) => t.length > 2);
  const must = rows(brief.hardConstraints);
  const nice = rows(brief.softConstraints);
  const parts = [
    brief.summary?.trim() || null,
    must.length ? `Must have: ${must.join("; ")}.` : null,
    nice.length ? `Nice to have: ${nice.join("; ")}.` : null,
    // Judged limits and the profit target are the model's and the graph's to weigh; code never filters on them.
    judgedLimitLines(brief.limits).length ? `Weigh these yourself (code does not filter on them): ${judgedLimitLines(brief.limits).join("; ")}.` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" ").slice(0, 800) : null;
}

async function pickFromAgentLoop(input: ResaleDecideInput & { review?: { resume: ResaleReviewProgress | null; pausable: boolean } | null }) {
  const ctx = resaleEligibilityContext({ brief: input.brief ?? null, searchInput: input.searchInput });
  const graphId = input.graphId === undefined ? resaleDecideGraphId() : input.graphId;
  const decided = await decideResalePick({
    onProgress: input.onProgress ?? null,
    agent: input.agent,
    ctx,
    searchInput: input.searchInput,
    now: input.now,
    targetProfitUsd: input.searchInput.targetProfitUsd,
    graphId,
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl: input.fetchImpl,
    remainingMs: input.remainingMs,
    nowYear: input.nowYear,
    runGraph: input.runGraph,
    fetchComps: input.fetchComps,
    candidateVins: input.candidateVins,
    minProfitToDecideUsd: input.minProfitToDecideUsd,
    attemptsByVin: input.attemptsByVin,
    identity: input.identity,
    reviewAll: input.reviewAll,
    review: input.review ?? null,
    runScreen: input.runScreen,
    triageChecks: input.triageChecks,
    checkToolDeps: input.checkToolDeps,
    shopperWords: shopperWordsForGraph(input.brief ?? null),
    sellerText:
      input.sellerText === undefined
        ? productionSellerTextEnricher({ servKey: input.servKey, servBaseUrl: input.servBaseUrl })
        : input.sellerText,
  });
  return { ctx, decided };
}

/**
 * One request of the decision. With `review.pausable` the full review keeps its own budget: when its rounds do not
 * fit in this request, the step returns `pending` (save it with the parked search and call again on the next request).
 */
export async function stepResaleDecide(input: ResaleDecideInput & { review: { resume: ResaleReviewProgress | null; pausable: boolean } }) {
  const { ctx, decided } = await pickFromAgentLoop(input);
  if (decided.pendingReview) {
    const k = decided.pendingReview.knockout;
    return { pending: decided.pendingReview, note: k ? graphReviewProgressNote(k) : resaleReviewContinuationNote({ eligibleCount: decided.pendingReview.eligibleCount ?? input.agent.verdict.picks.length, screenStarted: Boolean(decided.pendingReview.screen) }), out: null } as const;
  }
  return { pending: null, note: null, out: finishResaleDecide(input, ctx, decided) } as const;
}

export async function decideResaleFromAgentLoop(input: ResaleDecideInput) {
  const { ctx, decided } = await pickFromAgentLoop(input);
  return finishResaleDecide(input, ctx, decided);
}

function finishResaleDecide(input: ResaleDecideInput, ctx: FindEligibilityContext, decided: ResaleDecision) {
  let decision = capResaleDecision(decided, input.nowYear);
  decision = { ...decision, eligible: orderByGraphRanking(decision.eligible, decision.pickVin, decision.graphRanking) };
  // Gate 3 — publish: the published car passes the same check once more.
  if (decision.pickVin) {
    const row = decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin);
    const reason = row ? resaleCandidateRejection(row, ctx) : "missing";
    if (reason) {
      decision = { ...decision, pickVin: null, action: "pass", caps: [...decision.caps, `No car was published: the chosen car breaks the ${hardLimitLabel(reason)}.`] };
    }
  }
  const loopPick = input.agent.verdict.picks.find((p) => p.vin.toUpperCase() === decision.pickVin) ?? null;
  const riskNotes = [loopPick?.riskNotes?.trim() || null, decision.priceRisk?.text ?? null].filter(Boolean).join(" ") || null;
  const publishedPick: ResaleAgentPick | null = decision.pickVin
    ? {
        vin: decision.pickVin,
        action: decision.action,
        offerUsd: decision.graphOffer && (decision.action === "buy" || decision.action === "negotiate") ? decision.graphOffer.usd : loopPick?.offerUsd ?? null,
        why: decision.why,
        riskNotes,
      }
    : null;
  // One outcome object feeds every line the shopper sees (the page header, the step's reason, the summary and the
  // pass reason). A published car is explained by the graph's reason (or the loop's, if the graph did not decide);
  // no car is explained only by the rule that stopped it, never by the loop's account of a car that was not
  // published.
  const uniqueCaps = [...new Set(decision.caps)];
  // Honest counts from the same hard-limit screen as chat: inventory passed, not triage picks or summed journal pages.
  const searchCounts = searchCountsFromHardLimits({
    journal: input.agent.journal ?? [],
    listings: input.agent.listingsByVin.values(),
    eligibility: ctx,
  });
  const outcome = resaleOutcome(decision, uniqueCaps, input.agent.verdict.summary, searchCounts);
  if (!outcome.published && decision.decidedBy !== "graph") decision = { ...decision, why: outcome.summary };
  const summary = outcome.summary;
  const decidedAgent: AgentOk = {
    ...input.agent,
    pnlByVin: new Map(decision.eligible.map((r) => [r.vin.toUpperCase(), r] as const)),
    verdict: {
      ...input.agent.verdict,
      confidence: decision.confidence,
      summary,
      picks: publishedPick ? [publishedPick] : [],
    },
  };
  const settled = mapResaleAgentLoopToSettle({
    agent: decidedAgent,
    // The loop's own step reports the loop's own pick and words, not the graph's decision (live Flip 16).
    loopOwn: { pickVin: decision.loopPickVin, summary: input.agent.verdict.summary },
    searchInput: input.searchInput,
    priorJournal: input.priorJournal,
    providerQueriesUsed: input.providerQueriesUsed,
    scope: input.scope,
  });
  const decidedLine =
    decision.decidedBy === "graph"
      ? "Decided by the review graph."
      : decision.decidedBy === "fact"
        ? decision.why
        : `Decided by fallback: ${decision.fallbackReason}.`;
  const loopLabel = (vin: string | null) => {
    const row = vin ? input.agent.pnlByVin.get(vin) : null;
    return row ? `${row.listing.year} ${row.listing.make} ${row.listing.model} (${usd(row.askingUsd)})` : vin;
  };
  const dropSummary = summarizeHardLimitDrops(
    decision.dropped,
    decision.eligible,
    input.agent.listingsByVin,
    decision.review?.setAside ?? [],
  );
  const notes: Array<{ label: string; text: string }> = [
    { label: "Decided by", text: decision.decidedBy === "graph" ? "review graph" : decision.decidedBy === "fact" ? "fact (no graph decision)" : `fallback (${decision.fallbackReason})` },
    ...(dropSummary ? [{ label: "Hard limits", text: dropSummary }] : []),
    ...(decision.decidedBy === "graph" && decision.loopPickVin && decision.loopPickVin !== decision.pickVin
      ? [{ label: "Search loop's tentative pick", text: loopPickNote(decision, loopLabel(decision.loopPickVin) ?? decision.loopPickVin) }]
      : []),
    ...(decision.review ? [{ label: "Graph review", text: decision.review.note }] : []),
    ...(decision.review?.numberChecks
      ? [{ label: "Number check", text: numberChecksTrailText(decision.review.numberChecks) }]
      : []),
    ...(decision.decidedBy === "graph" && decision.rankingNote ? [{ label: "Ranking", text: decision.rankingNote }] : []),
    ...(decision.graphOffer
      ? [{ label: "Offer", text: graphOfferTrailText(decision.graphOffer.usd, decision.graphOffer.percentUnder ?? null) }]
      : decision.offerNote
        ? [{ label: "Offer", text: decision.offerNote }]
        : []),
    { label: "Market comps", text: resaleCompsNote(decision.comps, shownRows(decision)) },
    ...(() => {
      const pickRow = decision.pickVin ? decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin) ?? null : null;
      if (!pickRow) return [];
      // At the price the card's headline uses: the graph's checked offer, otherwise the ask.
      const basis = resaleProfitBasis(pickRow, decision.graphOffer?.usd ?? null);
      return [{ label: "Profit target", text: pickRow.profitMidUsd == null ? resaleCarOutcome(pickRow).target.sentence : `${basis.label[0]!.toUpperCase()}${basis.label.slice(1)}: ${basis.target.sentence}` }];
    })(),
    ...(ctx.excludeTitleBrands ? [{ label: "Title", text: titleLimitNote(shownRows(decision)) }] : []),
    { label: "Seller pages", text: sellerPagesNote(decision.sellerStats) },
    ...uniqueCaps.map((text) => ({ label: "Safety rule", text })),
    ...(decision.warnings ?? []).map((text) => ({ label: "Check before buying", text })),
    ...(decision.eligible.length === 0 ? [{ label: "Search", text: searchCountsLine(searchCounts) }] : []),
  ];
  // Each group round of the full review is its own SERV step with its own response id (the final round is `step`).
  // Names come from the eligible rows, then from the search's own listings, so a car set aside after the screening
  // (live Flip 11: the HR-V, accident/title history on its seller page) is still named rather than "no car".
  const carTitle = (vin: string | null): string | null => {
    if (!vin) return null;
    const key = vin.toUpperCase();
    const row = decision.eligible.find((r) => r.vin.toUpperCase() === key) ?? null;
    if (row) return `${row.listing.year} ${row.listing.make} ${row.listing.model}${row.listing.trim ? ` ${row.listing.trim}` : ""} (${usd(row.askingUsd)})`;
    const l = input.agent.listingsByVin.get(key) ?? input.agent.listingsByVin.get(vin) ?? null;
    return l ? `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""}${typeof l.priceUsd === "number" ? ` (${usd(l.priceUsd)})` : ""}` : null;
  };
  const carName = (vin: string | null) => {
    const t = carTitle(vin);
    return t ? `the ${t}` : vin ? `the car ${vin}` : "no car";
  };
  const reviewRounds = decision.review?.rounds ?? [];
  const groupCount = (level: number) => reviewRounds.filter((r) => r.level === level && r.index !== null).length;
  const roundTitle = (r: (typeof reviewRounds)[number]) =>
    r.index === null ? "Review graph final round" : r.level === 1 ? `Review graph group ${r.index} of ${groupCount(1)}` : `Review graph round ${r.level} group ${r.index} of ${groupCount(r.level)}`;
  const groupSteps: AgentTrailStep[] = [];
  const screen = decision.review?.screen ?? null;
  const screenWhy = screen
    ? screen.ok
      ? [
          resaleScreenNote(screen),
          ...screen.shortlist.map((p) => `${carName(p.key)}: ${p.reason}`),
          screen.others ? `The others: ${screen.others}` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : resaleScreenNote(screen)
    : null;
  if (screen && screenWhy) {
    groupSteps.push({
      decided: resaleScreenTargetMiss(screen)
        ? `Screening: nothing meets the confirmed profit target`
        : screen.ok
          ? `Screening: shortlisted ${screen.shortlist.length} of ${screen.read} eligible cars`
          : `Screening of ${screen.read} eligible cars failed`,
      why: screenWhy,
      changed: resaleScreenTargetMiss(screen)
        ? `dropped_for_target=${screen.droppedForTarget.map((d) => d.key).join(",")}`
        : screen.ok
          ? `shortlist=${screen.shortlist.map((p) => p.key).join(",")}`
          : "not_screened",
      model: screen.model ? `serv:resale_screen:${screen.model}` : "serv:resale_screen",
      responseId: screen.responseId,
    } as AgentTrailStep);
  }
  for (const r of reviewRounds) {
    // A retried round's failed first attempt keeps its own step and response id.
    if (r.attempts > 1 && r.responseIds.length > 1) {
      groupSteps.push({
        decided: `${roundTitle(r)} (first attempt)`,
        why: `Failed: ${r.firstFailure ?? r.reason ?? "the graph did not answer"}. Retried once.`,
        changed: "retried",
        model: `graph:${decision.graphId}`,
        responseId: r.responseIds[0]!,
      } as AgentTrailStep);
    }
    // The deciding round is the final step below.
    if (r.kind !== "group") continue;
    groupSteps.push({
      decided: roundTitle(r),
      why:
        r.status === "ok"
          ? `Compared ${r.keys.length} cars and sent ${carName(r.pickKey)} to the next round.`
          : `Not reviewed: ${r.reason ?? "the graph did not answer"}${r.attempts > 1 ? " (also on the retry)" : ""}.`,
      changed: r.pickKey ? `group_pick=${r.pickKey}` : "not_reviewed",
      model: `graph:${decision.graphId}`,
      responseId: r.responseId,
    } as AgentTrailStep);
  }
  const step: AgentTrailStep = {
    decided: decidedLine,
    why: decision.why,
    changed: decision.pickVin ? `pick=${decision.pickVin}` : "pass",
    model: decision.decidedBy === "graph" ? `graph:${decision.graphId}` : null,
    responseId: decision.graphRunId,
    rawResponse: decision.rawResponse,
    notes,
  } as AgentTrailStep;
  // The graph is the final decider, not a second check: say so instead of "second check did not run".
  const loopAction = input.agent.verdict.picks.find((p) => p.action !== "pass")?.action ?? null;
  // "No car" means nothing was eligible to decide on. A graph that looked at cars and passed on all of them decided.
  const noCarToDecide = !decision.pickVin && decision.eligible.length === 0;
  // "agreed" only when the graph chose the search agent's car AND its action; otherwise say exactly what differed
  // (round 9: same car, the graph lowered Buy to Inspect first, and the status read "disagreed" with no reason).
  const sameCar = decision.pickVin === decision.loopPickVin;
  const sameAction = decision.action === loopAction;
  const actionWord = (a: string | null) => (a ? (RESALE_ACTION_WORD[a] ?? a.replace(/_/g, " ")) : "no action");
  const comparedToLoop = !decision.loopPickVin
    ? "The search agent had not picked a car."
    : sameCar && sameAction
      ? "It chose the same car and action as the search agent."
      : sameCar
        ? `It chose the same car as the search agent but changed the action from ${actionWord(loopAction)} to ${actionWord(decision.action)}.`
        : decision.pickVin
          ? "It chose a different car from the search agent's pick."
          : "It published no car; the search agent had picked one.";
  const secondPass: AgentSecondPassResult =
    decision.decidedBy === "graph"
      ? {
          status: sameCar && sameAction ? "agreed" : "disagreed",
          action: decision.action,
          objection: uniqueCaps.length
            ? `The review graph made the final decision. ${comparedToLoop} Code safety rules then limited it: ${uniqueCaps.join(" ")}`
            : `The review graph made the final decision. ${comparedToLoop}`,
          evidenceIds: decision.pickVin ? [`car:${decision.pickVin}`] : [],
          confidenceBefore: input.agent.verdict.confidence,
          confidenceAfter: decision.confidence,
          profile: RESALE_GRAPH_DECIDE_PROFILE,
          model: decision.graphId ? `graph:${decision.graphId}` : null,
          graphName: "R_DECIDE",
          responseId: decision.graphResponseId ?? decision.graphRunId,
          runId: decision.graphRunId,
          ...(noCarToDecide ? { noCar: true } : {}),
        }
      : decision.decidedBy === "fact"
        ? {
            status: "not_run",
            action: "pass",
            objection: decision.why,
            evidenceIds: [],
            confidenceBefore: input.agent.verdict.confidence,
            confidenceAfter: decision.confidence,
            profile: RESALE_GRAPH_DECIDE_PROFILE,
            responseId: null,
            noCar: true,
          }
      : {
          status: "not_run",
          action: null,
          objection: `Decided by fallback: ${decision.fallbackReason ?? "the review graph did not run"}.`,
          evidenceIds: [],
          confidenceBefore: input.agent.verdict.confidence,
          confidenceAfter: decision.confidence,
          profile: RESALE_GRAPH_DECIDE_PROFILE,
          model: decision.graphId ? `graph:${decision.graphId}` : null,
          graphName: "R_DECIDE",
          responseId: decision.graphResponseId ?? decision.graphRunId,
          runId: decision.graphRunId,
          // A fallback that published nothing says so (action pass); it never reads as "the loop's pick was published".
          ...(decision.pickVin ? {} : { action: "pass" as const }),
          ...(noCarToDecide ? { noCar: true } : {}),
        };
  const pickDossier = decision.pickVin ? decision.dossiers?.find((d) => d.key === decision.pickVin) ?? null : null;
  // The sources line says what was checked for each car shown, from that car's own evidence (VIN decode, history,
  // the comparison, the profit calculation). The loop's tool calls only count where they are for this car's VIN.
  const sourcesCheckedByVin: Record<string, EvidenceSourceRow[]> = { ...((settled.delivery.sourcesCheckedByVin ?? {}) as Record<string, EvidenceSourceRow[]>) };
  for (const row of decision.eligible) {
    const vin = row.vin.toUpperCase();
    sourcesCheckedByVin[vin] = carSourceRows({
      journalRows: sourcesCheckedByVin[vin] ?? null,
      dossier: decision.dossiers?.find((d) => d.key.toUpperCase() === vin) ?? null,
      comparison: { compCount: row.compCount, valued: row.resaleMidUsd != null },
      compsLookup: row.compsLookup ?? null,
      flipPnl: row.profitMidUsd != null,
      required: RESALE_EVIDENCE_SOURCES,
      // The row carries the loop's recall answer (withLoopRecalls): its dossier is the one truth for recalls.
      authoritative: ["recalls_complaints"],
    });
  }
  const pickSourcesLine =
    decision.pickVin && sourcesCheckedByVin[decision.pickVin.toUpperCase()]
      ? `${decision.pickVin.toUpperCase()}: ${formatSourcesCheckedLine(sourcesCheckedByVin[decision.pickVin.toUpperCase()]!)}`
      : null;
  const agentVerdict = settled.delivery.agentVerdict
    ? {
        ...settled.delivery.agentVerdict,
        // The per-source line names the published car only.
        unknowns: [
          ...settled.delivery.agentVerdict.unknowns.filter((line) => !/^[A-Z0-9]{11,17}: Sources:/.test(line)),
          ...(pickSourcesLine ? [pickSourcesLine] : []),
        ],
        confidence: decision.confidence,
        second_pass: secondPass,
        serv_steps: [...settled.delivery.agentVerdict.serv_steps, ...groupSteps, step],
        ...(pickDossier ? { dossier: dossierCardView(pickDossier) } : {}),
        ranking: decision.graphRanking ?? null,
        review: decision.review
          ? {
              reviewed: decision.review.reviewed,
              eligible: decision.review.eligible,
              note: decision.review.note,
              screen: decision.review.screen
                ? decision.review.screen.ok
                  ? {
                      ok: true as const,
                      read: decision.review.screen.read,
                      eligible: decision.review.screen.eligible,
                      shortlist: decision.review.screen.shortlist.map((p) => ({ key: p.key, reason: p.reason, car: carTitle(p.key) })),
                      others: decision.review.screen.others,
                      ignoredKeys: decision.review.screen.ignoredKeys,
                      droppedForTarget: decision.review.screen.droppedForTarget,
                      responseId: decision.review.screen.responseId,
                      durationMs: decision.review.screen.durationMs,
                    }
                  : { ok: false as const, read: decision.review.screen.read, eligible: decision.review.screen.eligible, reason: decision.review.screen.reason, responseId: decision.review.screen.responseId, durationMs: decision.review.screen.durationMs, limit: decision.review.screen.limit, droppedForTarget: decision.review.screen.droppedForTarget }
                : null,
              ...(decision.review.numberChecks ? { numberChecks: decision.review.numberChecks } : {}),
              setAside: (decision.review.setAside ?? []).map((s) => ({
                key: s.key,
                car: s.car ?? carTitle(s.key),
                reason: s.reason,
                fact: s.fact ?? null,
                source: s.source ?? null,
                stage: s.stage ?? "between_rounds",
              })),
              reviewedKeys: [...new Set(decision.review.rounds.filter((r) => r.status === "ok").flatMap((r) => r.keys))],
              finalistKeys: decision.review.rounds.find((r) => r.kind === "final" && r.index === null)?.keys ?? [],
              rounds: decision.review.rounds.map((r) => ({
                kind: r.kind,
                level: r.level,
                index: r.index,
                keys: r.keys,
                status: r.status,
                responseId: r.responseId,
                responseIds: r.responseIds,
                attempts: r.attempts,
                pickKey: r.pickKey,
                reason: r.reason,
                firstFailure: r.firstFailure,
                durationMs: r.durationMs,
                attemptTimes: r.attemptTimes,
                written: r.written ?? null,
              })),
            }
          : null,
        offer: publishedOffer(decision, decision.pickVin ? decision.eligible.find((r) => r.vin.toUpperCase() === decision.pickVin) ?? null : null),
      }
    : settled.delivery.agentVerdict;
  // One journal (and sealed audit) step per graph round that is not the deciding one: its response ids, status,
  // attempts, time and failure, so the saved decision shows every graph call that chose which cars reached the final.
  const decidingRound = (decision.review?.rounds ?? []).find((r) => r.kind !== "group" && r.status === "ok") ?? null;
  let journalBefore = settled.delivery.journal;
  if (screen && screenWhy) {
    journalBefore = appendJournalStep(journalBefore, {
      kind: "triage",
      actor: "SERV",
      decided: resaleScreenTargetMiss(screen)
        ? `Screening: nothing meets the confirmed profit target`
        : screen.ok
          ? `Screening: shortlisted ${screen.shortlist.length} of ${screen.read} eligible cars for the review graph`
          : `Screening of ${screen.read} eligible cars failed`,
      why: screenWhy.slice(0, 4_000),
      inputsUsed: decision.eligible.map((r) => `vin:${r.vin.toUpperCase()}`),
      changed: resaleScreenTargetMiss(screen)
        ? `dropped_for_target=${screen.droppedForTarget.map((d) => d.key).join(",")}`
        : screen.ok
          ? `shortlist=${screen.shortlist.map((p) => p.key).join(",")}`
          : "not_screened",
      model: "serv:resale_screen",
      graphName: "R_SCREEN",
      responseId: screen.responseId,
      recordedAt: new Date().toISOString(),
      rejected: resaleScreenTargetMiss(screen) ? screen.droppedForTarget.map((d) => `${d.key}: ${d.line}`).join(" ") : screen.ok ? (screen.ignoredKeys.length ? `ignored ids not in the table: ${screen.ignoredKeys.join(", ")}` : null) : screen.reason,
      latencyMs: screen.durationMs,
      countServCall: true,
    });
  }
  for (const r of decision.review?.rounds ?? []) {
    if (r === decidingRound) continue;
    journalBefore = appendJournalStep(journalBefore, {
      kind: "review_round",
      actor: "SERV",
      decided: reviewRoundTitle(r, decision.review!.rounds),
      why: reviewRoundAuditLine(r, (vin) => {
        const row = decision.eligible.find((e) => e.vin.toUpperCase() === vin) ?? null;
        return row ? `the ${row.listing.year} ${row.listing.make} ${row.listing.model} (${usd(row.askingUsd)})` : vin;
      }),
      inputsUsed: r.keys.map((vin) => `vin:${vin}`),
      changed: r.status === "ok" && r.pickKey ? `group_pick=${r.pickKey}` : "not_reviewed",
      model: `graph:${decision.graphId}`,
      responseId: r.responseId ?? r.responseIds.at(-1) ?? null,
      recordedAt: new Date().toISOString(),
      rejected: r.status === "failed" ? (r.reason ?? "the graph did not answer") : null,
      latencyMs: r.durationMs,
      // Every attempt is one graph call.
      countServCall: true,
    });
    if (r.attempts > 1) journalBefore = { ...journalBefore, servCalls: journalBefore.servCalls + (r.attempts - 1) };
  }
  const triageEmptyPick =
    !decision.pickVin &&
    (decision.decidedBy === "fact" || Boolean(input.candidateVins && input.candidateVins.size === 0)) &&
    /triage graph kept no cars|picking graph looked at .* found none|kept no cars/i.test(decision.why);
  const journal = appendJournalStep(journalBefore, {
    kind: "pick",
    latencyMs: decidingRound?.durationMs ?? null,
    actor: decision.decidedBy === "graph" ? "SERV" : "code",
    decided: triageEmptyPick
      ? "The triage graph kept no cars. Code recorded that outcome; it was not a code pick."
      : decidedLine,
    why: [decision.why, ...decision.caps].join(" ").slice(0, 500),
    inputsUsed: (decision.review
      ? [...new Set(decision.review.rounds.flatMap((r) => r.keys))]
      : decision.eligible.slice(0, RESALE_GRAPH_MAX_CARS).map((r) => r.vin.toUpperCase())
    ).map((vin) => `vin:${vin}`),
    changed: decision.pickVin ? `pick=${decision.pickVin}` : triageEmptyPick ? "triage_empty" : "pass",
    model: decision.decidedBy === "graph" ? `graph:${decision.graphId}` : null,
    graphName: decision.decidedBy === "graph" ? "R_DECIDE" : null,
    responseId: decision.graphResponseId ?? decision.graphRunId,
    runId: decision.graphRunId,
    recordedAt: new Date().toISOString(),
    rejected: null,
    // Code limits on the decision itself (the action or confidence was lowered); the step still ran.
    limitedBy: uniqueCaps.length ? uniqueCaps.join(" ") : null,
    removed: decision.dropped.length ? decision.dropped.map((d) => `${d.vin}:${d.reason}`).join(", ") : null,
    countServCall: decision.decidedBy === "graph",
  });
  if (decidingRound && decidingRound.attempts > 1) journal.servCalls += decidingRound.attempts - 1;
  // The number-check retry and the seller-page readings are SERV calls too. serv_spend was set when the search loop
  // finished and never updated, so live Flip 14 said 5 calls while the run made 7 (screening and graph missing).
  const numberRetryCalls = decision.review?.numberChecks && decision.review.numberChecks.retry !== "none" ? 1 : 0;
  const sellerPageCalls = decision.sellerStats?.servCalls ?? 0;
  journal.servCalls += numberRetryCalls + sellerPageCalls;
  const spentAgentVerdict = agentVerdict
    ? { ...agentVerdict, serv_spend: servSpendFor({ total: journal.servCalls, loop: settled.delivery.journal.servCalls, sellerPages: sellerPageCalls }) }
    : agentVerdict;
  const delivery = {
    ...settled.delivery,
    sourcesCheckedByVin,
    agentVerdict: spentAgentVerdict,
    journal,
    proofRecords: [...(settled.delivery.proofRecords ?? []), ...decision.proofRecords],
    searchCounts,
  };
  return { ...settled, summary, delivery, checkpoint: { ...settled.checkpoint, agentVerdict: spentAgentVerdict ?? settled.checkpoint.agentVerdict, journal }, decision, ctx };
}

/** The run's SERV call count, from the final journal, with where the calls went. */
export function servSpendFor(input: { total: number; loop: number; sellerPages: number }): { calls: number; costNote: string } {
  const decide = Math.max(0, input.total - input.loop - input.sellerPages);
  const parts = [`search loop ${input.loop}`, `screening and review graph ${decide}`, ...(input.sellerPages ? [`seller-page reading ${input.sellerPages}`] : [])];
  return { calls: input.total, costNote: `SERV calls this Flip run: ${input.total} (${parts.join(", ")}).` };
}

type ParkedAgentPlain = Omit<AgentOk, "listingsByVin" | "pnlByVin"> & {
  listingsByVin: ReturnType<typeof serializeListingsByVin>;
  pnlByVin: ReturnType<typeof serializePnlByVin>;
};

/**
 * A finished search parked between requests while the decision runs in its own budget. The search state (every
 * listing the loop saw) is stored gzip-compressed so a large market stays well under the store's value size; the
 * review's progress rides next to it.
 */
export type PendingResaleDecide =
  | { v: 2; z: string; review?: ResaleReviewProgress | null }
  | (ParkedAgentPlain & { v?: undefined; review?: ResaleReviewProgress | null });

export function parkAgentForDecide(agent: AgentOk, review: ResaleReviewProgress | null = null): PendingResaleDecide {
  const plain: ParkedAgentPlain = { ...agent, listingsByVin: serializeListingsByVin(agent.listingsByVin), pnlByVin: serializePnlByVin(agent.pnlByVin) };
  return { v: 2, z: gzipSync(Buffer.from(JSON.stringify(plain), "utf8")).toString("base64"), review };
}

export function restoreAgentForDecide(parked: PendingResaleDecide): AgentOk {
  const plain: ParkedAgentPlain =
    parked.v === 2 ? (JSON.parse(gunzipSync(Buffer.from(parked.z, "base64")).toString("utf8")) as ParkedAgentPlain) : parked;
  const { review: _review, v: _v, ...rest } = plain as ParkedAgentPlain & { review?: unknown; v?: unknown };
  return {
    ...rest,
    listingsByVin: deserializeListingsByVin(plain.listingsByVin),
    pnlByVin: deserializePnlByVin(plain.pnlByVin),
  } as AgentOk;
}

/** The review progress saved with a parked search (null when the review has not started). */
export function parkedReviewProgress(parked: PendingResaleDecide | null | undefined): ResaleReviewProgress | null {
  return parked?.review ?? null;
}

/** True when the graph is configured but this request has too little time left to run it. */
export function shouldDeferResaleGraph(input: {
  graphId: string | null;
  servKey: string | null | undefined;
  remainingMs: number;
  /** The full review always gets its own requests: it is parked as soon as the search finishes. */
  reviewAll?: boolean;
}): boolean {
  if (!input.graphId || !input.servKey?.trim()) return false;
  if (input.reviewAll) return true;
  // Leave room for the market-comps step ahead of the graph.
  return resaleGraphTimeoutMs(input.remainingMs - RESALE_COMPS_RESERVE_MS) < RESALE_GRAPH_MIN_MS;
}
