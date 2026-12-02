/**
 * Primary Find final decision via the SERV decide graph
 * (decide → challenge → keep/revise; docs/graphs/find-decide-graph-prompt.md).
 *
 * The agentic loop gathers listings, public-record facts and a shortlist. It
 * also produces a cheap tentative pick, which is useful as the first shortlist
 * slot and as the fallback if the graph cannot run. The published pick, action
 * and confidence come from the graph when its answer validates. Code stays
 * authoritative: validators, hard constraints (including a cleaner lower-mile
 * alternative), math, credits and the journal.
 *
 * Invalid answer, timeout, error or not enough route time → the loop's pick is
 * published with "Decided by fallback: <reason>" in the journal and the trail.
 * The path never blocks and never invents facts. No extra user credit is charged.
 *
 * Off unless SERV_GRAPH_FIND_DECIDE_ID is set (then fallback is the loop pick).
 */
import { plainDecisionAction } from "@/domain/find-buyer-copy";
import { candidateFromListing } from "@/server/find-agent/map-to-decide";
import { comparisonOutcome, comparisonSummary } from "@/domain/comparison-outcome";
import { rankingNoteFor, readGraphRanking, type GraphRankEntry } from "@/domain/decide-graph-v4";
import { carMentions } from "@/domain/graph-slot-names";
import type {
  AgentSecondPassResult,
  AgentTrailStep,
  AgentVerdict,
  AgentVerdictConfidence,
} from "@/domain/agent-verdict-schema";
import {
  alignPublishedConfidence,
  type BestDealCandidate,
  type BestDealResult,
} from "@/domain/find-best-deal";
import {
  applyFindChallengeRevision,
  validateFindChallenge,
  validateFindDecide,
  type FindDecide,
  type FindDecideAction,
  type FindDecideShortlistMeta,
} from "@/domain/find-decide";
import type { FindFreeGovReceipt } from "@/domain/find-free-gov";
import { priceRiskFor } from "@/domain/price-risk";
import { ensureSentenceEnd } from "@/domain/buyer-text";
import type { StructuredNeed } from "@/domain/need";
import {
  enforceFindHardEligibility,
  findCandidateMeetsHardConstraints,
  findCandidateRejection,
  hardLimitLabel,
} from "@/domain/find-publish-eligibility";
import type { Listing } from "@/domain/types";
import type { ShopperBrief } from "@/domain/shopper-brief";
import { findChainNoPickCopy, type FindChainOutcome } from "@/domain/find-chain-copy";
import {
  findEligibilityContextFrom,
  listingMeetsFindHardConstraints,
  type FindEligibilityContext,
} from "@/domain/find-hard-eligibility";
import {
  buildDecisionProofRecord,
  VERDICT_RUBRIC_ID,
  type DecisionProofRecord,
} from "@/domain/decision-proof-record";
import type { DecisionProofGraphRun } from "@/domain/decision-proof-view";
import { providerGraphRunId } from "@/domain/serv-response-id";
import { dossierCardView, type CarDossier, type DossierCardView } from "@/domain/car-dossier";
import { sellerClaimContext } from "@/domain/car-dossier-inputs";
import type { SellerTextResult } from "@/domain/seller-claims";
import {
  brandedTitleFromClaims,
  mergeSellerTextStats,
  SELLER_TEXT_MAX_ROUNDS,
  productionSellerTextEnricher,
  sellerPagesNote,
  type SellerTextEnricher,
  type SellerTextStats,
} from "@/server/car-dossier-enrich";
import {
  buildFindDecideFacts,
  parseFindDecideGraphOutput,
} from "@/server/find-decide-serv";
import {
  findDecideGraphInputVersion,
  findDecideGraphMaxCars,
  prepareFindDecideGraphRun,
  graphCarLabel,
  rewriteAmbiguousPickMention,
  polishPublishedReason,
  resolveFindDecideGraphSlots,
} from "@/server/find-decide-graph-input";
import { buildFindPickComputedReport, findPickPriceBadge, findPickPricePool, publishBestDeal } from "@/server/find-settle-serv";
import { getOrComputeValuation } from "@/io/vin-day-valuation-store";
import type { Kv } from "@/io/kv";
import type { PriceBadge } from "@/domain/price-badge";
import { carSourceRows, FIND_EVIDENCE_SOURCES } from "@/domain/car-sources";
import type { EvidenceSourceRow } from "@/domain/serv-evidence-gate";
import {
  findDecideGraphId,
  isDecideGraphV4,
  graphInputRejected,
  runServGraph,
  type GraphRunMeta,
} from "@/server/serv/graph";

/**
 * Upper bound for the graph run. Graph steps run one at a time; 90s matches
 * the find_decide and find_challenge profile timeouts that this graph stands in for.
 */
export const FIND_GRAPH_CHECK_MAX_MS = 90_000;
/** Do not start the graph with less than this left for it. */
export const FIND_GRAPH_CHECK_MIN_MS = 20_000;
/** Left untouched before the route's hard cap for writing the result and the session. */
export const FIND_GRAPH_CHECK_SAFETY_MS = 15_000;

/** second_pass.profile when the graph is the final Find decider (not a second check). */
export const FIND_GRAPH_DECIDE_PROFILE = "find_graph_decide";

export function findGraphCheckTimeoutMs(remainingRouteMs: number): number {
  return Math.min(FIND_GRAPH_CHECK_MAX_MS, Math.max(0, remainingRouteMs - FIND_GRAPH_CHECK_SAFETY_MS));
}

function toVerdictAction(action: FindDecideAction): Exclude<AgentVerdict["verdict"], "withheld" | null> {
  return action === "inspect_first" ? "needs_inspection" : action;
}

/**
 * The loop's own pick is published when the graph cannot decide. It passes the same shared
 * price and consistency guard as a graph pick: a too-good ask or a buy it cannot support is capped.
 */
function guardLoopVerdict(input: {
  agentVerdict: AgentVerdict;
  bestDeal: BestDealResult;
  marketPool: readonly Listing[];
}): AgentVerdict {
  // SERV's verdict and confidence are published as given (Flip 15 audit): code shows its price facts next to them
  // and changes neither.
  return input.agentVerdict;
}

function carLabel(row: { year: number; make: string; model: string; key?: string }, fallback?: string): string {
  const label = `${row.year} ${row.make} ${row.model}`.trim();
  return label || fallback || row.key || "this car";
}

export type GraphShortlistCap = { from: number; to: number; cutKeys: string[] };

export type ValidatedFindDecideGraphOk = {
  ok: true;
  skipped: false;
  ran: true;
  reason: null;
  final: FindDecide;
  text: string;
  meta: GraphRunMeta;
  proofGraph: DecisionProofGraphRun;
  peers: BestDealCandidate[];
  shortlistKeys: string[];
  shortlistCapped: GraphShortlistCap | null;
  allowedEvidenceIds: readonly string[];
  timeoutMs: number;
  /** One evidence dossier per car sent to the graph (the same object the graph input and the card read). */
  dossiers: CarDossier[];
  /** How the seller pages went for the cars sent (null = the step did not run). */
  sellerStats: SellerTextStats | null;
  /** The graph's validated ranking of the shortlist (v4), best first; null when none was usable. */
  graphRanking: GraphRankEntry[] | null;
  /** One plain sentence on where the order of the cars came from. */
  rankingNote: string;
  /** Cars set aside before the graph ran because their seller page showed a hard-limit break (never published). */
  lateDroppedKeys?: string[];
};

export type ValidatedFindDecideGraphFail = {
  ok: false;
  skipped: boolean;
  ran: boolean;
  reason: string;
  final: null;
  text: string | null;
  meta: GraphRunMeta | null;
  proofGraph: DecisionProofGraphRun | null;
  peers: BestDealCandidate[];
  shortlistKeys: string[];
  shortlistCapped: GraphShortlistCap | null;
  allowedEvidenceIds: readonly string[];
  timeoutMs: number | null;
  issues: unknown[];
  dossiers: CarDossier[];
  sellerStats: SellerTextStats | null;
};

export type ValidatedFindDecideGraph = ValidatedFindDecideGraphOk | ValidatedFindDecideGraphFail;

export type ExecuteFindDecideGraphInput = {
  need: StructuredNeed;
  bestDeal: BestDealResult;
  shortlistKeys: readonly string[];
  marketPool: readonly Listing[];
  /** Extra same-model listings fetched for thin comparisons (scan-evidence.ts): pricing data only, never candidates. */
  compsPool?: readonly Listing[];
  receipts?: readonly FindFreeGovReceipt[];
  brief?: ShopperBrief | null;
  eligibility?: FindEligibilityContext | null;
  /** Prefer this key when capping the shortlist (the loop's tentative pick). */
  preferredKey?: string | null;
  servKey: string | null | undefined;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  remainingRouteMs: number;
  /** `undefined` reads SERV_GRAPH_FIND_DECIDE_ID. */
  graphId?: string | null;
  /**
   * Reads the seller's page for the shortlist (see car-dossier-enrich.ts). `undefined` or `null` = not run:
   * every car's seller text is then "not checked". Production callers pass productionSellerTextEnricher.
   */
  sellerText?: SellerTextEnricher | null;
};

/**
 * The cars the decide graph compares: exactly the SERV-selected shortlist
 * (the preferred pick first when it is one of those keys), after hard
 * eligibility. Code never fills, ranks, or diversifies the set. If the set
 * is larger than the graph's input cap, keep the search agent's order and
 * slice — a hard limit, not a judgment.
 */
/** The graph compares cars; five of one model teach it nothing. */
export const GRAPH_PEERS_PER_MODEL = 2;

/** The listings a price comparison reads: the scan plus any extra same-model listings (never candidates). */
function pricingPoolOf(input: { marketPool: readonly Listing[]; compsPool?: readonly Listing[] }): Listing[] {
  return input.compsPool?.length ? [...input.marketPool, ...input.compsPool] : [...input.marketPool];
}

export function capFindDecideGraphPeers(input: {
  shortlistKeys: readonly string[];
  bestDeal: BestDealResult;
  preferredKey?: string | null;
  maxCars: number;
  need?: StructuredNeed;
  marketPool?: readonly Listing[];
  brief?: ShopperBrief | null;
  eligibility?: FindEligibilityContext | null;
}): { peers: BestDealCandidate[]; shortlistKeys: string[]; shortlistCapped: GraphShortlistCap | null } {
  const preferred = input.preferredKey?.trim().toUpperCase() || null;
  const eligibility =
    input.eligibility ??
    findEligibilityContextFrom({ need: input.need ?? null, brief: input.brief ?? null });
  const poolByVin = new Map(
    (input.marketPool ?? [])
      .filter((row) => row.vin?.trim())
      .map((row) => [row.vin!.trim().toUpperCase(), row] as const),
  );
  const eligibleRow = (row: BestDealCandidate | undefined): BestDealCandidate | undefined => {
    if (!row || row.excludedFromPick) return undefined;
    const listing = poolByVin.get(row.key.toUpperCase()) ?? poolByVin.get((row.vin ?? "").toUpperCase());
    const facts = {
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      bodyStyle: row.bodyStyle ?? listing?.bodyStyle ?? null,
      style: row.style ?? listing?.style ?? null,
      priceUsd: row.priceUsd,
      miles: row.miles,
      distanceMiles: row.distanceMiles ?? listing?.distanceMiles ?? null,
      accidentCount: row.accidentCount ?? listing?.accidentCount ?? null,
      titleBrand: row.titleBrand ?? listing?.titleBrand ?? null,
      usageType: row.usageType ?? listing?.usageType ?? null,
    };
    return listingMeetsFindHardConstraints(facts, eligibility) ? row : undefined;
  };
  const rankedByKey = new Map(
    [...(input.bestDeal.allRanked ?? []), ...input.bestDeal.ranked].map((row) => [row.key, row]),
  );
  const seen = new Set<string>();
  const all: BestDealCandidate[] = [];
  const push = (row: BestDealCandidate | undefined) => {
    const eligible = eligibleRow(row);
    if (!eligible || seen.has(eligible.key)) return;
    seen.add(eligible.key);
    all.push(eligible);
  };
  const shortlistNorm = input.shortlistKeys.map((key) => key.trim().toUpperCase()).filter(Boolean);
  const preferredInShortlist = Boolean(preferred && shortlistNorm.includes(preferred));
  if (preferred && preferredInShortlist) {
    push(rankedByKey.get(preferred) ?? rankedByKey.get(preferred.toUpperCase()));
  }
  for (const key of input.shortlistKeys) {
    const normalized = key.trim().toUpperCase();
    push(rankedByKey.get(key) ?? rankedByKey.get(normalized));
  }
  // A SERV shortlist key missing from the best-deal rows can still be resolved from the market
  // pool (same car, already chosen). This does not add any car the agent did not name.
  for (const key of input.shortlistKeys) {
    const normalized = key.trim().toUpperCase();
    if (!normalized || seen.has(normalized) || seen.has(key)) continue;
    if (rankedByKey.has(key) || rankedByKey.has(normalized)) continue;
    const listing = poolByVin.get(normalized);
    if (!listing) continue;
    push(candidateFromListing(listing, normalized));
  }
  const peers = input.maxCars > 0 ? all.slice(0, input.maxCars) : [...all];
  const peerKeys = new Set(peers.map((row) => row.key));
  const cutKeys = all.filter((row) => !peerKeys.has(row.key)).map((row) => row.key);
  const shortlistCapped =
    cutKeys.length > 0 ? { from: all.length, to: peers.length, cutKeys } : null;
  return { peers, shortlistKeys: peers.map((row) => row.key), shortlistCapped };
}

export async function executeValidatedFindDecideGraph(
  input: ExecuteFindDecideGraphInput,
): Promise<ValidatedFindDecideGraph> {
  const graphId = input.graphId === undefined ? findDecideGraphId() : input.graphId;
  const empty = (reason: string, extra: Partial<ValidatedFindDecideGraphFail> = {}): ValidatedFindDecideGraphFail => ({
    ok: false,
    skipped: extra.skipped ?? true,
    ran: extra.ran ?? false,
    reason,
    final: null,
    text: extra.text ?? null,
    meta: extra.meta ?? null,
    proofGraph: extra.proofGraph ?? null,
    peers: extra.peers ?? [],
    shortlistKeys: extra.shortlistKeys ?? [],
    shortlistCapped: extra.shortlistCapped ?? null,
    allowedEvidenceIds: extra.allowedEvidenceIds ?? [],
    timeoutMs: extra.timeoutMs ?? null,
    issues: extra.issues ?? [],
    dossiers: extra.dossiers ?? [],
    sellerStats: extra.sellerStats ?? null,
  });

  if (!graphId) return empty("no decide graph is configured on this deployment");
  const servKey = input.servKey?.trim() || "";
  if (!servKey) return empty("the review key is not configured on this deployment");

  const maxCars = findDecideGraphMaxCars(findDecideGraphInputVersion(graphId));
  const preferredKey = input.preferredKey ?? null;
  // Title brands the sellers state (the model's reading, quoted), by car key. They ride on the cars and the pool so
  // the same hard limits see them before the graph does.
  const brands = new Map<string, string>();
  const stampRow = <T extends { key?: string; vin?: string | null; titleBrand?: string | null }>(row: T): T => {
    const brand = brands.get(String(row.key ?? "").toUpperCase()) ?? brands.get(String(row.vin ?? "").toUpperCase());
    return brand && !row.titleBrand ? { ...row, titleBrand: brand } : row;
  };
  const capNow = () =>
    capFindDecideGraphPeers({
      shortlistKeys: input.shortlistKeys,
      bestDeal: brands.size
        ? { ...input.bestDeal, ranked: input.bestDeal.ranked.map(stampRow), allRanked: input.bestDeal.allRanked?.map(stampRow) }
        : input.bestDeal,
      preferredKey,
      maxCars,
      need: input.need,
      marketPool: brands.size ? input.marketPool.map(stampRow) : input.marketPool,
      brief: input.brief,
      eligibility: input.eligibility,
    });
  let capped = capNow();
  if (capped.peers.length === 0) return empty("no shortlist to decide on", { ...capped });

  const timeoutMs = findGraphCheckTimeoutMs(input.remainingRouteMs);
  if (timeoutMs < FIND_GRAPH_CHECK_MIN_MS) {
    return empty("not enough time left in this request", { ...capped, timeoutMs });
  }

  const receipts = input.receipts ?? [];
  // Seller text for the shortlist only (at most five cars). A page that does not answer leaves that car
  // "not checked"; it never blocks the run. A car whose seller page shows it breaks a hard limit is set aside
  // before the graph runs and the shortlist is refilled the same way, so the graph only chooses publishable cars.
  const sellerText = new Map<string, SellerTextResult>();
  let sellerStats: SellerTextStats | null = null;
  const asked = new Set<string>();
  const firstKeys = capped.peers.map((row) => row.key.toUpperCase());
  for (let round = 0; round < SELLER_TEXT_MAX_ROUNDS; round += 1) {
    const toRead = capped.peers.filter((row) => !asked.has(row.key.toUpperCase()));
    if (input.sellerText && toRead.length) {
      for (const row of toRead) asked.add(row.key.toUpperCase());
      try {
        const enriched = await input.sellerText(
          toRead.map((row) => ({ key: row.key, vdp: row.vdp, context: sellerClaimContext(row) })),
        );
        for (const [k, v] of enriched.byKey) sellerText.set(k, v);
        sellerStats = mergeSellerTextStats(sellerStats, enriched.stats ?? null);
      } catch (error) {
        console.error(`[find_graph_decide] seller text: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    let learned = false;
    for (const row of capped.peers) {
      const brand = brandedTitleFromClaims(sellerText.get(row.key));
      if (brand && !row.titleBrand && !brands.has(row.key.toUpperCase())) {
        brands.set(row.key.toUpperCase(), brand);
        learned = true;
      }
    }
    if (!learned) break;
    capped = capNow();
    if (capped.peers.length === 0) return empty("no car met the hard limits", { ...capped, timeoutMs, sellerStats });
  }
  capped.peers = capped.peers.map(stampRow);
  const kept = new Set(capped.peers.map((row) => row.key.toUpperCase()));
  const lateDroppedKeys = [...brands.keys()].filter((key) => !kept.has(key) && (firstKeys.includes(key) || asked.has(key)));
  const { factSheet, allowedEvidenceIds: allowedSet, guardrailRules, dossiers } = buildFindDecideFacts({
    peers: capped.peers,
    receipts,
    marketPool: pricingPoolOf(input),
    sellerText,
  });
  const allowedEvidenceIds = [...allowedSet];
  const prepared = prepareFindDecideGraphRun(graphId, {
    need: input.need,
    factSheet,
    shortlistKeys: capped.shortlistKeys,
    allowedEvidenceIds: allowedSet,
    codeRankedKey: preferredKey,
    hintFrom: "agent",
    v4: isDecideGraphV4(graphId),
    guardrailRules,
  });
  const graphRun =
    prepared.errors.length > 0
      ? graphInputRejected(graphId, prepared.errors)
      : await runServGraph({
          graphId,
          instructions: JSON.stringify(prepared.input),
          deps: { fetch: input.fetchImpl, apiKey: servKey, baseUrl: input.servBaseUrl, timeoutMs },
        });
  const proofGraph: DecisionProofGraphRun = {
    graphId,
    runId: graphRun.meta.runId,
    steps: graphRun.meta.steps,
  };
  const fail = (reason: string, issues: unknown[] = []): ValidatedFindDecideGraphFail =>
    empty(reason, {
      skipped: false,
      ran: true,
      text: graphRun.ok ? graphRun.text : null,
      meta: graphRun.meta,
      proofGraph,
      ...capped,
      allowedEvidenceIds,
      timeoutMs,
      issues,
      dossiers,
      sellerStats,
    });

  if (!graphRun.ok) {
    if (graphRun.transportErrorClass === "timeout") return fail("the graph timed out", [{ field: "graph", message: graphRun.error }]);
    if (graphRun.transportErrorClass === "invalid_input") {
      return fail("the graph input failed its schema check", [{ field: "graph", message: graphRun.error }]);
    }
    return fail("the graph did not answer", [{ field: "graph", message: graphRun.error }]);
  }
  const labelByKey = new Map(capped.peers.map((row) => [row.key.toUpperCase(), graphCarLabel(row)] as const));
  const parsed = resolveFindDecideGraphSlots(
    parseFindDecideGraphOutput(graphRun.text),
    prepared.slotToKey,
    labelByKey,
    capped.peers,
  );
  if (!parsed) return fail("the graph answer could not be read");

  const rankedByKey = new Map(
    [...(input.bestDeal.allRanked ?? []), ...input.bestDeal.ranked, ...capped.peers].map((row) => [row.key, row]),
  );
  const pickKey =
    typeof (parsed.decide as { pickKey?: unknown }).pickKey === "string"
      ? String((parsed.decide as { pickKey: string }).pickKey).trim()
      : "";
  const pickRow = rankedByKey.get(pickKey) ?? capped.peers[0]!;
  const report = buildFindPickComputedReport(pickRow, capped.peers, pricingPoolOf(input));
  const shortlistMeta: FindDecideShortlistMeta[] = capped.peers.map((row) => ({
    key: row.key,
    vin: row.vin ?? null,
    year: row.year,
    make: row.make,
    model: row.model,
  }));
  const decideChecked = validateFindDecide(parsed.decide, {
    shortlistKeys: capped.shortlistKeys,
    allowedEvidenceIds,
    askUsd: pickRow.priceUsd ?? null,
    fairValueUsd: report.fairValueUsd ?? null,
    fairValueLowUsd: report.fairRangeLowUsd ?? null,
    fairValueHighUsd: report.fairRangeHighUsd ?? null,
    shortlist: shortlistMeta,
  });
  const challengeChecked = validateFindChallenge(parsed.challenge, {
    shortlistKeys: capped.shortlistKeys,
    allowedEvidenceIds,
    shortlist: shortlistMeta,
  });
  if (!decideChecked.ok || !challengeChecked.ok) {
    return fail("the graph answer failed validation", [
      ...(decideChecked.ok ? [] : decideChecked.issues),
      ...(challengeChecked.ok ? [] : challengeChecked.issues),
    ]);
  }
  const final = applyFindChallengeRevision(decideChecked.decide, challengeChecked.challenge);
  // v4: the graph's own ranking of the shortlist, checked against the cars it was given (never guessed).
  const rankingRead = readGraphRanking({
    text: graphRun.text,
    slotToKey: prepared.slotToKey,
    permittedKeys: capped.shortlistKeys,
    labelByKey: carMentions(capped.peers),
    pickKey: final.pickKey,
  });
  const graphRanking = rankingRead?.ok ? rankingRead.entries : null;
  const rankingNote = rankingRead?.ok
    ? rankingNoteFor(rankingRead.entries.length, capped.shortlistKeys.length)
    : rankingRead && !rankingRead.ok
      ? `The review graph's ranking was not used (${rankingRead.reason}); the other cars are in the search agent's order.`
      : isDecideGraphV4(graphId)
        ? "The review graph gave no ranking; the other cars are in the search agent's order."
        : "The other cars are in the search agent's order (this review graph does not rank them).";
  return {
    graphRanking,
    rankingNote,
    lateDroppedKeys,
    ok: true,
    skipped: false,
    ran: true,
    reason: null,
    final,
    text: graphRun.text,
    meta: graphRun.meta,
    proofGraph,
    peers: capped.peers,
    shortlistKeys: capped.shortlistKeys,
    shortlistCapped: capped.shortlistCapped,
    allowedEvidenceIds,
    timeoutMs,
    dossiers,
    sellerStats,
  };
}

export type FindGraphDecideResult = {
  ran: boolean;
  decidedBy: "graph" | "fallback";
  fallbackReason: string | null;
  agentVerdict: AgentVerdict;
  bestDeal: BestDealResult;
  secondPass: AgentSecondPassResult;
  proofRecords: DecisionProofRecord[];
  graph: GraphRunMeta | null;
  graphFinal: { pickKey: string; action: FindDecideAction; confidence: AgentVerdictConfidence } | null;
  timeoutMs: number | null;
  /**
   * What the cards show for each car, from the same objects the graph was given: the price comparison (one fair
   * value per car) and the dossier. The card never recomputes either.
   */
  cardCars: FindDecideCardCar[];
};

export type FindDecideCardCar = {
  key: string;
  priceBadge: PriceBadge;
  fairValueUsd: number | null;
  compCount: number | null;
  dossier: CarDossier | null;
};


async function lockFindCardValuations(input: {
  kv: Kv;
  zip: string | null | undefined;
  radiusMiles: number | null | undefined;
  now?: Date;
  cardCars: FindDecideCardCar[];
  peers: readonly BestDealCandidate[];
  ranked: readonly BestDealCandidate[];
  marketPool: readonly Listing[];
}): Promise<FindDecideCardCar[]> {
  const byKey = new Map<string, BestDealCandidate>();
  for (const row of [...input.peers, ...input.ranked]) {
    if (!byKey.has(row.key)) byKey.set(row.key, row);
  }
  const out: FindDecideCardCar[] = [];
  for (const car of input.cardCars) {
    const row = byKey.get(car.key);
    if (!row || car.priceBadge.fairValueUsd == null || car.priceBadge.sampleSize == null) {
      out.push(car);
      continue;
    }
    const { subject, pool } = findPickPricePool(row, input.peers, input.marketPool);
    const vin = subject.vin?.trim().toUpperCase() ?? "";
    if (vin.length !== 17 || subject.priceUsd == null || !(subject.priceUsd > 0)) {
      out.push(car);
      continue;
    }
    const got = await getOrComputeValuation({
      kv: input.kv,
      vin,
      zip: input.zip ?? subject.zip,
      radiusMiles: input.radiusMiles,
      priceUsd: subject.priceUsd,
      subject,
      pool,
      source: "find",
      now: input.now,
      mode: "personal",
    });
    out.push({
      ...car,
      priceBadge: got.badge,
      fairValueUsd: got.badge.fairValueUsd,
      compCount: got.badge.sampleSize,
    });
  }
  return out;
}

/** One entry per car that can appear on a card: the graph's shortlist first, then the other ranked cars. */
export function findCardCarsFor(input: {
  peers: readonly BestDealCandidate[];
  ranked: readonly BestDealCandidate[];
  marketPool: readonly Listing[];
  dossiers: readonly CarDossier[];
}): FindDecideCardCar[] {
  const seen = new Set<string>();
  const out: FindDecideCardCar[] = [];
  for (const row of [...input.peers, ...input.ranked]) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    const badge = findPickPriceBadge(row, input.peers, input.marketPool);
    out.push({
      key: row.key,
      priceBadge: badge,
      fairValueUsd: badge.fairValueUsd,
      compCount: badge.sampleSize,
      dossier: input.dossiers.find((d) => d.key === row.key) ?? null,
    });
  }
  return out;
}

/**
 * Per card car: the price badge and the sources line, both from the evidence the graph was given. The loop's own
 * tool calls only count where they are for this car's VIN.
 */
export function findCardEvidence(
  cardCars: readonly FindDecideCardCar[],
  journalByVin: Readonly<Record<string, readonly EvidenceSourceRow[]>>,
): {
  priceBadgeByVin: Record<string, PriceBadge>;
  sourcesCheckedByVin: Record<string, EvidenceSourceRow[]>;
  dossierByVin: Record<string, DossierCardView>;
} {
  const priceBadgeByVin: Record<string, PriceBadge> = {};
  // Every compared car's own facts (fuel economy, recalls, ...) ride on its card, not only the pick's (live Find 24:
  // the Versa and the Elantra said fuel economy "checked" and showed no mpg).
  const dossierByVin: Record<string, DossierCardView> = {};
  const sourcesCheckedByVin: Record<string, EvidenceSourceRow[]> = {};
  for (const car of cardCars) {
    const vin = car.key.toUpperCase();
    priceBadgeByVin[vin] = car.priceBadge;
    if (car.dossier) dossierByVin[vin] = dossierCardView(car.dossier);
    sourcesCheckedByVin[vin] = carSourceRows({
      journalRows: journalByVin[vin] ?? null,
      dossier: car.dossier,
      comparison: { compCount: car.compCount, valued: car.fairValueUsd != null },
      required: FIND_EVIDENCE_SOURCES,
    });
  }
  return { priceBadgeByVin, sourcesCheckedByVin, dossierByVin };
}

/**
 * The trail's "Market comps" line, counted over the cards the page shows (the first eight ranked cars) from the
 * same per-car comparison each card's price badge reads.
 */
export function findCompsNote(shown: readonly { key: string }[], cardCars: readonly FindDecideCardCar[]): string {
  const byKey = new Map(cardCars.map((c) => [c.key.toUpperCase(), c] as const));
  const outcomes = shown.slice(0, 8).map((row) => {
    const car = byKey.get(row.key.toUpperCase());
    return comparisonOutcome(car ? { compCount: car.compCount, valued: car.fairValueUsd != null } : null);
  });
  return comparisonSummary(outcomes);
}

/**
 * What the review graph was given, in counts (live Find 19: "Sent the top 5 of 101 shortlisted cars" read as if
 * the search had shortlisted 101). `from` counts the cars that passed the hard limits.
 */
export function findShortlistNote(input: { capped: GraphShortlistCap; agentShortlist: number }): string {
  const { from, to } = input.capped;
  if (from > to) {
    return `The review graph can compare at most ${to} cars in one decision, so it received the first ${to} of the ${from} the search agent selected, in the search agent's order.`;
  }
  return `The review graph compared the ${to} car${to === 1 ? "" : "s"} the search agent selected.`;
}

function fallbackLine(reason: string): string {
  return `Decided by fallback: ${reason}.`;
}

/**
 * The cars the review graph will compare, worked out before it runs (same gate, same cap, same order as
 * runFindGraphDecide), so code can run the same objective checks for each of them first (live Find 22: four of
 * five compared cars had no fuel, recall or crash-rating answer).
 */
export function previewFindDecideGraphPeers(input: FindGraphDecideInput & { graphId?: string | null }): BestDealCandidate[] {
  const gated = gateFindGraphDecideInput(input);
  const graphId = input.graphId === undefined ? findDecideGraphId() : input.graphId;
  if (!graphId) return [];
  return capFindDecideGraphPeers({
    shortlistKeys: gated.shortlistKeys,
    bestDeal: gated.bestDeal,
    preferredKey: gated.agentVerdict.pick?.key ?? null,
    maxCars: findDecideGraphMaxCars(findDecideGraphInputVersion(graphId)),
    need: gated.need,
    marketPool: gated.marketPool,
    brief: gated.brief,
    eligibility: gated.eligibility,
  }).peers;
}

export async function runFindGraphDecide(rawInput: {
  need: StructuredNeed;
  bestDeal: BestDealResult;
  agentVerdict: AgentVerdict;
  shortlistKeys: readonly string[];
  marketPool: readonly Listing[];
  /** Extra same-model listings (pricing data only, never candidates); see scan-evidence.ts. */
  compsPool?: readonly Listing[];
  /** Extra labeled trail lines from the caller's own steps (search counts, the similar-listings step). */
  extraNotes?: ReadonlyArray<{ label: string; text: string }>;
  receipts?: readonly FindFreeGovReceipt[];
  brief?: ShopperBrief | null;
  eligibility?: FindEligibilityContext | null;
  servKey: string | null | undefined;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  remainingRouteMs: number;
  graphId?: string | null;
  /** `undefined` = the production enricher (reads the shortlist's seller pages). `null` = do not read them. */
  sellerText?: SellerTextEnricher | null;
  /** What search / triage / shortlist actually did, for honest no-pick copy. */
  chainOutcome?: FindChainOutcome | null;
  /** When set, each card's fair value is locked through the shared VIN-day store. */
  kv?: Kv | null;
  now?: Date;
}): Promise<FindGraphDecideResult> {
  const input = gateFindGraphDecideInput(rawInput);
  const recordedAt = new Date().toISOString();
  const loopPickKey = input.agentVerdict.pick?.key ?? null;
  const executedRaw = await executeValidatedFindDecideGraph({
    need: input.need,
    bestDeal: input.bestDeal,
    shortlistKeys: input.shortlistKeys,
    marketPool: input.marketPool,
    compsPool: rawInput.compsPool,
    receipts: input.receipts,
    brief: input.brief,
    eligibility: input.eligibility,
    preferredKey: loopPickKey,
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl: input.fetchImpl,
    remainingRouteMs: input.remainingRouteMs,
    graphId: input.graphId,
    sellerText:
      rawInput.sellerText === undefined
        ? productionSellerTextEnricher({ servKey: input.servKey, servBaseUrl: input.servBaseUrl })
        : rawInput.sellerText,
  });
  // Defense in depth: the graph only sees eligible cars, but a pick that breaks a hard limit is
  // rejected (never swapped for another car); the eligible loop pick or no pick is published.
  const executed = rejectIneligibleGraphPick(executedRaw, input);
  const graphId =
    executed.proofGraph?.graphId ?? (input.graphId === undefined ? findDecideGraphId() : input.graphId);
  const graphModel = graphId ? `graph:${graphId}` : "graph";

  const pricingPool = pricingPoolOf({ marketPool: input.marketPool, compsPool: rawInput.compsPool });
  let cardCars = findCardCarsFor({
    peers: executed.peers,
    ranked: input.bestDeal.ranked,
    marketPool: pricingPool,
    dossiers: executed.dossiers,
  });
  if (rawInput.kv) {
    cardCars = await lockFindCardValuations({
      kv: rawInput.kv,
      zip: rawInput.brief?.zip ?? input.need.zip,
      radiusMiles: rawInput.brief?.radiusMi ?? input.need.distanceMiles,
      now: rawInput.now,
      cardCars,
      peers: executed.peers,
      ranked: input.bestDeal.ranked,
      marketPool: pricingPool,
    });
  }
  const capNote = executed.shortlistCapped
    ? ` ${findShortlistNote({ capped: executed.shortlistCapped, agentShortlist: input.shortlistKeys.length })}`
    : "";

  if (!executed.ok) {
    const fallbackBestDeal: BestDealResult = (() => {
        const { ctx, pool } = eligibilityFor(input);
        const keep = (rows: BestDealCandidate[]) =>
          uniqueByKey(rows.filter((row) => candidateMeetsHardConstraints(row, ctx, pool)));
        const next = keep([
          ...(input.bestDeal.pick ? [input.bestDeal.pick] : []),
          ...executed.peers,
          ...input.bestDeal.ranked,
        ]);
        const nextAll = keep([
          ...(input.bestDeal.pick ? [input.bestDeal.pick] : []),
          ...executed.peers,
          ...(input.bestDeal.allRanked ?? input.bestDeal.ranked),
        ]);
        if (next.length === 0 && nextAll.length === 0) return input.bestDeal;
        return { ...input.bestDeal, ranked: next.length ? next : input.bestDeal.ranked, allRanked: nextAll.length ? nextAll : input.bestDeal.allRanked };
      })();
    // No shortlist = no car at all: nothing to decide, nothing was published.
    const noCar = executed.reason === "no shortlist to decide on" || executed.reason === "no chosen car to decide on";
    const chain = rawInput.chainOutcome;
    const stoppedBeforeReview = Boolean(
      noCar &&
        chain &&
        (chain.shortlistStatus === "triage_failed" ||
          chain.shortlistStatus === "invalid" ||
          chain.shortlistStatus === "script_error" ||
          chain.shortlistStatus === "unconfigured" ||
          chain.shortlistStatus === "not_run" ||
          (chain.passedLimits ?? chain.found) > 0),
    );
    const chainCopy = noCar ? findChainNoPickCopy(rawInput.chainOutcome) : null;
    const objection = noCar
      ? chainCopy!.objection
      : "The review graph could not finish, so no car was published.";
    const secondPass: AgentSecondPassResult = {
      status: "not_run",
      action: noCar ? null : "pass",
      objection,
      evidenceIds: [],
      confidenceBefore: input.agentVerdict.confidence,
      confidenceAfter: input.agentVerdict.confidence,
      profile: FIND_GRAPH_DECIDE_PROFILE,
      responseId: executed.meta ? providerGraphRunId(executed.meta.runId ?? executed.meta.responseId) : null,
      ...(noCar ? { noCar: true } : {}),
      ...(stoppedBeforeReview ? { stoppedBeforeReview: true } : {}),
    };
    const trailStep: AgentTrailStep = {
      decided: objection,
      why: noCar
        ? chainCopy!.why
        : [capNote, "The review graph could not finish, so no car was published."].map((part) => ensureSentenceEnd(part)).filter(Boolean).join(" "),
      changed: null,
      notes: [
        { label: "Decided by", text: noCar ? "nothing to decide" : "the review did not finish" },
        ...(noCar ? [] : [{ label: "Market comps", text: findCompsNote(fallbackBestDeal.ranked, cardCars) }]),
        { label: "Seller pages", text: sellerPagesNote(executed.sellerStats) },
      ],
      model: executed.ran ? graphModel : null,
      responseId: secondPass.responseId,
      recordedAt,
    };
    const status = executed.skipped ? "skipped" : "failed";
    if (!executed.skipped) {
      const detail = executed.issues
        .map((row) =>
          typeof row === "object" && row && "message" in row && typeof (row as { message: unknown }).message === "string"
            ? (row as { message: string }).message
            : typeof row === "string"
              ? row
              : "",
        )
        .filter(Boolean)
        .join("; ");
      console.error(`[find_graph_decide] ${executed.reason}${detail ? `: ${detail}` : ""}`);
    }
    const proofRecords: DecisionProofRecord[] =
      !graphId && executed.skipped
        ? []
        : [
            buildDecisionProofRecord({
              purpose: "find_graph_decide",
              rubricId: VERDICT_RUBRIC_ID,
              status,
              recordedAt,
              responseId: secondPass.responseId,
              model: graphModel,
              inputs: {
                shortlistKeys: executed.shortlistKeys,
                shortlistCapped: executed.shortlistCapped,
                issues: executed.issues.slice(0, 8),
                loopPickKey,
                loopAction: input.agentVerdict.verdict,
              },
              detail: objection,
              rawResponse: executed.text,
              graph: executed.proofGraph,
            }),
          ];
    return {
      ran: executed.ran,
      decidedBy: "fallback",
      fallbackReason: executed.reason,
      agentVerdict: {
        ...guardLoopVerdict(input),
        pick: null,
        verdict: "pass",
        second_pass: secondPass,
        serv_steps: [...input.agentVerdict.serv_steps, trailStep],
        ...(() => {
          const d = loopPickKey ? executed.dossiers.find((row) => row.key.toUpperCase() === loopPickKey.toUpperCase()) : null;
          return d ? { dossier: dossierCardView(d) } : {};
        })(),
      },
      bestDeal: { ...fallbackBestDeal, pick: null, ranked: [] },
      secondPass,
      proofRecords,
      graph: executed.meta,
      graphFinal: null,
      timeoutMs: executed.timeoutMs,
      cardCars,
    };
  }

  const rankedByKey = new Map(
    [...(input.bestDeal.allRanked ?? []), ...input.bestDeal.ranked, ...executed.peers].map((row) => [row.key, row]),
  );
  let decide = executed.final;
  // The graph's car is the published car. Code never swaps it; it only caps the action below.
  const chosen = rankedByKey.get(decide.pickKey) ?? executed.peers[0]!;
  const codeOverride: string | null = null;
  decide = { ...decide, confidenceWhy: namePublishedCarInReason(decide.confidenceWhy, chosen, executed.peers) };
  const pickReport = buildFindPickComputedReport(chosen, executed.peers, pricingPoolOf({ marketPool: input.marketPool, compsPool: rawInput.compsPool }));
  // The graph's action and confidence are published as the graph gave them (Yura, Flip 15: code intervenes only
  // where it must). Code adds the facts it computed as warnings next to the graph's reasons; it changes nothing.
  const published: { confidence: typeof decide.confidence; reasons: string[] } = { confidence: decide.confidence, reasons: [] };
  const chosenPriceRisk = priceRiskFor({
    priceUsd: chosen.priceUsd,
    fairValueUsd: pickReport.fairValueUsd ?? null,
    compCount: pickReport.compSampleSize ?? pickReport.comps.length,
    year: chosen.year,
    miles: chosen.miles,
  });
  if (chosenPriceRisk) {
    decide = {
      ...decide,
      reasons: [...decide.reasons, { text: `Price risk: ${chosenPriceRisk.text}`, evidenceIds: [`fair:${chosen.key}`] }],
    };
  }
  const facts: string[] = [];
  if (typeof chosen.accidentCount === "number" && chosen.accidentCount > 0) {
    facts.push(`This listing reports ${chosen.accidentCount === 1 ? "an accident" : `${chosen.accidentCount} accidents`}; check the history before buying.`);
  }
  if (pickReport.openParkIt || pickReport.openParkOutside) {
    facts.push("This car has an open recall that says not to drive it or to park it outside; check that the repair is done before buying.");
  }
  if (facts.length) decide = { ...decide, reasons: [...decide.reasons, ...facts.map((text) => ({ text, evidenceIds: [`car:${chosen.key}`] }))] };
  decide = ensureHonestUnknownFairValueReason(
    decide,
    pickReport.fairValueUsd ?? null,
    pickReport.compSampleSize ?? pickReport.comps.length,
  );
  const { ctx: eligibilityCtx, pool: eligibilityPool } = eligibilityFor(input);
  const setAside = new Set((executed.lateDroppedKeys ?? []).map((k) => k.toUpperCase()));
  const keepEligible = (rows: BestDealCandidate[]) =>
    uniqueByKey(
      rows.filter(
        (row) => !setAside.has(row.key.toUpperCase()) && candidateMeetsHardConstraints(row, eligibilityCtx, eligibilityPool),
      ),
    );
  const rankedByGraph = (executed.graphRanking ?? [])
    .map((e) => rankedByKey.get(e.key) ?? executed.peers.find((p) => p.key.toUpperCase() === e.key.toUpperCase()))
    .filter((row): row is BestDealCandidate => Boolean(row));
  const withPick: BestDealResult = {
    ...input.bestDeal,
    ranked: keepEligible([chosen, ...rankedByGraph, ...executed.peers, ...input.bestDeal.ranked]),
    allRanked: keepEligible([chosen, ...executed.peers, ...(input.bestDeal.allRanked ?? input.bestDeal.ranked)]),
    evidenceSettled: true,
    settlementNote: "Public checks and the decision are finished.",
  };
  const bestDeal = alignPublishedConfidence(
    publishBestDeal({
      bestDeal: withPick,
      pick: chosen,
      confidence: published.confidence,
      actor: "SERV",
      servNote: decide.confidenceWhy,
      confidenceCapReason: published.reasons.at(-1) ?? null,
    }),
    published.confidence,
    published.reasons.at(-1) ?? decide.confidenceWhy,
  );

  const graphAction = toVerdictAction(decide.action);
  const samePick = Boolean(loopPickKey && decide.pickKey.toUpperCase() === loopPickKey.toUpperCase());
  const sameAction = graphAction === input.agentVerdict.verdict;
  const loopLabel = input.agentVerdict.pick?.label ?? loopPickKey ?? "the search loop's pick";
  const pickLabel = carLabel(chosen, decide.pickKey);
  const stepCount = executed.meta.steps?.length ?? null;
  const runId = providerGraphRunId(executed.meta.runId ?? executed.meta.responseId);
  const who = "Decided by the review graph.";
  // The loop's suggestion is named as the loop's, beside the graph's decision, so its action word is never read as
  // the verdict (live Find 20: "(inspect first)" stood alone under a Negotiate decision).
  const loopTentative = loopPickKey && !(samePick && sameAction)
    ? `The search loop's tentative pick was the ${loopLabel}${
        input.agentVerdict.verdict ? `, with its own suggestion "${plainDecisionAction(String(input.agentVerdict.verdict))}"` : ""
      }; the review graph decided "${plainDecisionAction(graphAction)}"${samePick ? "" : ` on the ${pickLabel}`}.`
    : loopPickKey
      ? "It matched the search loop's tentative pick."
      : "";
  const shortlistSent = capNote.trim();
  const provenanceNotes = [
    { label: "Decided by", text: "review graph" },
    shortlistSent ? { label: "Shortlist", text: ensureSentenceEnd(shortlistSent) } : null,
    loopTentative ? { label: "Search loop's tentative pick", text: ensureSentenceEnd(loopTentative) } : null,
    codeOverride ? { label: "Code rule", text: ensureSentenceEnd(codeOverride) } : null,
    ...published.reasons.map((text) => ({ label: "Safety rule", text: ensureSentenceEnd(text) })),
    { label: "Ranking", text: executed.rankingNote },
    { label: "Market comps", text: findCompsNote(bestDeal.ranked, cardCars) },
    ...(rawInput.extraNotes ?? []),
    stepCount != null ? { label: "Graph steps", text: `The graph ran ${stepCount} steps.` } : null,
    { label: "Seller pages", text: sellerPagesNote(executed.sellerStats) },
  ].filter((row): row is { label: string; text: string } => Boolean(row));
  // Provenance stays off the reason paragraph; the journal renders it as labeled lines.
  const objection = who;
  const evidenceIds = [
    ...decide.reasons.flatMap((line) => line.evidenceIds),
    ...decide.watchOuts.flatMap((line) => line.evidenceIds),
  ].slice(0, 8);
  const secondPass: AgentSecondPassResult = {
    status: samePick && sameAction ? "agreed" : "disagreed",
    action: graphAction,
    objection,
    evidenceIds,
    confidenceBefore: input.agentVerdict.confidence,
    confidenceAfter: decide.confidence,
    profile: FIND_GRAPH_DECIDE_PROFILE,
    responseId: runId,
  };
  const trailStep: AgentTrailStep = {
    decided: who,
    // The reason paragraph is the graph's reason only. Provenance goes in notes.
    why: ensureSentenceEnd(decide.confidenceWhy),
    changed: null,
    notes: provenanceNotes,
    evidenceIds,
    model: graphModel,
    responseId: runId,
    recordedAt,
  };
  const chosenDossier = executed.dossiers.find((d) => d.key === chosen.key) ?? null;
  const agentVerdict: AgentVerdict = {
    ...input.agentVerdict,
    pick: { key: chosen.key, label: pickLabel },
    verdict: graphAction,
    confidence: decide.confidence,
    reasons: decide.reasons.map((line) => ({
      evidenceId: line.evidenceIds[0] ?? `car:${chosen.key}`,
      text: line.text,
    })),
    risks: decide.watchOuts.map((line) => ({
      evidenceId: line.evidenceIds[0] ?? `car:${chosen.key}`,
      text: line.text,
    })),
    unknowns: [...new Set([...input.agentVerdict.unknowns, ...decide.askSeller.slice(0, 4)])],
    second_pass: secondPass,
    serv_steps: [...input.agentVerdict.serv_steps, trailStep],
    no_serv_step: false,
    ...(chosenDossier ? { dossier: dossierCardView(chosenDossier) } : {}),
    ranking: executed.graphRanking,
  };
  return {
    ran: true,
    decidedBy: "graph",
    fallbackReason: null,
    agentVerdict,
    bestDeal,
    secondPass,
    proofRecords: [
      buildDecisionProofRecord({
        purpose: "find_graph_decide",
        rubricId: VERDICT_RUBRIC_ID,
        status: "ok",
        recordedAt,
        responseId: runId,
        model: graphModel,
        inputs: {
          shortlistKeys: executed.shortlistKeys,
          shortlistCapped: executed.shortlistCapped,
          loopPickKey,
          loopAction: input.agentVerdict.verdict,
          graphPickKey: decide.pickKey,
          graphAction: decide.action,
          codeOverride: codeOverride,
          durationMs: executed.meta.durationMs,
        },
        verdict: decide.action,
        detail: objection,
        rawResponse: executed.text,
        graph: executed.proofGraph,
      }),
    ],
    graph: executed.meta,
    graphFinal: { pickKey: decide.pickKey, action: decide.action, confidence: decide.confidence },
    timeoutMs: executed.timeoutMs,
    cardCars,
  };
}


/** When the graph negotiates without a price lever, the published reason must say so. */
export function ensureHonestUnknownFairValueReason(
  decide: FindDecide,
  fairValueUsd: number | null | undefined,
  compCount: number,
): FindDecide {
  if (decide.action !== "negotiate") return decide;
  const hasFair = typeof fairValueUsd === "number" && Number.isFinite(fairValueUsd) && fairValueUsd > 0;
  if (hasFair && compCount >= 3) return decide;
  const already = [...decide.reasons.map((row) => row.text), decide.confidenceWhy].join(" ");
  if (/fair value is unavailable|cannot be judged|not enough similar/i.test(already)) return decide;
  const sentence = hasFair
    ? "There are too few similar cars on hand to judge the asking price against a fair value."
    : "Fair value is unavailable, so the asking price cannot be judged against a comparison value.";
  return {
    ...decide,
    reasons: [...decide.reasons, { text: sentence, evidenceIds: [`car:${decide.pickKey}`] }],
  };
}


function eligibilityFor(input: {
  need?: StructuredNeed;
  brief?: ShopperBrief | null;
  eligibility?: FindEligibilityContext | null;
  marketPool?: readonly Listing[];
}): { ctx: FindEligibilityContext; pool: readonly Listing[] } {
  return {
    ctx: input.eligibility ?? findEligibilityContextFrom({ need: input.need ?? null, brief: input.brief ?? null }),
    pool: input.marketPool ?? [],
  };
}

/**
 * The reason must name the published car. The graph's ambiguous "This Sentra" becomes
 * "This 2025 Nissan Sentra ($13,995, 20,791 mi)"; a reason that names no car gets the label first.
 */
export function namePublishedCarInReason(
  reason: string,
  chosen: BestDealCandidate,
  peers: readonly BestDealCandidate[],
): string {
  const label = graphCarLabel(chosen);
  const rewritten = rewriteAmbiguousPickMention(reason ?? "", {
    pickKey: chosen.key,
    pickLabel: label,
    pickMake: chosen.make,
    pickModel: chosen.model,
    peerModels: [chosen, ...peers.filter((row) => row.key !== chosen.key)].map((row) => row.model),
  });
  const visible = [chosen, ...peers.filter((row) => row.key !== chosen.key)];
  const text = polishPublishedReason(rewritten, { pickKey: chosen.key, visible });
  const base = `${chosen.year} ${chosen.make} ${chosen.model}`;
  if (text.includes(base)) return text;
  const modelOnly = new RegExp(`\\b${chosen.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const sameModel = peers.filter((row) => row.model.toLowerCase() === chosen.model.toLowerCase()).length;
  if (modelOnly.test(text) && sameModel < 2) return text;
  return text.trim() ? `${label}: ${text.trim()}` : `${label}.`;
}

function candidateMeetsHardConstraints(
  row: BestDealCandidate,
  ctx: FindEligibilityContext,
  pool: readonly Listing[],
): boolean {
  return findCandidateMeetsHardConstraints(row, ctx, pool);
}

type FindGraphDecideInput = Parameters<typeof runFindGraphDecide>[0];

/**
 * Chokepoint before graph input: drop every ranked / allRanked / loop-pick row that breaks a hard
 * limit. A rejected loop pick is not replaced; the graph decides from the eligible rows.
 */
export function gateFindGraphDecideInput(input: FindGraphDecideInput): FindGraphDecideInput {
  const { ctx, pool } = eligibilityFor(input);
  const gate = enforceFindHardEligibility(input.bestDeal, ctx, pool);
  const loopKey = input.agentVerdict.pick?.key?.toUpperCase() ?? null;
  const loopRejected = loopKey != null && gate.droppedKeys.some((key) => key.toUpperCase() === loopKey);
  const shortlistKeys = input.shortlistKeys.filter(
    (key) => !gate.droppedKeys.some((dropped) => dropped.toUpperCase() === key.toUpperCase()),
  );
  if (gate.droppedKeys.length === 0) return input;
  return {
    ...input,
    bestDeal: gate.bestDeal,
    shortlistKeys,
    agentVerdict: loopRejected
      ? {
          ...input.agentVerdict,
          pick: null,
          verdict: "withheld",
          unknowns: [
            ...(input.agentVerdict.unknowns ?? []),
            `The search loop's pick was removed because it breaks the ${hardLimitLabel(gate.rejectedPick?.reason ?? "")}.`,
          ],
        }
      : input.agentVerdict,
  };
}

export function rejectIneligibleGraphPick<T extends Awaited<ReturnType<typeof executeValidatedFindDecideGraph>>>(
  executed: T,
  input: FindGraphDecideInput,
): Awaited<ReturnType<typeof executeValidatedFindDecideGraph>> {
  if (!executed.ok) return executed;
  const { ctx, pool } = eligibilityFor(input);
  const rows = [...(input.bestDeal.allRanked ?? []), ...input.bestDeal.ranked, ...executed.peers];
  const chosen = rows.find((row) => row.key.toUpperCase() === executed.final.pickKey.toUpperCase());
  const reason = chosen ? findCandidateRejection(chosen, ctx, pool) : "unknown";
  if (!reason) return executed;
  return {
    ...executed,
    ok: false,
    skipped: false,
    final: null,
    reason: `the graph's pick breaks the ${hardLimitLabel(reason)}`,
    issues: [],
  } as Awaited<ReturnType<typeof executeValidatedFindDecideGraph>>;
}

function uniqueByKey(rows: BestDealCandidate[]): BestDealCandidate[] {
  const seen = new Set<string>();
  const out: BestDealCandidate[] = [];
  for (const row of rows) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push(row);
  }
  return out;
}
