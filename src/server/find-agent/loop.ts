/**
 * Agentic Find SERV loop — tools mode (preferred) or next_action fallback.
 * Model: shared BASE_MODEL only. No profile abort; SERV_HTTP_DEADLINE_MS on each HTTP.
 * Multi-round runs are stepped across requests under the Hobby 300s cap
 * (persist checkpoint; never clip SERV call timeouts).
 *
 * OWNER DECISION (PR thin-boundary): intake is ask_shopper chat only.
 * Do not reintroduce clarifying-questions / findPlan.questions / followUp widgets.
 */
import { routeLoopTurn } from "@/server/serv/graph-loop-adapter";
import { clearLoopPhaseFlags, loopGraphsEnabled } from "@/server/serv/graph-registry";
import { FIRST_TURN_MAX_RETRIES, FIRST_TURN_RETRY_MESSAGE, noToolReplyOf } from "@/server/serv/first-turn-reply";
import {
  boundaryRepairMessage,
  honestNothingFitsReasonFromSearches,
  searchesAllEmpty,
  searchesDocumented,
} from "@/domain/agent-verdict-complete";
import { fromShopperInputEvent } from "@/domain/constraint-provenance";
import {
  formatShopperBriefCard, formatShopperBriefForPeople,
  SERV_TOPIC_SCOPE_RULE,
  type ShopperBrief,
} from "@/domain/shopper-brief";
import {
  fingerprintsFromSearchJournal,
  hardSearchKeysFromUserBag,
} from "@/domain/search-listings-feedback";
import {
  assertNoNonUserSetConstraints,
  buildUserIntentFromFlatForm,
  serializeUserIntentConstraints,
} from "@/domain/serv-boundary";
import {
  applyFindAgentGuardrails,
  FIND_AGENT_NEXT_ACTION_SCHEMA,
  FIND_AGENT_RESULT_SCHEMA,
  resolveFindAgentMode,
  validateFindAgentVerdict,
  validateFindSubmitPicks,
  type FindAgentMode,
  type FindAgentModeResolved,
  type FindAgentRelaxedCondition,
  type FindAgentVerdict,
} from "@/domain/find-agent";
import {
  FIND_EVIDENCE_SOURCES,
  evaluateEvidenceGate,
  evidenceJournalFromAgentJournal,
  evidenceRepairAlreadySent,
  type EvidenceSourceRow,
} from "@/domain/serv-evidence-gate";
import {
  AGENT_LOOP_BUDGET_CONTINUE,
  agentLoopMayStartServCall,
  makeAgentLoopDeadline,
  type AgentLoopDeadline,
} from "@/domain/agent-loop-deadline";
import type { Listing } from "@/domain/types";
import { eligibilityFromConfirmedFacts } from "@/domain/find-hard-eligibility";
import { SEARCH_FIELD_TOO_BROAD_MESSAGE, SEARCH_TRIAGE_FAILED_MESSAGE } from "@/domain/buyer-facing-error";
import { listingsPassingHardLimitsLogged, resolveSearchReviewSet } from "@/server/serv/search-triage-graph";
import {
  FIND_REVIEW_CAPACITY_CARS,
  SHORTLIST_GRAPH_MAX_CARS,
  attachReviewCapacity,
  eligibleCountOf,
  listingsForReview,
  reviewCapacityInfo,
  type ReviewCapacityInfo,
} from "@/server/serv/graph-loop-evidence";
import { TtlCache } from "@/io/cache";
import { MemoryCounter } from "@/io/quota";
import { messageText } from "@/server/serv";
import {
  buildServChatTurnBody,
  buildServResponsesTurnBody,
  postServChatTurn,
  postServResponsesTurn,
  type ServChatToolCallWire,
  type ServChatToolDef,
  type ServChatTurnMessage,
} from "@/server/serv/agent-chat-turn";
import {
  deserializeListingsByVin,
  serializeListingsByVin,
  type AgentLoopCheckpoint,
} from "@/server/serv/agent-loop-checkpoint";
import {
  buildAgentServFeatureBundle,
  classifyAgentFeatureRejection,
  formatFeatureRejectionFlags,
  journalFromBundle,
  mergeResponsesTools,
  resolveAgentServStep,
  shadowOutcomeForAgentTurn,
  type AgentServFeatureBundle,
  type AgentServFeatureJournal,
  type AgentServFeatureRejection,
  type AgentJournalStep,
} from "@/server/serv/agent-serv-features";
import {
  appendResponsesToolRound,
  extractResponsesFunctionCalls,
  responsesOutputOf,
  responsesUserMessage,
  type ResponsesInputItem,
} from "@/server/serv/agent-tool-loop-protocol";
import { servApiBase, toolCall } from "@/server/serv/run";
import {
  extractAgentServCallUsage,
  servFinishReason,
  sumAgentServUsage,
  type AgentServCallUsage,
  type AgentServUsageTotals,
} from "@/server/serv/response-failure";
import { canTriageAfterSearchGraphFailure, searchStoppedEarlyNote, SEARCH_STOPPED_EARLY_SHOPPER } from "@/server/serv/search-graph-recovery";
import { checksByVinFromPicks, countNamedChecks } from "@/server/serv/triage-checks";
import {
  SEARCH_PHASE_BOUND_SHOPPER,
  graphSearchMaxResumes,
  searchPhaseBoundNote,
  searchPhaseShouldEnd,
} from "@/server/serv/search-phase";
import {
  createFindAgentToolState,
  executeFindAgentTool,
  findAgentResponsesTools,
  parseSearchListingsArgs,
  toolResultIsRequestBudget,
  type FindAgentToolDeps,
  type FindAgentToolState,
} from "./tools";

export type FindAgentJournalServCall = {
  kind: "serv";
  responseId: string | null;
  model: string;
  latencyMs: number;
  mode: FindAgentModeResolved;
  finishReason: string | null;
  hadToolCalls: boolean;
  endpoint: "responses" | "chat";
  /** Documented SERV features requested on this call (never silently omitted). */
  features: AgentServFeatureJournal["features"];
  promptGuard: AgentServFeatureJournal["promptGuard"];
  shadowRequested: boolean;
  shadowMaxIterations: number | null;
  shadowOutcome: string | null;
  featureRejections: AgentServFeatureRejection[];
  featureFlags: string[];
  step?: AgentJournalStep | AgentServFeatureJournal["step"];
  maxOutputTokens?: number;
  /** Tokens / cost / cache fields returned by the API for this call. */
  usage?: AgentServCallUsage | null;
  /** Graph name when this call used a SERV graph. */
  graphName?: string | null;
  graphId?: string | null;
  runId?: string | null;
  callKind?: "new" | "resume" | null;
  retried?: boolean;
};

/** Tools whose outcomes feed the attempt-only evidence gate (slim result kept on journal). */
const EVIDENCE_JOURNAL_TOOLS = new Set([
  "get_recalls_complaints",
  "get_safety_ratings",
  "get_vin_decode",
  "get_fuel_economy",
  "get_market_comps",
  "get_flip_pnl",
]);

export type FindAgentJournalToolCall = {
  kind: "tool";
  name: string;
  args: unknown;
  summary: string;
  ok: boolean;
  /** search_listings: listings kept after funnel (for scoring / nothing-fits). */
  resultCount?: number;
  funnel?: Array<{ step: string; count: number }>;
  /** Provider HTTP status when search_listings failed upstream (0 = network/timeout). */
  providerStatus?: number;
  /** Upstream cause: http_error | timeout | network | aborted | … */
  providerCause?: string;
  /** Attempts including retries before the final provider outcome. */
  providerAttempts?: number;
  /** Slim tool result for evidence-gate status (data/empty/error/unavailable). */
  result?: unknown;
  /** Set when code's evidence stage ran this lookup for a compared car, not the search agent (live Find 22). */
  stage?: "evidence";
};

/** Extract documented search_listings rows from the agent journal. */
export function searchesFromFindJournal(
  journal: readonly FindAgentJournalEntry[],
): import("@/domain/agent-verdict-complete").AgentSearchJournalRow[] {
  const out: import("@/domain/agent-verdict-complete").AgentSearchJournalRow[] = [];
  for (const entry of journal) {
    if (entry.kind !== "tool" || entry.name !== "search_listings") continue;
    const params =
      entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)
        ? (entry.args as Record<string, unknown>)
        : null;
    const fromSummary = /→\s*(\d+)\s+hits/i.exec(entry.summary);
    const zeroSummary = /→\s*0\s+usable/i.test(entry.summary);
    const resultCount =
      entry.resultCount ??
      (fromSummary ? Number(fromSummary[1]) : zeroSummary ? 0 : entry.ok ? 0 : 0);
    out.push({
      params,
      resultCount: Number.isFinite(resultCount) ? resultCount : 0,
      funnel: entry.funnel ?? null,
      providerStatus: entry.providerStatus ?? null,
    });
  }
  return out;
}

function enrichFindRelaxed(
  verdict: FindAgentVerdict,
  journal: readonly FindAgentJournalEntry[],
): FindAgentVerdict {
  // Placeholders already stripped in validateFindAgentVerdict. A search is not a relaxation: only the model's
  // own stated relaxations are kept; searches are journaled on their own.
  void journal;
  return verdict;
}

function journalSearchListingsEntry(
  executed: { name: string; summary: string; ok: boolean; result: unknown },
  args: unknown,
): FindAgentJournalToolCall {
  const resultRecord =
    executed.result && typeof executed.result === "object" && !Array.isArray(executed.result)
      ? (executed.result as Record<string, unknown>)
      : null;
  const funnel = Array.isArray(resultRecord?.funnel)
    ? (resultRecord!.funnel as Array<{ step: string; count: number }>)
    : undefined;
  const resultCount =
    typeof resultRecord?.inventoryCount === "number"
      ? resultRecord.inventoryCount
      : typeof resultRecord?.totalReturned === "number"
        ? resultRecord.totalReturned
        : typeof resultRecord?.count === "number"
          ? resultRecord.count
          : undefined;
  const providerStatus =
    typeof resultRecord?.status === "number" ? resultRecord.status : undefined;
  const providerCause =
    typeof resultRecord?.cause === "string" ? resultRecord.cause : undefined;
  const providerAttempts =
    typeof resultRecord?.attempts === "number" ? resultRecord.attempts : undefined;
  return {
    kind: "tool",
    name: executed.name,
    args,
    summary: executed.summary,
    ok: executed.ok,
    ...(executed.name === "search_listings"
      ? {
          resultCount,
          funnel,
          ...(providerStatus != null ? { providerStatus } : {}),
          ...(providerCause ? { providerCause } : {}),
          ...(providerAttempts != null ? { providerAttempts } : {}),
        }
      : {}),
    ...(EVIDENCE_JOURNAL_TOOLS.has(executed.name) ? { result: executed.result } : {}),
  };
}

export type FindAgentJournalEntry = FindAgentJournalServCall | FindAgentJournalToolCall;

export type FindAgentLoopDeps = {
  servKey: string;
  autodevKey: string;
  fetch?: typeof fetch;
  servBaseUrl?: string;
  /** Autodev cache/counter/reserve — tests inject MemoryCounter. */
  autodev?: FindAgentToolDeps["autodev"];
  seedListings?: readonly Listing[];
  /**
   * Budget USD ceiling — only when labeled user/note provenance.
   * Untagged need.budgetUsd must never be passed here.
   */
  budgetUsd?: number | null;
  /** Provenance label for the budget ceiling (user | note). */
  budgetProvenance?: "user" | "note" | "form" | string | null;
  /** Eval-only: "off" disables Kronos/Multipath/Shadow on the verdict hop. */
  servVerdictFeatures?: "on" | "off";
  /**
   * Called after each tool round with the journal so far and the cars seen (live Find 19: no status for the first
   * 90 seconds). Status only: it never changes the loop.
   */
  onRound?: ((snapshot: { journal: readonly FindAgentJournalEntry[]; carsSeen: number }) => void) | null;
};

/** Tell the caller a tool round finished; a failing callback never affects the loop. */
function reportRound(deps: FindAgentLoopDeps, journal: readonly FindAgentJournalEntry[], state: FindAgentToolState): void {
  try {
    deps.onRound?.({ journal, carsSeen: state.knownVins.size });
  } catch {
    /* status only */
  }
}

export type FindAgentLoopContinue = {
  ok: false;
  continue: true;
  error: typeof AGENT_LOOP_BUDGET_CONTINUE;
  message: string;
  agentMode: FindAgentModeResolved;
  requestedMode: FindAgentMode;
  toolRounds: number;
  verdictReached: false;
  journal: FindAgentJournalEntry[];
  knownVins: string[];
  featureRejections: AgentServFeatureRejection[];
  featureFlags: string[];
  servFeatures: AgentServFeatureJournal | null;
  checkpoint: AgentLoopCheckpoint;
};

/** SERV called ask_shopper or submit_brief — pause for the shopper in the same conversation. */
export type FindAgentLoopAwaitUser = {
  ok: false;
  awaitUser: true;
  question: string;
  message: string;
  /** ask = free-text reply; brief = Confirm/Correct card */
  awaitKind?: "ask" | "brief";
  brief?: ShopperBrief | null;
  agentMode: FindAgentModeResolved;
  requestedMode: FindAgentMode;
  toolRounds: number;
  verdictReached: false;
  journal: FindAgentJournalEntry[];
  knownVins: string[];
  featureRejections: AgentServFeatureRejection[];
  featureFlags: string[];
  servFeatures: AgentServFeatureJournal | null;
  checkpoint: AgentLoopCheckpoint;
  shopperFacts: {
    budgetUsd: number | null;
    zip: string | null;
    radiusMi: number | null;
  };
};


/** Search + triage finished. The chat must run named checks, one F_SCREEN, then F_DECIDE — not the old select loop. */
export type FindAgentLoopReviewReady = {
  ok: false;
  reviewReady: true;
  verdictReached: false;
  agentMode: FindAgentModeResolved;
  requestedMode: FindAgentMode;
  toolRounds: number;
  journal: FindAgentJournalEntry[];
  knownVins: string[];
  listingsByVin: Map<string, Listing>;
  reviewVins: string[];
  triageChecks: Record<string, string[]>;
  reviewCapacity?: ReviewCapacityInfo;
  searchCenter?: { zip: string; latitude: number; longitude: number } | null;
  featureRejections: AgentServFeatureRejection[];
  featureFlags: string[];
  servFeatures: AgentServFeatureJournal;
  shopperFacts: {
    budgetUsd: number | null;
    zip: string | null;
    radiusMi: number | null;
  };
};

export type FindAgentLoopResult =
  | {
      ok: true;
      agentMode: FindAgentModeResolved;
      requestedMode: FindAgentMode;
      toolRounds: number;
      verdictReached: true;
      verdict: FindAgentVerdict;
      relaxedConditions: FindAgentRelaxedCondition[];
      journal: FindAgentJournalEntry[];
      knownVins: string[];
      listingsByVin: Map<string, Listing>;
      /**
       * Where the searches were centred (the ZIP the listing provider resolved), when a search ran. The brief may
       * name only a city (live Find 20: no ZIP in the brief, so the same-model comps lookup had none).
       */
      searchCenter?: { zip: string; latitude: number; longitude: number } | null;
      droppedPicks: Array<{ vin: string; reason: string }>;
      /** Exact Responses/chat feature rejection strings — empty when all extensions accepted. */
      featureRejections: AgentServFeatureRejection[];
      featureFlags: string[];
      servFeatures: AgentServFeatureJournal;
      shopperFacts: {
        budgetUsd: number | null;
        zip: string | null;
        radiusMi: number | null;
      };
      /** The search agent failed (no answer in time, SERV error) after cars were found; it made no pick (findSearchFailureFallback). */
      servTimedOut?: boolean;
    }
  | FindAgentLoopContinue
  | FindAgentLoopAwaitUser
  | {
      ok: false;
      continue?: false;
      awaitUser?: false;
      agentMode: FindAgentModeResolved | null;
      requestedMode: FindAgentMode;
      toolRounds: number;
      verdictReached: false;
      error: string;
      message: string;
      journal: FindAgentJournalEntry[];
      knownVins: string[];
      featureRejections: AgentServFeatureRejection[];
      featureFlags: string[];
      servFeatures: AgentServFeatureJournal | null;
      shopperFacts?: {
        budgetUsd: number | null;
        zip: string | null;
        radiusMi: number | null;
      };
      listingsByVin?: Map<string, Listing>;
      /** Present when the search could not shrink the latest field to review capacity. Internal, not buyer copy. */
      reviewCapacity?: ReviewCapacityInfo;
    }
  | FindAgentLoopReviewReady;

type ChatMessage = ServChatTurnMessage;
type ToolCallWire = ServChatToolCallWire;

function effectiveBudgetUsd(
  depsBudget: number | null | undefined,
  facts: { budgetUsd: number | null },
): number | null {
  if (depsBudget != null && Number.isFinite(depsBudget) && depsBudget > 0) return depsBudget;
  if (facts.budgetUsd != null && Number.isFinite(facts.budgetUsd) && facts.budgetUsd > 0) {
    return facts.budgetUsd;
  }
  return null;
}


function buildFindCheckpoint(input: {
  phase: "tools" | "next_action";
  toolRounds: number;
  roundsCompleted: number;
  responsesInput: ResponsesInputItem[];
  messages: ChatMessage[];
  journal: FindAgentJournalEntry[];
  state: FindAgentToolState;
  submitNudgeSent: boolean;
  capacityRefineNudgeSent?: boolean;
  selectionHop: boolean;
  forceTerminalTool: boolean;
  firstTurn: boolean;
  featureRejections: AgentServFeatureRejection[];
}): AgentLoopCheckpoint {
  return {
    v: 1,
    product: "find",
    phase: input.phase,
    toolRounds: input.toolRounds,
    roundsCompleted: input.roundsCompleted,
    responsesInput: input.responsesInput,
    messages: input.messages,
    journal: input.journal as unknown as Array<Record<string, unknown>>,
    knownVins: [...input.state.knownVins],
    listingsByVin: serializeListingsByVin(input.state.listingsByVin),
    submitNudgeSent: input.submitNudgeSent,
    capacityRefineNudgeSent: input.capacityRefineNudgeSent === true,
    selectionHop: input.selectionHop,
    forceTerminalTool: input.forceTerminalTool,
    firstTurn: input.firstTurn,
    featureRejections: input.featureRejections as unknown as Array<Record<string, unknown>>,
    shopperFacts: { ...input.state.shopperFacts },
    briefConfirmed: input.state.briefConfirmed === true,
    radiusWidenAgreed: input.state.radiusWidenAgreed === true,
    zipGeocodeFailed: input.state.zipGeocodeFailed === true,
    searchCenter: input.state.searchCenter ?? null,
    latestSearchVins: input.state.latestSearchVins,
    triageVins: input.state.triageVins,
  };
}

function restoreFindStateFromCheckpoint(
  checkpoint: AgentLoopCheckpoint | null | undefined,
  seedListings?: readonly Listing[],
): {
  state: FindAgentToolState;
  journal: FindAgentJournalEntry[];
  toolRounds: number;
  roundsCompleted: number;
  responsesInput: ResponsesInputItem[] | null;
  messages: ChatMessage[] | null;
  submitNudgeSent: boolean;
  capacityRefineNudgeSent: boolean;
  selectionHop: boolean;
  forceTerminalTool: boolean;
  firstTurn: boolean;
  featureRejections: AgentServFeatureRejection[];
  phase: "tools" | "next_action" | null;
} {
  if (!checkpoint || checkpoint.product !== "find") {
    return {
      state: createFindAgentToolState(seedListings),
      journal: [],
      toolRounds: 0,
      roundsCompleted: 0,
      responsesInput: null,
      messages: null,
      submitNudgeSent: false,
      capacityRefineNudgeSent: false,
      selectionHop: false,
      forceTerminalTool: false,
      firstTurn: true,
      featureRejections: [],
      phase: null,
    };
  }
  const state = createFindAgentToolState(seedListings);
  state.knownVins = new Set(checkpoint.knownVins.map((v) => v.toUpperCase()));
  state.listingsByVin = deserializeListingsByVin(checkpoint.listingsByVin);
  if (checkpoint.shopperFacts) {
    state.shopperFacts = {
      budgetUsd: checkpoint.shopperFacts.budgetUsd ?? null,
      zip: checkpoint.shopperFacts.zip ?? null,
      radiusMi: checkpoint.shopperFacts.radiusMi ?? null,
      budgetOnly: checkpoint.shopperFacts.budgetOnly === true,
      hardConstraints: checkpoint.shopperFacts.hardConstraints,
      limits: checkpoint.shopperFacts.limits,
    };
  }
  state.briefConfirmed = checkpoint.briefConfirmed === true;
  state.radiusWidenAgreed = checkpoint.radiusWidenAgreed === true;
  state.zipGeocodeFailed = checkpoint.zipGeocodeFailed === true;
  const center = checkpoint.searchCenter;
  state.searchCenter =
    center &&
    typeof center.latitude === "number" &&
    typeof center.longitude === "number" &&
    typeof center.zip === "string"
      ? { latitude: center.latitude, longitude: center.longitude, zip: center.zip }
      : null;
  if (Array.isArray(checkpoint.latestSearchVins)) {
    state.latestSearchVins = checkpoint.latestSearchVins.map((vin) => vin.trim().toUpperCase()).filter(Boolean);
  } else if (checkpoint.latestSearchVins === null) {
    state.latestSearchVins = null;
  }
  if (Array.isArray(checkpoint.triageVins)) {
    state.triageVins = checkpoint.triageVins.map((vin) => vin.trim().toUpperCase()).filter(Boolean);
  } else if (checkpoint.triageVins === null) {
    state.triageVins = null;
  }
  const journal = checkpoint.journal as unknown as FindAgentJournalEntry[];
  state.searchFingerprints = fingerprintsFromSearchJournal(searchesFromFindJournal(journal));
  return {
    state,
    journal,
    toolRounds: checkpoint.toolRounds,
    roundsCompleted: checkpoint.roundsCompleted,
    responsesInput: checkpoint.responsesInput,
    messages: checkpoint.messages as ChatMessage[],
    submitNudgeSent: checkpoint.submitNudgeSent,
    capacityRefineNudgeSent: checkpoint.capacityRefineNudgeSent === true,
    selectionHop: checkpoint.selectionHop === true,
    forceTerminalTool: checkpoint.forceTerminalTool === true,
    firstTurn: checkpoint.firstTurn,
    featureRejections: checkpoint.featureRejections as unknown as AgentServFeatureRejection[],
    phase: checkpoint.phase,
  };
}

async function applyFindSearchTriage(input: {
  state: FindAgentToolState;
  journal: FindAgentJournalEntry[];
  deps: FindAgentLoopDeps;
  fetchImpl: typeof fetch;
  baseUrl: string;
  searchStoppedEarly?: import("@/server/serv/search-graph-recovery").SearchStoppedEarly;
}): Promise<
  | { ok: true }
  | { ok: false; error: string; message: string; reviewCapacity?: ReviewCapacityInfo }
> {
  if (input.state.triageVins != null) return { ok: true };
  const eligibility = eligibilityFromConfirmedFacts({
    limits: input.state.shopperFacts.limits,
    budgetUsd: effectiveBudgetUsd(input.deps.budgetUsd, input.state.shopperFacts),
    maxRadiusMi: input.state.shopperFacts.radiusMi,
    radiusWidenAgreed: input.state.radiusWidenAgreed === true,
  });
  const eligible = listingsPassingHardLimitsLogged("find", input.state.listingsByVin.values(), eligibility);
  const outcome = await resolveSearchReviewSet({
    product: "find",
    listings: eligible,
    brief: {
      facts: input.state.shopperFacts,
      limits: input.state.shopperFacts.limits,
      hardConstraints: input.state.shopperFacts.hardConstraints,
    },
    searchStoppedEarly: input.searchStoppedEarly,
    deps: { apiKey: input.deps.servKey, baseUrl: input.baseUrl, fetch: input.fetchImpl },
  });
  for (const row of outcome.provenance) {
    input.journal.push({
      kind: "serv",
      responseId: row.responseId ?? null,
      model: row.graphId ?? row.model ?? "graph",
      latencyMs: 0,
      mode: "tools",
      finishReason: null,
      hadToolCalls: false,
      endpoint: "responses",
      features: [],
      promptGuard: "not_used",
      shadowRequested: false,
      shadowMaxIterations: null,
      shadowOutcome: null,
      featureRejections: [],
      featureFlags: [],
      step: "triage",
      graphName: row.graphName ?? null,
      graphId: row.graphId ?? null,
      runId: row.runId ?? null,
      callKind: row.callKind ?? "new",
      retried: row.retried === true,
    });
  }
  if (!outcome.ok) {
    if (outcome.unconfigured) {
      return {
        ok: false,
        error: "review_capacity_exceeded",
        message: SEARCH_FIELD_TOO_BROAD_MESSAGE,
        reviewCapacity: findReviewCapacity(input.state, input.deps.budgetUsd),
      };
    }
    return { ok: false, error: "search_triage_failed", message: SEARCH_TRIAGE_FAILED_MESSAGE };
  }
  input.state.triageVins = outcome.reviewVins;
  input.state.triageChecks = checksByVinFromPicks(outcome.picks);
  console.info(
    `[serv_graph] triage_result graph=F_TRIAGE picked=${outcome.reviewVins.length} of ${eligible.length} skipped=${outcome.skipped} checks=${countNamedChecks(input.state.triageChecks)}`,
  );
  input.journal.push({
    kind: "tool",
    name: "search_triage",
    args: { cars: eligible.length, picked: outcome.reviewVins.length, skipped: outcome.skipped, checks: countNamedChecks(input.state.triageChecks) },
    summary: outcome.skipped
      ? `F_TRIAGE skipped: ${eligible.length} eligible cars already fit the review.`
      : `F_TRIAGE picked ${outcome.reviewVins.length} of ${eligible.length} eligible cars.`,
    ok: true,
  });
  return { ok: true };
}




function constraintsFromFormEdits(
  note: string,
  formEdits?: Record<string, unknown> | null,
): { intent: ReturnType<typeof buildUserIntentFromFlatForm>; constraints: Record<string, unknown> } {
  const form = formEdits ?? {};
  // Already provenance-tagged (orchestrator / job serialization)?
  const looksTagged = Object.values(form).some(
    (v) =>
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      "value" in (v as object) &&
      ("origin" in (v as object) || "provenance" in (v as object)),
  );
  if (looksTagged) {
    // Form-edits channel: only origin "user" (legacy "form") — note stays in the prompt as context.
    const intent = { note, fields: {} as import("@/domain/serv-boundary").UserIntent["fields"] };
    const constraints: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(form)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const row = raw as { value?: unknown; provenance?: unknown; origin?: unknown; quote?: unknown };
      const origin = typeof row.origin === "string" ? row.origin : row.provenance;
      if (origin !== "user" && origin !== "form") continue;
      // Revive wire-tagged user cells — do not invent user from bare values.
      const revived = fromShopperInputEvent({
        kind: "wire",
        field: key as import("@/domain/constraint-provenance").ConstraintFieldKey,
        value: row.value,
      });
      const field = {
        value: revived.value,
        provenance: "user" as const,
        origin: "user" as const,
        ...(typeof row.quote === "string" ? { quote: row.quote } : {}),
      };
      (intent.fields as Record<string, unknown>)[key] = field;
      constraints[key] = field;
    }
    return { intent, constraints };
  }
  const intent = buildUserIntentFromFlatForm({ note, form });
  return { intent, constraints: serializeUserIntentConstraints(intent) };
}

/**
 * Byte-stable Find system prompt / Responses `instructions`.
 * OpenServ prompt cache keys on the system prompt (+ transform type) — never put
 * transcript, brief, dates, ids, or other per-request data here.
 */
export function findAgentStableInstructions(): string {
  return [
    "You are Lemonless Find's search agent on SERV.",
    "You chat with the shopper in this same conversation, then search live inventory with tools.",
    SERV_TOPIC_SCOPE_RULE,
    "If budget, location, or use/need is missing, call ask_shopper once for the missing fact. Do not invent answers.",
    "As soon as you have budget (or the shopper explicitly said no budget), location, and use/need — call submit_brief immediately. Do not keep asking once those three are known.",
    "When the shopper has stated a budget (or ZIP/radius), call record_shopper_facts so offer ≤ budget anti-fab uses those values.",
    "submit_brief card: budget.maxUsd + budget.userQuote verbatim from chat (or explicit no-budget). Code pauses for Confirm/Correct — do not call search_listings until the brief is confirmed.",
    "After the shopper confirms the brief, search starts immediately: call search_listings next — do not ask again and do not call submit_brief again. Then end ONLY with a terminal tool: submit_picks (chosen cars) or submit_nothing_fits (written reason). Code journals every search_listings call — never re-document those params/counts.",
    "Use the confirmed brief ZIP + radius on every search_listings call. If ZIP geocode fails (location_not_recognized), ask_shopper once for a nearby residential ZIP — never silently widen to nationwide.",
    "Picks outside the confirmed radius are rejected unless the shopper agreed to widen.",
    "You decide which listings to search. Prefer tight filters first.",
    "When results are empty or poor, read search_listings.funnel + relaxHints + constraintRoles: change a relaxable (SERV-chosen) filter at the step that hit zero (omit_body, widen_radius, raise_price, drop_transmission, next_model) and re-search. Prefer bodyFamily=car over Sedan. constraintRoles.hard are shopper origin=user filters — keep unless the shopper's note allows otherwise; never invent which keys are hard. Profit and sell-window are not inventory filters. Code never auto-relaxes or forces filter changes — you decide.",
    "search_listings returns unfiltered provider rows plus an observational funnel — code does not drop rows for product decisions. If duplicateSearch is set, prefer changing a relaxable filter; a reasoned pass with journaled searches is still valid.",
    "Explain every relaxation in relaxedConditions when you finish (real text; never redacted).",
    "submit_nothing_fits must include an overall reason and rejectedCandidates: one exact tool-returned VIN + a concrete reason for each returned candidate you considered and rejected. Use rejectedCandidates: [] only when every journaled search returned zero listings. Code attaches search filters/counts automatically; do not repeat them.",
    "On validation failure you get a repair message with the exact problem — fix via another terminal tool call. Code never substitutes a pick.",
    "Never invent cars, prices, or VINs. Parallel tool calls are fine.",
    "Use tools for live evidence. Asking-price comps are not sold prices.",
    "Before submit_picks on finalists: attempt get_recalls_complaints, get_safety_ratings, get_vin_decode, get_fuel_economy, and get_market_comps (batch VIN lists; ≤1 call per source per finalist). Empty, error, or unavailable still counts — cite what you checked in why. Result cards show sources checked.",
    "Your picks are the cars the review graph compares (up to 5): best first, then the alternatives that best fit the shopper's own words and stated priorities, each with a why that names what fits. If you list fewer, code fills the rest by price and mileage alone, without the shopper's priorities.",
    "Per-request shopper conversation, confirmed brief, and form constraints arrive in input messages — not in these instructions.",
  ].join(" ");
}

/** Per-request shopper/context payload for Responses `input` (not instructions). */
export function findAgentRequestContextMessage(
  note: string,
  formEdits?: Record<string, unknown> | null,
): string {
  const { intent, constraints } = constraintsFromFormEdits(note, formEdits);
  const gate = assertNoNonUserSetConstraints(constraints, intent);
  if (!gate.ok) {
    throw new Error(
      `UserIntent boundary violation: ${gate.hits.map((h) => h.detail).join("; ")}`,
    );
  }
  const edits =
    Object.keys(constraints).length > 0
      ? `\nUser form constraints (origin=user only; note/serv/suggestion excluded): ${JSON.stringify(constraints)}`
      : "";
  return `Shopper conversation / note:\n${note.trim() || "(empty)"}${edits}`;
}

function systemPrompt(note: string, formEdits?: Record<string, unknown> | null): string {
  // Validate form boundary; context still moves to input messages for Responses.
  void findAgentRequestContextMessage(note, formEdits);
  return findAgentStableInstructions();
}

const FIND_TERMINAL_NUDGE =
  "No terminal tool yet. Call submit_picks (chosen cars) or submit_nothing_fits (overall reason + rejectedCandidates). Code already journals every search_listings call — do not re-document search filters/counts. If every search kept 0 listings, call submit_nothing_fits with rejectedCandidates: [] and a short written reason.";

const FIND_COULD_NOT_FINISH =
  "We couldn't finish this search — SERV stopped without submit_picks or submit_nothing_fits after a repair turn.";

export function nothingFitsVerdictFromReason(
  reason: string,
  rejectedCandidates: unknown,
  listingsByVin: ReadonlyMap<string, Listing>,
  journal: readonly FindAgentJournalEntry[],
): FindAgentVerdict {
  const searches = searchesFromFindJournal(journal);
  const picks: FindAgentVerdict["picks"] = [];
  if (Array.isArray(rejectedCandidates)) {
    for (const row of rejectedCandidates) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const candidate = row as { vin?: unknown; reason?: unknown };
      const vin = typeof candidate.vin === "string" ? candidate.vin.trim().toUpperCase() : "";
      const why = typeof candidate.reason === "string" ? candidate.reason.trim() : "";
      if (!vin || !why) continue;
      const listing = listingsByVin.get(vin);
      const label = listing
        ? [listing.year, listing.make, listing.model, listing.trim].filter(Boolean).join(" ")
        : vin;
      picks.push({
        vin,
        label,
        action: "pass",
        offerUsd: null,
        openingOffer: null,
        walkAway: null,
        why,
      });
    }
  }
  return {
    summary: reason.trim(),
    confidence: "low",
    picks,
    relaxedConditions: [],
    passReason: reason.trim(),
  };
}

/** After a failed terminal nudge: empty search journal → honest nothing-fits (not incomplete). */
function honestEmptyNothingFitsFromJournal(
  journal: readonly FindAgentJournalEntry[],
): FindAgentVerdict | null {
  const searches = searchesFromFindJournal(journal);
  if (!searchesAllEmpty(searches)) return null;
  return nothingFitsVerdictFromReason(
    honestNothingFitsReasonFromSearches(searches),
    [],
    new Map<string, Listing>(),
    journal,
  );
}

function argumentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return JSON.stringify(value);
  return "{}";
}

function extractToolCalls(payload: unknown): ToolCallWire[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as { choices?: unknown; output?: unknown };
  const out: ToolCallWire[] = [];

  if (Array.isArray(record.choices) && record.choices[0] && typeof record.choices[0] === "object") {
    const calls = (record.choices[0] as { message?: { tool_calls?: unknown } }).message?.tool_calls;
    if (Array.isArray(calls)) {
      for (const item of calls) {
        if (!item || typeof item !== "object") continue;
        const call = item as {
          id?: unknown;
          type?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        };
        const name = typeof call.function?.name === "string" ? call.function.name : "";
        if (!name || name.startsWith("serv_")) continue;
        const id =
          typeof call.id === "string" && call.id
            ? call.id
            : `call_${name}_${out.length}`;
        out.push({
          id,
          type: "function",
          function: { name, arguments: argumentText(call.function?.arguments) },
        });
      }
    }
  }

  if (Array.isArray(record.output)) {
    for (const item of record.output) {
      if (!item || typeof item !== "object") continue;
      const call = item as {
        type?: unknown;
        id?: unknown;
        call_id?: unknown;
        name?: unknown;
        arguments?: unknown;
      };
      if (call.type !== "function_call") continue;
      const name = typeof call.name === "string" ? call.name : "";
      if (!name || name.startsWith("serv_")) continue;
      const id =
        typeof call.id === "string" && call.id
          ? call.id
          : typeof call.call_id === "string" && call.call_id
            ? call.call_id
            : `call_${name}_${out.length}`;
      out.push({
        id,
        type: "function",
        function: { name, arguments: argumentText(call.arguments) },
      });
    }
  }

  if (out.length === 0) {
    const single = toolCall(payload);
    if (single) {
      out.push({
        id: single.id,
        type: "function",
        function: { name: single.name, arguments: single.arguments },
      });
    }
  }
  return out;
}

function responseIdOf(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const id = (payload as { id?: unknown }).id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function parseJsonObject(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function postChat(input: {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  body: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; payload: unknown; latencyMs: number; error?: string; timedOut?: boolean }> {
  // While this loop runs on SERV graphs, the plain chat safety net never goes out: the search-failure fallback
  // hands the found cars to the decide graph instead.
  if (loopGraphsEnabled("find")) {
    return { ok: false, status: 0, payload: null, latencyMs: 0, error: "The plain SERV chat turn is off while this loop runs on SERV graphs." };
  }
  return postServChatTurn({
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    fetch: input.fetch,
    body: input.body,
  });
}

function chatBody(input: {
  messages: ChatMessage[];
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  maxTokens?: number;
  model?: string;
  /** Chat fallback must not attach function tools for the production BASE_MODEL. */
  tools?: ServChatToolDef[];
  reasoningEffort?: "low" | "medium" | "high";
}): Record<string, unknown> {
  return buildServChatTurnBody({
    messages: input.messages,
    jsonSchema: input.jsonSchema,
    maxTokens: input.maxTokens,
    model: input.model,
    // Never attach function tools on chat — chat cannot pair function tools with a
    // supported reasoning_effort. Prompt Guard / Shadow live on /v1/responses.
    tools: undefined,
    reasoningEffort: input.reasoningEffort ?? "low",
  });
}

function responsesBody(input: {
  instructions: string;
  input: string | ResponsesInputItem[];
  applicationTools: ReturnType<typeof findAgentResponsesTools>;
  bundle: AgentServFeatureBundle;
  /** required after text-without-terminal or rejected terminal — forces a tool call. */
  toolChoice?: "auto" | "required";
}): Record<string, unknown> {
  return buildServResponsesTurnBody({
    model: input.bundle.model,
    instructions: input.instructions,
    input: input.input,
    tools: mergeResponsesTools(input.bundle.responsesExtensionTools, input.applicationTools),
    toolChoice: input.toolChoice ?? "auto",
    reasoning: { effort: input.bundle.reasoningEffort, summary: "auto" },
    maxTokens: input.bundle.maxOutputTokens,
  });
}

function pushServJournal(input: {
  journal: FindAgentJournalEntry[];
  rejections: AgentServFeatureRejection[];
  bundle: AgentServFeatureBundle;
  responseId: string | null;
  latencyMs: number;
  mode: FindAgentModeResolved;
  finishReason: string | null;
  hadToolCalls: boolean;
  endpoint: "responses" | "chat";
  turn: {
    ok: boolean;
    status: number;
    payload: unknown;
    error?: string;
    graph?: {
      name: string;
      graphId: string;
      runId: string | null;
      resumed: boolean;
      retried?: boolean;
    };
  };
}): void {
  const turnRejections = input.turn.ok
    ? []
    : classifyAgentFeatureRejection({
        status: input.turn.status,
        payload: input.turn.payload,
        error: input.turn.error,
        endpoint: input.endpoint,
        requestedFeatures: input.bundle.features,
      });
  for (const row of turnRejections) input.rejections.push(row);
  const flags = formatFeatureRejectionFlags(turnRejections);
  const base = journalFromBundle(input.bundle, {
    endpoint: input.endpoint,
    shadowOutcome: input.turn.ok ? shadowOutcomeForAgentTurn(input.turn.payload) : null,
    featureRejections: turnRejections,
  });
  input.journal.push({
    kind: "serv",
    responseId: input.responseId,
    model: base.model,
    latencyMs: input.latencyMs,
    mode: input.mode,
    finishReason: input.finishReason,
    hadToolCalls: input.hadToolCalls,
    endpoint: input.endpoint,
    features: base.features,
    promptGuard: base.promptGuard,
    shadowRequested: base.shadowRequested,
    shadowMaxIterations: base.shadowMaxIterations,
    shadowOutcome: base.shadowOutcome,
    featureRejections: turnRejections,
    featureFlags: flags,
    step: input.turn.graph?.name === "F_SHORTLIST" ? "select" : base.step,
    maxOutputTokens: base.maxOutputTokens,
    usage: extractAgentServCallUsage(input.turn.payload),
    graphName: input.turn.graph?.name ?? null,
    graphId: input.turn.graph?.graphId ?? null,
    runId: input.turn.graph?.runId ?? null,
    callKind: input.turn.graph ? (input.turn.graph.resumed ? "resume" : "new") : null,
    retried: input.turn.graph?.retried === true,
  });
}

async function postResponses(input: {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  body: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; payload: unknown; latencyMs: number; error?: string; timedOut?: boolean }> {
  return postServResponsesTurn({
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    fetch: input.fetch,
    body: input.body,
  });
}

function listingFactsFromState(state: FindAgentToolState) {
  const out = new Map<
    string,
    {
      vin: string;
      priceUsd: number | null;
      miles: number | null;
      distanceMiles: number | null;
      radiusCheck: "unverified" | "known";
      accidentCount: number | null;
      titleBrand: string | null;
      usageType: string | null;
      dealer: string | null;
      trim: string | null;
      year: number | null;
      make: string | null;
      model: string | null;
      bodyStyle: string | null;
      style: string | null;
      vehicleIdentity: Listing["vehicleIdentity"] | null;
    }
  >();
  for (const [vin, listing] of state.listingsByVin) {
    const distanceMiles = listing.distanceMiles ?? null;
    out.set(vin, {
      vin,
      year: listing.year ?? null,
      make: listing.make ?? null,
      model: listing.model ?? null,
      bodyStyle: listing.bodyStyle ?? null,
      style: listing.style ?? null,
      vehicleIdentity: listing.vehicleIdentity ?? null,
      priceUsd: listing.priceUsd ?? null,
      miles: listing.miles ?? null,
      distanceMiles,
      radiusCheck: listing.radiusCheck === "known" || (distanceMiles != null && Number.isFinite(distanceMiles))
        ? "known"
        : "unverified",
      accidentCount: listing.accidentCount ?? null,
      titleBrand: listing.titleBrand ?? null,
      usageType: listing.usageType ?? null,
      dealer: listing.dealer ?? null,
      trim: listing.trim ?? null,
    });
  }
  return out;
}

function submitPickGateOpts(
  state: FindAgentToolState,
  budgetUsd: number | null,
  searches: ReturnType<typeof searchesFromFindJournal>,
) {
  return {
    listingsByVin: listingFactsFromState(state),
    budgetUsd,
    maxRadiusMi: state.shopperFacts.radiusMi,
    radiusWidenAgreed: state.radiusWidenAgreed === true,
    searches,
    eligibility: eligibilityFromConfirmedFacts({
      limits: state.shopperFacts.limits,
      budgetUsd,
      maxRadiusMi: state.shopperFacts.radiusMi,
      radiusWidenAgreed: state.radiusWidenAgreed === true,
    }),
  };
}

function findReviewCapacity(state: FindAgentToolState, budgetUsd?: number | null): ReviewCapacityInfo {
  const inventory = listingsForReview(state.listingsByVin, state.latestSearchVins) as unknown as Array<Record<string, unknown>>;
  const eligibility = eligibilityFromConfirmedFacts({
    limits: state.shopperFacts.limits,
    budgetUsd: budgetUsd ?? effectiveBudgetUsd(null, state.shopperFacts),
    maxRadiusMi: state.shopperFacts.radiusMi,
    radiusWidenAgreed: state.radiusWidenAgreed === true,
  });
  return reviewCapacityInfo({
    foundCount: inventory.length,
    eligibleCount: eligibleCountOf(inventory, eligibility),
    capacity: FIND_REVIEW_CAPACITY_CARS,
    perBatch: FIND_REVIEW_CAPACITY_CARS,
  });
}

/** Attempt-only evidence gate for Find submit_picks (one repair, then accept with not_checked). */
export function evaluateFindEvidenceGate(input: {
  picks: ReadonlyArray<{ vin: string }>;
  listingsByVin: ReadonlyMap<string, Listing>;
  journal: readonly FindAgentJournalEntry[];
}):
  | { ok: true; byVin: Record<string, EvidenceSourceRow[]>; acceptedWithGaps: boolean }
  | { ok: false; issues: Array<{ field: string; message: string }>; byVin: Record<string, EvidenceSourceRow[]> } {
  const listings = new Map<
    string,
    { vin: string; year: number; make: string; model: string }
  >();
  for (const [vin, listing] of input.listingsByVin) {
    listings.set(vin.toUpperCase(), {
      vin: vin.toUpperCase(),
      year: listing.year,
      make: listing.make,
      model: listing.model,
    });
  }
  return evaluateEvidenceGate({
    picks: input.picks,
    listingsByVin: listings,
    journal: evidenceJournalFromAgentJournal(input.journal),
    requiredSources: FIND_EVIDENCE_SOURCES,
    repairAlreadySent: evidenceRepairAlreadySent(input.journal),
  });
}

async function finalizeVerdict(input: {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  note: string;
  formEdits?: Record<string, unknown> | null;
  state: FindAgentToolState;
  journal: FindAgentJournalEntry[];
  priorMessages: ChatMessage[];
  mode: FindAgentModeResolved;
  budgetUsd: number | null;
  budgetProvenance?: string | null;
  bundle: AgentServFeatureBundle;
  rejections: AgentServFeatureRejection[];
}): Promise<
  | { ok: true; verdict: FindAgentVerdict; dropped: Array<{ vin: string; reason: string }> }
  | { ok: false; error: string; message: string }
> {
  const vinList = [...input.state.knownVins].slice(0, 40);
  const budgetLine =
    input.budgetUsd != null
      ? `Budget USD ceiling (${input.budgetProvenance === "user" || input.budgetProvenance === "form" ? "user" : input.budgetProvenance === "note" ? "note" : "labeled"}): ${input.budgetUsd}`
      : "Budget unknown (no user/note-labeled ceiling).";
  const finishUser = [
    "Return the final find_agent_result JSON now.",
    "picks[].vin must be copied exactly from tool listing results.",
    `Known VINs from tools: ${vinList.length ? vinList.join(", ") : "(none — pass with passReason)"}`,
    budgetLine,
  ].join("\n");

  const messages: ChatMessage[] = [
    ...input.priorMessages,
    { role: "user", content: finishUser },
  ];

  // Chat finish is schema-only with a supported reasoning_effort (never "none").
  // Extensions (Prompt Guard / Shadow) stay on /v1/responses tools mode.
  const withExtensions = chatBody({
    messages,
    model: input.bundle.model,
    jsonSchema: { name: "find_agent_result", schema: FIND_AGENT_RESULT_SCHEMA as unknown as Record<string, unknown> },
    reasoningEffort: "low",
    maxTokens: input.bundle.maxOutputTokens,
  });
  let turn = await postChat({
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    fetch: input.fetch,
    body: withExtensions,
  });
  pushServJournal({
    journal: input.journal,
    rejections: input.rejections,
    bundle: input.bundle,
    responseId: responseIdOf(turn.payload),
    latencyMs: turn.latencyMs,
    mode: input.mode,
    finishReason: turn.payload ? servFinishReason(turn.payload) : null,
    hadToolCalls: false,
    endpoint: "chat",
    turn,
  });

  // If chat rejects guard/shadow beside json_schema, keep requesting them on Responses;
  // for this chat finish only, retry schema-only WITH the feature model suffix still set,
  // and flag the exact error (never silent).
  if (!turn.ok) {
    const flagged = classifyAgentFeatureRejection({
      status: turn.status,
      payload: turn.payload,
      error: turn.error,
      endpoint: "chat",
      requestedFeatures: input.bundle.features,
    });
    if (flagged.length > 0) {
      const schemaOnly = chatBody({
        messages,
        model: input.bundle.model,
        jsonSchema: {
          name: "find_agent_result",
          schema: FIND_AGENT_RESULT_SCHEMA as unknown as Record<string, unknown>,
        },
      });
      turn = await postChat({
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        fetch: input.fetch,
        body: schemaOnly,
      });
      pushServJournal({
        journal: input.journal,
        rejections: input.rejections,
        bundle: input.bundle,
        responseId: responseIdOf(turn.payload),
        latencyMs: turn.latencyMs,
        mode: input.mode,
        finishReason: turn.payload ? servFinishReason(turn.payload) : null,
        hadToolCalls: false,
        endpoint: "chat",
        turn,
      });
      input.journal.push({
        kind: "tool",
        name: "_feature_flag",
        args: { phase: "chat_finish_schema_only_retry", flagged },
        summary: formatFeatureRejectionFlags(flagged).join(" | "),
        ok: false,
      });
    }
  }

  if (!turn.ok) {
    return {
      ok: false,
      error: "serv_http",
      message: turn.error || `SERV finish call failed (HTTP ${turn.status}).`,
    };
  }

  const text = messageText(turn.payload, "structured");
  let validated = validateFindAgentVerdict(parseJsonObject(text));
  if (!validated.ok) {
    const repairBody = chatBody({
      messages: [
        ...messages,
        { role: "assistant", content: text || "{}" },
        {
          role: "user",
          content: JSON.stringify({
            validationError: {
              message: "Previous reply failed validation. Fix these issues and return JSON only.",
              issues: validated.issues,
            },
          }),
        },
      ],
      model: input.bundle.model,
      jsonSchema: {
        name: "find_agent_result",
        schema: FIND_AGENT_RESULT_SCHEMA as unknown as Record<string, unknown>,
      },
    });
    const repair = await postChat({
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      fetch: input.fetch,
      body: repairBody,
    });
    pushServJournal({
      journal: input.journal,
      rejections: input.rejections,
      bundle: input.bundle,
      responseId: responseIdOf(repair.payload),
      latencyMs: repair.latencyMs,
      mode: input.mode,
      finishReason: repair.payload ? servFinishReason(repair.payload) : null,
      hadToolCalls: false,
      endpoint: "chat",
      turn: repair,
    });
    if (!repair.ok) {
      return {
        ok: false,
        error: "serv_repair_http",
        message: repair.error || `SERV repair call failed (HTTP ${repair.status}).`,
      };
    }
    const repairText = messageText(repair.payload, "structured");
    validated = validateFindAgentVerdict(parseJsonObject(repairText));
    if (!validated.ok) {
      return {
        ok: false,
        error: "verdict_validation_failed",
        message: validated.issues.map((i) => i.message).join("; "),
      };
    }
  }

  const searches = searchesFromFindJournal(input.journal);
  let gated = validateFindSubmitPicks(
    validated.verdict,
    submitPickGateOpts(input.state, input.budgetUsd, searches),
  );
  if (!gated.ok) {
    const repairBody = chatBody({
      messages: [
        ...messages,
        { role: "assistant", content: text || "{}" },
        {
          role: "user",
          content: boundaryRepairMessage({
            issues: gated.issues,
            searches,
            hint: "Return corrected find_agent_result JSON only. Prefer submit_picks / submit_nothing_fits on the tools path.",
          }),
        },
      ],
      model: input.bundle.model,
      jsonSchema: {
        name: "find_agent_result",
        schema: FIND_AGENT_RESULT_SCHEMA as unknown as Record<string, unknown>,
      },
    });
    const repair = await postChat({
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      fetch: input.fetch,
      body: repairBody,
    });
    pushServJournal({
      journal: input.journal,
      rejections: input.rejections,
      bundle: input.bundle,
      responseId: responseIdOf(repair.payload),
      latencyMs: repair.latencyMs,
      mode: input.mode,
      finishReason: repair.payload ? servFinishReason(repair.payload) : null,
      hadToolCalls: false,
      endpoint: "chat",
      turn: repair,
    });
    if (!repair.ok) {
      return {
        ok: false,
        error: "serv_repair_http",
        message: repair.error || `SERV boundary repair failed (HTTP ${repair.status}).`,
      };
    }
    const repaired = validateFindAgentVerdict(parseJsonObject(messageText(repair.payload, "structured")));
    if (!repaired.ok) {
      return {
        ok: false,
        error: "verdict_validation_failed",
        message: FIND_COULD_NOT_FINISH,
      };
    }
    gated = validateFindSubmitPicks(
      repaired.verdict,
      submitPickGateOpts(input.state, input.budgetUsd, searchesFromFindJournal(input.journal)),
    );
    if (!gated.ok) {
      return {
        ok: false,
        error: "verdict_incomplete",
        message: FIND_COULD_NOT_FINISH,
      };
    }
  }
  const guarded = applyFindAgentGuardrails(gated.verdict, {
    allowedVins: input.state.knownVins,
    budgetUsd: input.budgetUsd,
  });
  return {
    ok: true,
    verdict: enrichFindRelaxed(guarded.verdict, input.journal),
    dropped: guarded.dropped,
  };
}

function findLoopMeta(bundle: AgentServFeatureBundle, rejections: AgentServFeatureRejection[]) {
  return {
    featureRejections: [...rejections],
    featureFlags: formatFeatureRejectionFlags(rejections),
    servFeatures: journalFromBundle(bundle, { featureRejections: rejections, endpoint: "responses" }),
  };
}

function findReviewReadyResult(input: {
  requestedMode: FindAgentMode;
  toolRounds: number;
  journal: FindAgentJournalEntry[];
  state: FindAgentToolState;
  bundle: AgentServFeatureBundle;
  rejections: AgentServFeatureRejection[];
  depsBudget?: number | null;
}): FindAgentLoopReviewReady {
  return {
    ok: false,
    reviewReady: true,
    verdictReached: false,
    agentMode: "tools",
    requestedMode: input.requestedMode,
    toolRounds: input.toolRounds,
    journal: input.journal,
    knownVins: [...input.state.knownVins],
    listingsByVin: input.state.listingsByVin,
    reviewVins: (input.state.triageVins ?? []).map((vin) => vin.trim().toUpperCase()).filter(Boolean),
    triageChecks: input.state.triageChecks ?? {},
    reviewCapacity: findReviewCapacity(input.state, input.depsBudget),
    searchCenter: input.state.searchCenter ?? null,
    shopperFacts: { ...input.state.shopperFacts },
    ...findLoopMeta(input.bundle, input.rejections),
  };
}


async function runToolsMode(input: {
  note: string;
  formEdits?: Record<string, unknown> | null;
  deps: FindAgentLoopDeps;
  toolDeps: FindAgentToolDeps;
  state: FindAgentToolState;
  journal: FindAgentJournalEntry[];
  maxRounds: number;
  baseUrl: string;
  fetchImpl: typeof fetch;
  deadline?: AgentLoopDeadline | null;
  resume?: {
    toolRounds: number;
    roundsCompleted: number;
    responsesInput: ResponsesInputItem[] | null;
    messages: ChatMessage[] | null;
    submitNudgeSent: boolean;
    capacityRefineNudgeSent?: boolean;
    selectionHop?: boolean;
    forceTerminalTool?: boolean;
    firstTurn: boolean;
    featureRejections: AgentServFeatureRejection[];
  } | null;
}): Promise<FindAgentLoopResult> {
  const requestedMode = resolveFindAgentMode(process.env);
  const rejections: AgentServFeatureRejection[] = [...(input.resume?.featureRejections ?? [])];
  const instructions = systemPrompt(input.note, input.formEdits);
  const requestContext = findAgentRequestContextMessage(input.note, input.formEdits);
  const seedUser =
    "Search for cars that fit the shopper. Call tools as needed (parallel OK). When ready, call submit_picks with the final verdict — do not invent VINs.";
  // Chat transcript kept only as a safety-net finish path if submit_picks never lands.
  const finishMessages: ChatMessage[] = input.resume?.messages?.length
    ? [...input.resume.messages]
    : [
        { role: "system", content: instructions },
        { role: "user", content: requestContext },
        { role: "user", content: seedUser },
      ];
  const applicationTools = findAgentResponsesTools();
  let responsesInput: ResponsesInputItem[] = input.resume?.responsesInput?.length
    ? [...input.resume.responsesInput]
    : [responsesUserMessage(requestContext), responsesUserMessage(seedUser)];
  let toolRounds = input.resume?.toolRounds ?? 0;
  let firstTurn = input.resume?.firstTurn ?? true;
  let submitNudgeSent = input.resume?.submitNudgeSent ?? false;
  let capacityRefineNudgeSent = input.resume?.capacityRefineNudgeSent === true;
  let selectionHop = input.resume?.selectionHop === true;
  let forceTerminalTool = input.resume?.forceTerminalTool === true || selectionHop;
  // Under graph mode, successful triage hands off to one F_SHORTLIST + F_DECIDE, never the select loop.
  let handoffToReview = false;
  let firstTurnRetries = 0;
  let requireToolChoice = false;
  const startRound = input.resume?.roundsCompleted ?? 0;
  let latestBundle = buildAgentServFeatureBundle({
    product: "find",
    step: resolveAgentServStep({
      requireBriefConfirm: input.state.requireBriefConfirm === true,
      briefConfirmed: input.state.briefConfirmed === true,
      searchCount: searchesFromFindJournal(input.journal).length,
      submitNudgeSent,
      selectionHop,
    }),
    includePromptGuard: firstTurn,
    servVerdictFeatures: input.deps.servVerdictFeatures ?? "on",
  });

  for (let round = startRound; round < input.maxRounds; round += 1) {
    if (!agentLoopMayStartServCall(input.deadline)) {
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      return {
        ok: false,
        continue: true,
        error: AGENT_LOOP_BUDGET_CONTINUE,
        message:
          "Agentic Find loop paused under the request time budget; continue on the next decide call.",
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
    }
    const step = resolveAgentServStep({
      requireBriefConfirm: input.state.requireBriefConfirm === true,
      briefConfirmed: input.state.briefConfirmed === true,
      searchCount: searchesFromFindJournal(input.journal).length,
      submitNudgeSent,
      selectionHop,
    });
    const bundle = buildAgentServFeatureBundle({
      product: "find",
      step,
      includePromptGuard: firstTurn,
      servVerdictFeatures: input.deps.servVerdictFeatures ?? "on",
    });
    latestBundle = bundle;
    const body = responsesBody({
      instructions,
      input: responsesInput,
      applicationTools,
      bundle,
      toolChoice: selectionHop || forceTerminalTool || requireToolChoice ? "required" : "auto",
    });
    const turn = await routeLoopTurn({
      product: "find",
      servStep: step,
      selectionHop,
      forceTerminalTool,
      apiKey: input.deps.servKey,
      baseUrl: input.baseUrl,
      fetch: input.fetchImpl,
      body,
      handover: {
        eligibility: eligibilityFromConfirmedFacts({
          limits: input.state.shopperFacts.limits,
          budgetUsd: effectiveBudgetUsd(input.deps.budgetUsd, input.state.shopperFacts),
          maxRadiusMi: input.state.shopperFacts.radiusMi,
          radiusWidenAgreed: input.state.radiusWidenAgreed === true,
        }),
        factsByVin: listingFactsFromState(input.state),
        reviewVins: input.state.triageVins ?? input.state.latestSearchVins,
        carsSeen: input.state.listingsByVin.size,
      },
    });
    const journalBundle = turn.graph ? { ...bundle, model: `graph:${turn.graph.graphId}` } : bundle;
    const output = turn.ok ? responsesOutputOf(turn.payload) : null;
    const calls = turn.ok ? extractResponsesFunctionCalls(output) : [];
    pushServJournal({
      journal: input.journal,
      rejections,
      bundle: journalBundle,
      responseId: responseIdOf(turn.payload),
      latencyMs: turn.latencyMs,
      mode: "tools",
      finishReason: turn.payload ? servFinishReason(turn.payload) : null,
      hadToolCalls: calls.length > 0,
      endpoint: "responses",
      turn,
    });

    if (!turn.ok) {
      const eligibility = eligibilityFromConfirmedFacts({
        limits: input.state.shopperFacts.limits,
        budgetUsd: effectiveBudgetUsd(input.deps.budgetUsd, input.state.shopperFacts),
        maxRadiusMi: input.state.shopperFacts.radiusMi,
        radiusWidenAgreed: input.state.radiusWidenAgreed === true,
      });
      const eligible = listingsPassingHardLimitsLogged("find", input.state.listingsByVin.values(), eligibility);
      if (
        loopGraphsEnabled("find") &&
        canTriageAfterSearchGraphFailure({ step, eligibleCount: eligible.length })
      ) {
        const stopped = turn.searchPhaseEnded
          ? searchPhaseBoundNote(eligible.length)
          : searchStoppedEarlyNote(eligible.length);
        const triaged = await applyFindSearchTriage({
          state: input.state,
          journal: input.journal,
          deps: input.deps,
          fetchImpl: input.fetchImpl,
          baseUrl: input.baseUrl,
          searchStoppedEarly: stopped,
        });
        if (triaged.ok) {
          input.journal.push({
            kind: "tool",
            name: "search_stopped_early",
            args: { cars: eligible.length, error: turn.error },
            summary: stopped.message,
            ok: true,
          });
          return findReviewReadyResult({
            requestedMode,
            toolRounds,
            journal: input.journal,
            state: input.state,
            bundle: latestBundle,
            rejections,
            depsBudget: input.deps.budgetUsd,
          });
        }
        return {
          ok: false,
          agentMode: "tools",
          requestedMode,
          toolRounds,
          verdictReached: false,
          error: triaged.error,
          message: `${SEARCH_STOPPED_EARLY_SHOPPER} ${triaged.message}`,
          reviewCapacity: triaged.reviewCapacity,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          shopperFacts: { ...input.state.shopperFacts },
          ...findLoopMeta(latestBundle, rejections),
        };
      }
      return {
        ok: false,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        error: turn.timedOut ? FIND_SERV_TIMEOUT : "serv_http",
        message: turn.error || `SERV tools call failed (HTTP ${turn.status}).`,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    if (turn.shortlistContinue) {
      toolRounds += 1;
      responsesInput = appendResponsesToolRound({
        priorInput: responsesInput,
        responseOutput: output,
        outputs: calls.map((call) => ({
          callId: call.callId,
          output: {
            ok: true,
            status: "shortlist_batch_carried",
            message:
              "This batch finished in time. Its picks (if any) are carried into the next batch. This is not the final shortlist.",
            next: turn.shortlistContinue,
          },
        })),
      });
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      return {
        ok: false,
        continue: true,
        error: AGENT_LOOP_BUDGET_CONTINUE,
        message:
          "More cars that meet the brief still need a review. Continuing on the next search step.",
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    if (
      firstTurn &&
      calls.length === 0 &&
      !(loopGraphsEnabled("find") && step === "search" && turn.graph)
    ) {
      // A first reply without a function call never ends the chat: retry (the later retry forces a tool
      // call), then treat a real text answer as a normal chat message, else ask the shopper to resend.
      // A graph turn is a whole billed run: never re-run the same input (its reply below is used as is).
      // F_SEARCH finishes with a plain-text note: that is a search handoff, not a question.
      if (!turn.graph && firstTurnRetries < FIRST_TURN_MAX_RETRIES && agentLoopMayStartServCall(input.deadline)) {
        firstTurnRetries += 1;
        if (firstTurnRetries >= 2) requireToolChoice = true;
        continue;
      }
      const reply = noToolReplyOf(turn.payload);
      if (!reply.text) {
        // Nothing usable: keep the error code (auto mode may still fall back to next_action), with a plain message.
        return {
          ok: false,
          agentMode: "tools",
          requestedMode,
          toolRounds,
          verdictReached: false,
          error: "tools_unsupported_or_empty",
          message: FIRST_TURN_RETRY_MESSAGE,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          ...findLoopMeta(latestBundle, rejections),
        };
      }
      const question = reply.text;
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      checkpoint.pendingAskCallId = null;
      checkpoint.pendingAskQuestion = question;
      return {
        ok: false,
        awaitUser: true as const,
        awaitKind: "ask" as const,
        question,
        message: question,
        agentMode: "tools" as const,
        requestedMode,
        toolRounds,
        verdictReached: false as const,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        featureRejections: rejections,
        featureFlags: [] as string[],
        servFeatures: null,
      };
    }
    firstTurn = false;

    if (calls.length === 0) {
      const searchesSoFar = searchesFromFindJournal(input.journal);
      if (loopGraphsEnabled("find") && searchesDocumented(searchesSoFar)) {
        const triaged = await applyFindSearchTriage({
          state: input.state,
          journal: input.journal,
          deps: input.deps,
          fetchImpl: input.fetchImpl,
          baseUrl: input.baseUrl,
        });
        if (!triaged.ok) {
          return {
            ok: false,
            agentMode: "tools",
            requestedMode,
            toolRounds,
            verdictReached: false,
            error: triaged.error,
            message: triaged.message,
            reviewCapacity: triaged.reviewCapacity,
            journal: input.journal,
            knownVins: [...input.state.knownVins],
            listingsByVin: input.state.listingsByVin,
            shopperFacts: { ...input.state.shopperFacts },
            ...findLoopMeta(latestBundle, rejections),
          };
        }
        // Graph mode: one F_SHORTLIST + F_DECIDE, not the old select loop.
          return findReviewReadyResult({
            requestedMode,
            toolRounds,
            journal: input.journal,
            state: input.state,
            bundle: latestBundle,
            rejections,
            depsBudget: input.deps.budgetUsd,
          });
      }
      if (!submitNudgeSent) {
        // One repair: require a tool on the current hop. Do not set
        // selectionHop on a bare search with no inventory — that would skip
        // F_SEARCH (F_SHORTLIST cannot call search_listings). After search
        // has run, F_SEARCH has no submit_* tools, so hand off to F_SHORTLIST.
        // On plain SERV, still leave selectionHop off so Kronos/etc. do not attach.
        submitNudgeSent = true;
        forceTerminalTool = true;
        if (loopGraphsEnabled("find") && searchesDocumented(searchesSoFar)) {
          selectionHop = true;
        }
        responsesInput = [
          ...responsesInput,
          responsesUserMessage(
            `${FIND_TERMINAL_NUDGE}\n${boundaryRepairMessage({
              issues: ["Missing terminal tool call."],
              searches: searchesSoFar,
            })}`,
          ),
        ];
        continue;
      }
      // After nudge: empty journaled inventory → honest nothing-fits (not incomplete_verdict).
      const emptyTerminal = honestEmptyNothingFitsFromJournal(input.journal);
      if (emptyTerminal) {
        return {
          ok: true,
          agentMode: "tools",
          requestedMode,
          toolRounds,
          verdictReached: true,
          verdict: emptyTerminal,
          relaxedConditions: emptyTerminal.relaxedConditions,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          listingsByVin: input.state.listingsByVin,
          droppedPicks: [],
          shopperFacts: { ...input.state.shopperFacts },
          searchCenter: input.state.searchCenter ?? null,
          ...findLoopMeta(latestBundle, rejections),
        };
      }
      // Typed terminal required — never finish via chat schema without submit_picks / submit_nothing_fits.
      const searches = searchesFromFindJournal(input.journal);
      return {
        ok: false,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        error: "missing_terminal",
        message: searchesDocumented(searches)
          ? honestNothingFitsReasonFromSearches(searches)
          : FIND_COULD_NOT_FINISH,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        listingsByVin: input.state.listingsByVin,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    // Parallel tool execution; every call_id must get a function_call_output.
    const settled = await Promise.all(
      calls.map(async (call) => {
        let args: unknown = {};
        try {
          args = JSON.parse(call.arguments || "{}") as unknown;
        } catch {
          args = {};
        }

        if (call.name === "ask_shopper") {
          const executed = await executeFindAgentTool(call.name, args, input.toolDeps, input.state);
          input.journal.push(journalSearchListingsEntry(executed, args));
          if (!executed.ok) {
            // A rejected question (confirm-in-chat, already confirmed, bad args) goes back to the model; it never pauses the shopper.
            return {
              callId: call.callId,
              name: "ask_shopper" as const,
              accepted: false as const,
              output: executed.result,
            };
          }
          const question =
            executed.ok && typeof executed.result.question === "string"
              ? executed.result.question
              : typeof (args as { question?: unknown }).question === "string"
                ? String((args as { question: string }).question)
                : "Could you share a bit more about what you need?";
          return {
            callId: call.callId,
            name: "ask_shopper" as const,
            accepted: false as const,
            askQuestion: question,
            output: {
              ok: true,
              status: "awaiting_shopper",
              message: "Paused for the shopper reply in chat.",
              question,
            },
          };
        }

        if (call.name === "submit_brief") {
          const executed = await executeFindAgentTool(call.name, args, input.toolDeps, input.state);
          input.journal.push(journalSearchListingsEntry(executed, args));
          if (!executed.ok) {
            return {
              callId: call.callId,
              name: "submit_brief" as const,
              accepted: false as const,
              output: executed.result,
            };
          }
          const brief = (executed.result as { brief?: ShopperBrief }).brief ?? null;
          const card =
            typeof (executed.result as { card?: unknown }).card === "string"
              ? String((executed.result as { card: string }).card)
              : brief
                ? formatShopperBriefCard(brief)
                : "Please confirm this search brief.";
          return {
            callId: call.callId,
            name: "submit_brief" as const,
            accepted: false as const,
            brief,
            // The shopper reads the brief in plain words; the compact card (field=value) is what SERV reads.
            askQuestion: brief ? formatShopperBriefForPeople(brief) : card,
            output: {
              ok: true,
              status: "awaiting_brief_confirm",
              message: "Paused for Confirm/Correct on the search brief.",
              brief,
              card,
            },
          };
        }

        if (call.name === "submit_picks" || call.name === "submit_nothing_fits") {
          // Kronos/Multipath/Shadow only on the dedicated selection hop.
          if (step !== "verdict") {
            if (loopGraphsEnabled("find") && searchesDocumented(searchesFromFindJournal(input.journal))) {
              const triaged = await applyFindSearchTriage({
                state: input.state,
                journal: input.journal,
                deps: input.deps,
                fetchImpl: input.fetchImpl,
                baseUrl: input.baseUrl,
              });
              if (!triaged.ok) {
                input.journal.push({
                  kind: "tool",
                  name: call.name,
                  args,
                  summary: `${call.name} deferred: ${triaged.error}`,
                  ok: false,
                });
                return {
                  callId: call.callId,
                  name: call.name as "submit_picks" | "submit_nothing_fits",
                  accepted: false as const,
                  halt: triaged,
                  output: {
                    ok: false,
                    error: triaged.error,
                    message: triaged.message,
                    reviewCapacity: triaged.reviewCapacity,
                  },
                };
              }
            }
            if (loopGraphsEnabled("find")) {
              handoffToReview = true;
              input.journal.push({
                kind: "tool",
                name: call.name,
                args,
                summary: `${call.name} deferred: the shortlist and decide graphs will review the cars`,
                ok: false,
              });
              return {
                callId: call.callId,
                name: call.name as "submit_picks" | "submit_nothing_fits",
                accepted: false as const,
                output: {
                  ok: false,
                  error: "selection_hop_required",
                  message:
                    "The shortlist and decide graphs will review the cars next.",
                },
              };
            }
            selectionHop = true;
            forceTerminalTool = true;
            input.journal.push({
              kind: "tool",
              name: call.name,
              args,
              summary: `${call.name} deferred: selection hop required`,
              ok: false,
            });
            return {
              callId: call.callId,
              name: call.name as "submit_picks" | "submit_nothing_fits",
              accepted: false as const,
              output: {
                ok: false,
                error: "selection_hop_required",
                message:
                  "Call submit_picks or submit_nothing_fits again on the final selection hop (quality features attach only there). Do not search on that hop.",
              },
            };
          }
          const budgetUsd = effectiveBudgetUsd(input.deps.budgetUsd, input.state.shopperFacts);
          const searches = searchesFromFindJournal(input.journal);
          const submitArgs =
            call.name === "submit_nothing_fits"
              ? nothingFitsVerdictFromReason(
                  typeof (args as { reason?: unknown }).reason === "string"
                    ? String((args as { reason: string }).reason)
                    : "",
                  (args as { rejectedCandidates?: unknown }).rejectedCandidates,
                  input.state.listingsByVin,
                  input.journal,
                )
              : args;
          const checked = validateFindSubmitPicks(
            submitArgs,
            {
              ...submitPickGateOpts(input.state, budgetUsd, searches),
              allowPassOnly: call.name === "submit_nothing_fits",
            },
          );
          if (!checked.ok) {
            // Plain SERV drops the selection hop so Kronos/etc. do not attach to the repair.
            // Graph routing uses selectionHop for F_SHORTLIST — keep it when loop graphs run.
            if (!loopGraphsEnabled("find")) selectionHop = false;
            forceTerminalTool = true;
            const candidateFacts = [...input.state.listingsByVin.values()]
              .slice(0, 25)
              .map((listing) => ({
                vin: listing.vin,
                year: listing.year,
                make: listing.make,
                model: listing.model,
                trim: listing.trim ?? null,
                priceUsd: listing.priceUsd ?? null,
                miles: listing.miles ?? null,
                drivetrain: listing.drivetrain ?? null,
                distanceMiles: listing.distanceMiles ?? null,
                accidentCount: listing.accidentCount ?? null,
                titleBrand: listing.titleBrand ?? null,
                usageType: listing.usageType ?? null,
              }));
            const repair = boundaryRepairMessage({
              issues: checked.issues,
              searches,
              hint:
                call.name === "submit_nothing_fits"
                  ? `Fix the reason and call submit_nothing_fits again. Use the exact VINs and listing facts below for candidates you actually considered; rejectedCandidates must contain { vin, reason } rows with a concrete, evidence-based reason. If the evidence does not establish a hard requirement, describe what is unknown rather than inventing a failure. If a candidate remains viable but needs checks, use submit_picks with action=inspect_first instead of rejecting it. Candidate facts: ${JSON.stringify(candidateFacts)}`
                  : "Fix these issues and call submit_picks or submit_nothing_fits again.",
            });
            input.journal.push({
              kind: "tool",
              name: call.name,
              args,
              summary: `${call.name} rejected: ${checked.issues.map((i) => i.message).join("; ")}`,
              ok: false,
            });
            return {
              callId: call.callId,
              name: call.name as "submit_picks" | "submit_nothing_fits",
              accepted: false as const,
              output: {
                ok: false,
                error: "validation_failed",
                issues: checked.issues,
                message: repair,
                searchJournalEvidence: searches,
              },
            };
          }
          // Attempt-only evidence gate (Find): one repair if SERV skipped a source entirely.
          if (call.name === "submit_picks" && checked.verdict.picks.length > 0 && !loopGraphsEnabled("find")) {
            const evidence = evaluateFindEvidenceGate({
              picks: checked.verdict.picks,
              listingsByVin: input.state.listingsByVin,
              journal: input.journal,
            });
            if (!evidence.ok) {
              selectionHop = false;
              forceTerminalTool = true;
              const repair = boundaryRepairMessage({
                issues: evidence.issues,
                searches,
                hint:
                  "Attempt each evidence source once for every finalist (batched VIN lists OK). Empty/error/unavailable still counts. Then call submit_picks again.",
              });
              input.journal.push({
                kind: "tool",
                name: call.name,
                args,
                summary: `submit_picks rejected: evidence_incomplete — ${evidence.issues.map((i) => i.message).join("; ")}`,
                ok: false,
              });
              return {
                callId: call.callId,
                name: "submit_picks" as const,
                accepted: false as const,
                output: {
                  ok: false,
                  error: "evidence_incomplete",
                  issues: evidence.issues,
                  message: repair,
                  sourcesCheckedByVin: evidence.byVin,
                },
              };
            }
          }
          const enriched = enrichFindRelaxed(checked.verdict, input.journal);
          input.journal.push({
            kind: "tool",
            name: call.name,
            args,
            summary: `${call.name} accepted picks=${enriched.picks.length}`,
            ok: true,
          });
          return {
            callId: call.callId,
            name: call.name as "submit_picks" | "submit_nothing_fits",
            accepted: true as const,
            verdict: enriched,
            output: {
              ok: true,
              accepted: true,
              picks: enriched.picks.length,
              message: "Verdict accepted.",
            },
          };
        }

        const executed = await executeFindAgentTool(call.name, args, input.toolDeps, input.state);
        input.journal.push(journalSearchListingsEntry(executed, args));
        const toolOutput =
          executed.name === "search_listings"
            ? attachReviewCapacity(executed.result, findReviewCapacity(input.state, input.deps.budgetUsd))
            : executed.result;
        finishMessages.push({
          role: "user",
          content: `Tool result for ${executed.name} (call_id=${call.callId}):\n${JSON.stringify(toolOutput)}`,
        });
        return {
          callId: call.callId,
          name: executed.name,
          accepted: false as const,
          output: toolOutput,
        };
      }),
    );

    toolRounds += calls.length;
    for (const row of settled) {
      const halt = (row as { halt?: { ok: true } | { ok: false; error: string; message: string; reviewCapacity?: ReviewCapacityInfo } }).halt;
      if (halt && halt.ok === false) {
        return {
          ok: false,
          agentMode: "tools",
          requestedMode,
          toolRounds,
          verdictReached: false,
          error: halt.error,
          message: halt.message,
          reviewCapacity: halt.reviewCapacity,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          listingsByVin: input.state.listingsByVin,
          shopperFacts: { ...input.state.shopperFacts },
          ...findLoopMeta(latestBundle, rejections),
        };
      }
    }
    reportRound(input.deps, input.journal, input.state);
    responsesInput = appendResponsesToolRound({
      priorInput: responsesInput,
      responseOutput: output,
      outputs: settled.map((row) => ({ callId: row.callId, output: row.output })),
    });

    if (handoffToReview && input.state.triageVins != null) {
      return findReviewReadyResult({
        requestedMode,
        toolRounds,
        journal: input.journal,
        state: input.state,
        bundle: latestBundle,
        rejections,
        depsBudget: input.deps.budgetUsd,
      });
    }

    // Auto.dev deferred under hop budget — pause before another SERV round.
    const budgetPaused = settled.some((row) => {
      const out = row.output;
      return (
        out != null &&
        typeof out === "object" &&
        !Array.isArray(out) &&
        (out as { error?: unknown }).error === AGENT_LOOP_BUDGET_CONTINUE
      );
    });
    if (budgetPaused) {
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round + 1,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      return {
        ok: false,
        continue: true,
        error: AGENT_LOOP_BUDGET_CONTINUE,
        message:
          "Agentic Find loop paused under the request time budget; continue on the next decide call.",
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    const asked = settled.find(
      (row) =>
        row.name === "ask_shopper" &&
        "askQuestion" in row &&
        typeof (row as { askQuestion?: unknown }).askQuestion === "string",
    ) as { callId: string; name: "ask_shopper"; askQuestion: string; output: unknown } | undefined;
    if (asked) {
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round + 1,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      checkpoint.pendingAskCallId = asked.callId;
      checkpoint.pendingAskQuestion = asked.askQuestion;
      return {
        ok: false,
        awaitUser: true,
        awaitKind: "ask",
        question: asked.askQuestion,
        message: asked.askQuestion,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    const briefed = settled.find((row) => {
      if (row.name !== "submit_brief") return false;
      if ("brief" in row && (row as { brief?: unknown }).brief) return true;
      const output = "output" in row ? (row as { output?: unknown }).output : null;
      return Boolean(
        output &&
          typeof output === "object" &&
          !Array.isArray(output) &&
          (output as { status?: unknown }).status === "awaiting_brief_confirm" &&
          (output as { brief?: unknown }).brief,
      );
    }) as
      | { callId: string; name: "submit_brief"; brief?: ShopperBrief; askQuestion?: string; output: unknown }
      | undefined;
    if (briefed) {
      const briefFromRow =
        briefed.brief ??
        (briefed.output && typeof briefed.output === "object" && !Array.isArray(briefed.output)
          ? ((briefed.output as { brief?: ShopperBrief }).brief ?? null)
          : null);
      const askQuestion =
        briefed.askQuestion ??
        (briefFromRow ? formatShopperBriefForPeople(briefFromRow) : "Please confirm this search brief.");
      if (!briefFromRow) {
        /* should not happen: the find() required a brief */
      } else {
      const checkpoint = buildFindCheckpoint({
        phase: "tools",
        toolRounds,
        roundsCompleted: round + 1,
        responsesInput,
        messages: finishMessages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      checkpoint.pendingBriefCallId = briefed.callId;
      checkpoint.pendingBrief = briefFromRow as unknown as Record<string, unknown>;
      checkpoint.pendingAskQuestion = askQuestion;
      checkpoint.briefConfirmed = false;
      return {
        ok: false,
        awaitUser: true,
        awaitKind: "brief",
        brief: briefFromRow,
        question: askQuestion,
        message: askQuestion,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        shopperFacts: { ...input.state.shopperFacts },
        ...findLoopMeta(latestBundle, rejections),
      };
      }
    }

    if (
      loopGraphsEnabled("find") &&
      step === "search" &&
      turn.graph &&
      searchPhaseShouldEnd(turn.graph.pauses, graphSearchMaxResumes())
    ) {
      const eligibility = eligibilityFromConfirmedFacts({
        limits: input.state.shopperFacts.limits,
        budgetUsd: effectiveBudgetUsd(input.deps.budgetUsd, input.state.shopperFacts),
        maxRadiusMi: input.state.shopperFacts.radiusMi,
        radiusWidenAgreed: input.state.radiusWidenAgreed === true,
      });
      const eligible = listingsPassingHardLimitsLogged("find", input.state.listingsByVin.values(), eligibility);
      if (canTriageAfterSearchGraphFailure({ step, eligibleCount: eligible.length })) {
        const stopped = searchPhaseBoundNote(eligible.length);
        const triaged = await applyFindSearchTriage({
          state: input.state,
          journal: input.journal,
          deps: input.deps,
          fetchImpl: input.fetchImpl,
          baseUrl: input.baseUrl,
          searchStoppedEarly: stopped,
        });
        if (triaged.ok) {
          input.journal.push({
            kind: "tool",
            name: "search_phase_bound",
            args: { cars: eligible.length, pauses: turn.graph.pauses },
            summary: stopped.message,
            ok: true,
          });
          return findReviewReadyResult({
            requestedMode,
            toolRounds,
            journal: input.journal,
            state: input.state,
            bundle: latestBundle,
            rejections,
            depsBudget: input.deps.budgetUsd,
          });
        }
        return {
          ok: false,
          agentMode: "tools",
          requestedMode,
          toolRounds,
          verdictReached: false,
          error: triaged.error,
          message: `${SEARCH_PHASE_BOUND_SHOPPER} ${triaged.message}`,
          reviewCapacity: triaged.reviewCapacity,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          shopperFacts: { ...input.state.shopperFacts },
          ...findLoopMeta(latestBundle, rejections),
        };
      }
    }

    const accepted = settled.find(
      (row) =>
        (row.name === "submit_picks" || row.name === "submit_nothing_fits") &&
        "accepted" in row &&
        row.accepted === true &&
        "verdict" in row,
    ) as
      | {
          callId: string;
          name: "submit_picks" | "submit_nothing_fits";
          accepted: true;
          verdict: FindAgentVerdict;
          output: unknown;
        }
      | undefined;
    if (accepted) {
      return {
        ok: true,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: true,
        verdict: accepted.verdict,
        relaxedConditions: accepted.verdict.relaxedConditions,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        listingsByVin: input.state.listingsByVin,
        droppedPicks: [],
        shopperFacts: { ...input.state.shopperFacts },
        searchCenter: input.state.searchCenter ?? null,
        ...findLoopMeta(latestBundle, rejections),
      };
    }
  }

  {
    const emptyTerminal = honestEmptyNothingFitsFromJournal(input.journal);
    if (emptyTerminal) {
      return {
        ok: true,
        agentMode: "tools",
        requestedMode,
        toolRounds,
        verdictReached: true,
        verdict: emptyTerminal,
        relaxedConditions: emptyTerminal.relaxedConditions,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        listingsByVin: input.state.listingsByVin,
        droppedPicks: [],
        shopperFacts: { ...input.state.shopperFacts },
        searchCenter: input.state.searchCenter ?? null,
        ...findLoopMeta(latestBundle, rejections),
      };
    }
    const searches = searchesFromFindJournal(input.journal);
    return {
      ok: false,
      agentMode: "tools",
      requestedMode,
      toolRounds,
      verdictReached: false,
      error: "missing_terminal",
      message: searchesDocumented(searches)
        ? honestNothingFitsReasonFromSearches(searches)
        : FIND_COULD_NOT_FINISH,
      journal: input.journal,
      knownVins: [...input.state.knownVins],
      shopperFacts: { ...input.state.shopperFacts },
      ...findLoopMeta(latestBundle, rejections),
    };
  }
}

async function runNextActionMode(input: {
  note: string;
  formEdits?: Record<string, unknown> | null;
  deps: FindAgentLoopDeps;
  toolDeps: FindAgentToolDeps;
  state: FindAgentToolState;
  journal: FindAgentJournalEntry[];
  maxRounds: number;
  baseUrl: string;
  fetchImpl: typeof fetch;
  deadline?: AgentLoopDeadline | null;
  resume?: {
    toolRounds: number;
    roundsCompleted: number;
    responsesInput: ResponsesInputItem[] | null;
    messages: ChatMessage[] | null;
    submitNudgeSent: boolean;
    selectionHop?: boolean;
    firstTurn: boolean;
    featureRejections: AgentServFeatureRejection[];
  } | null;
}): Promise<FindAgentLoopResult> {
  const requestedMode = resolveFindAgentMode(process.env);
  const rejections: AgentServFeatureRejection[] = [...(input.resume?.featureRejections ?? [])];
  const stable = findAgentStableInstructions();
  const requestContext = findAgentRequestContextMessage(input.note, input.formEdits);
  const messages: ChatMessage[] = input.resume?.messages?.length
    ? [...input.resume.messages]
    : [
        {
          role: "system",
          content: [
            stable,
            "Each turn return JSON with action search or finish.",
            "search runs search_listings with the provided filters.",
            "finish must include the find_agent_result fields (summary, confidence, picks, relaxedConditions, passReason).",
          ].join(" "),
        },
        { role: "user", content: requestContext },
        { role: "user", content: "Begin. Prefer a focused search first." },
      ];
  let toolRounds = input.resume?.toolRounds ?? 0;
  const startRound = input.resume?.roundsCompleted ?? 0;
  let firstTurn = input.resume?.firstTurn ?? true;
  let submitNudgeSent = input.resume?.submitNudgeSent ?? false;
  let selectionHop = input.resume?.selectionHop === true;
  const forceTerminalTool = false;
  let latestBundle = buildAgentServFeatureBundle({
    product: "find",
    step: resolveAgentServStep({
      requireBriefConfirm: input.state.requireBriefConfirm === true,
      briefConfirmed: input.state.briefConfirmed === true,
      searchCount: searchesFromFindJournal(input.journal).length,
      submitNudgeSent,
      selectionHop,
    }),
    includePromptGuard: firstTurn,
    servVerdictFeatures: input.deps.servVerdictFeatures ?? "on",
  });

  const nextActionBody = (msgs: ChatMessage[], bundle: AgentServFeatureBundle) =>
    chatBody({
      messages: msgs,
      model: bundle.model,
      // Schema-only chat; never function tools + never reasoning_effort "none".
      jsonSchema: {
        name: "find_agent_next_action",
        schema: FIND_AGENT_NEXT_ACTION_SCHEMA as unknown as Record<string, unknown>,
      },
      reasoningEffort: "low",
      maxTokens: bundle.maxOutputTokens,
    });

  for (let round = startRound; round < input.maxRounds; round += 1) {
    const step = resolveAgentServStep({
      requireBriefConfirm: input.state.requireBriefConfirm === true,
      briefConfirmed: input.state.briefConfirmed === true,
      searchCount: searchesFromFindJournal(input.journal).length,
      submitNudgeSent,
      selectionHop,
    });
    const bundle = buildAgentServFeatureBundle({
      product: "find",
      step,
      includePromptGuard: firstTurn,
      servVerdictFeatures: input.deps.servVerdictFeatures ?? "on",
    });
    latestBundle = bundle;
    if (!agentLoopMayStartServCall(input.deadline)) {
      const checkpoint = buildFindCheckpoint({
        phase: "next_action",
        toolRounds,
        roundsCompleted: round,
        responsesInput: [],
        messages,
        journal: input.journal,
        state: input.state,
        submitNudgeSent,
        capacityRefineNudgeSent: false,
        selectionHop,
        forceTerminalTool,
        firstTurn,
        featureRejections: rejections,
      });
      return {
        ok: false,
        continue: true,
        error: AGENT_LOOP_BUDGET_CONTINUE,
        message:
          "Agentic Find loop paused under the request time budget; continue on the next decide call.",
        agentMode: "next_action",
        requestedMode,
        toolRounds,
        verdictReached: false,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        checkpoint,
        ...findLoopMeta(latestBundle, rejections),
      };
    }
    let body = nextActionBody(messages, bundle);
    let turn = await postChat({
      apiKey: input.deps.servKey,
      baseUrl: input.baseUrl,
      fetch: input.fetchImpl,
      body,
    });
    pushServJournal({
      journal: input.journal,
      rejections,
      bundle,
      responseId: responseIdOf(turn.payload),
      latencyMs: turn.latencyMs,
      mode: "next_action",
      finishReason: turn.payload ? servFinishReason(turn.payload) : null,
      hadToolCalls: false,
      endpoint: "chat",
      turn,
    });
    firstTurn = false;
    if (!turn.ok) {
      const flagged = classifyAgentFeatureRejection({
        status: turn.status,
        payload: turn.payload,
        error: turn.error,
        endpoint: "chat",
        requestedFeatures: bundle.features,
      });
      if (flagged.length > 0) {
        // Schema-only retry keeps the feature model suffix; flag the tool rejection.
        body = chatBody({
          messages,
          model: bundle.model,
          jsonSchema: {
            name: "find_agent_next_action",
            schema: FIND_AGENT_NEXT_ACTION_SCHEMA as unknown as Record<string, unknown>,
          },
          maxTokens: bundle.maxOutputTokens,
        });
        turn = await postChat({
          apiKey: input.deps.servKey,
          baseUrl: input.baseUrl,
          fetch: input.fetchImpl,
          body,
        });
        pushServJournal({
          journal: input.journal,
          rejections,
          bundle,
          responseId: responseIdOf(turn.payload),
          latencyMs: turn.latencyMs,
          mode: "next_action",
          finishReason: turn.payload ? servFinishReason(turn.payload) : null,
          hadToolCalls: false,
          endpoint: "chat",
          turn,
        });
        input.journal.push({
          kind: "tool",
          name: "_feature_flag",
          args: { phase: "next_action_schema_only_retry", flagged },
          summary: formatFeatureRejectionFlags(flagged).join(" | "),
          ok: false,
        });
      }
    }
    if (!turn.ok) {
      return {
        ok: false,
        agentMode: "next_action",
        requestedMode,
        toolRounds,
        verdictReached: false,
        error: turn.timedOut ? FIND_SERV_TIMEOUT : "serv_http",
        message: turn.error || `SERV next_action call failed (HTTP ${turn.status}).`,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        ...findLoopMeta(latestBundle, rejections),
      };
    }

    const text = messageText(turn.payload, "structured");
    let parsed = parseJsonObject(text);
    if (!parsed || typeof parsed !== "object") {
      const repairBody = chatBody({
        messages: [
          ...messages,
          { role: "assistant", content: text || "{}" },
          {
            role: "user",
            content: JSON.stringify({
              validationError: {
                message: "Previous reply was not valid JSON for find_agent_next_action. Fix and return JSON only.",
                issues: [{ field: "action", message: "Expected search|finish object." }],
              },
            }),
          },
        ],
        model: bundle.model,
        jsonSchema: {
          name: "find_agent_next_action",
          schema: FIND_AGENT_NEXT_ACTION_SCHEMA as unknown as Record<string, unknown>,
        },
      });
      const repair = await postChat({
        apiKey: input.deps.servKey,
        baseUrl: input.baseUrl,
        fetch: input.fetchImpl,
        body: repairBody,
      });
      pushServJournal({
        journal: input.journal,
        rejections,
        bundle,
        responseId: responseIdOf(repair.payload),
        latencyMs: repair.latencyMs,
        mode: "next_action",
        finishReason: repair.payload ? servFinishReason(repair.payload) : null,
        hadToolCalls: false,
        endpoint: "chat",
        turn: repair,
      });
      if (!repair.ok) {
        return {
          ok: false,
          agentMode: "next_action",
          requestedMode,
          toolRounds,
          verdictReached: false,
          error: "serv_repair_http",
          message: repair.error || `SERV next_action repair failed (HTTP ${repair.status}).`,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          ...findLoopMeta(bundle, rejections),
        };
      }
      parsed = parseJsonObject(messageText(repair.payload, "structured"));
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        agentMode: "next_action",
        requestedMode,
        toolRounds,
        verdictReached: false,
        error: "next_action_parse",
        message: "Could not parse next_action JSON.",
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        ...findLoopMeta(bundle, rejections),
      };
    }

    const row = parsed as Record<string, unknown>;
    const action = typeof row.action === "string" ? row.action.trim().toLowerCase() : "";
    messages.push({ role: "assistant", content: JSON.stringify(parsed) });

    if (action === "search") {
      const searchArgs = parseSearchListingsArgs(row);
      const argsValue = searchArgs.ok ? searchArgs.value : row;
      const executed = await executeFindAgentTool(
        "search_listings",
        argsValue,
        input.toolDeps,
        input.state,
      );
      toolRounds += 1;
      input.journal.push(journalSearchListingsEntry(executed, argsValue));
      reportRound(input.deps, input.journal, input.state);
      messages.push({
        role: "user",
        content: `Tool result for search_listings:\n${JSON.stringify(executed.result)}\nContinue with action search or finish.`,
      });
      if (toolResultIsRequestBudget(executed)) {
        const checkpoint = buildFindCheckpoint({
          phase: "next_action",
          toolRounds,
          roundsCompleted: round + 1,
          responsesInput: [],
          messages,
          journal: input.journal,
          state: input.state,
          submitNudgeSent: false,
          capacityRefineNudgeSent: false,
          selectionHop,
          forceTerminalTool: false,
          firstTurn: false,
          featureRejections: rejections,
        });
        return {
          ok: false,
          continue: true,
          error: AGENT_LOOP_BUDGET_CONTINUE,
          message:
            "Agentic Find loop paused under the request time budget; continue on the next decide call.",
          agentMode: "next_action",
          requestedMode,
          toolRounds,
          verdictReached: false,
          journal: input.journal,
          knownVins: [...input.state.knownVins],
          checkpoint,
          ...findLoopMeta(bundle, rejections),
        };
      }
      continue;
    }

    if (action === "finish") {
      let validated = validateFindAgentVerdict(parsed);
      if (!validated.ok) {
        const repairBody = chatBody({
          messages: [
            ...messages,
            {
              role: "user",
              content: JSON.stringify({
                validationError: {
                  message: "Finish payload failed validation. Return a corrected finish action JSON.",
                  issues: validated.issues,
                },
              }),
            },
          ],
          model: bundle.model,
          jsonSchema: {
            name: "find_agent_next_action",
            schema: FIND_AGENT_NEXT_ACTION_SCHEMA as unknown as Record<string, unknown>,
          },
        });
        const repair = await postChat({
          apiKey: input.deps.servKey,
          baseUrl: input.baseUrl,
          fetch: input.fetchImpl,
          body: repairBody,
        });
        pushServJournal({
          journal: input.journal,
          rejections,
          bundle,
          responseId: responseIdOf(repair.payload),
          latencyMs: repair.latencyMs,
          mode: "next_action",
          finishReason: repair.payload ? servFinishReason(repair.payload) : null,
          hadToolCalls: false,
          endpoint: "chat",
          turn: repair,
        });
        if (!repair.ok) {
          return {
            ok: false,
            agentMode: "next_action",
            requestedMode,
            toolRounds,
            verdictReached: false,
            error: "serv_repair_http",
            message: repair.error || "SERV finish repair failed.",
            journal: input.journal,
            knownVins: [...input.state.knownVins],
            ...findLoopMeta(bundle, rejections),
          };
        }
        const repaired = parseJsonObject(messageText(repair.payload, "structured"));
        validated = validateFindAgentVerdict(repaired);
        if (!validated.ok) {
          return {
            ok: false,
            agentMode: "next_action",
            requestedMode,
            toolRounds,
            verdictReached: false,
            error: "verdict_validation_failed",
            message: validated.issues.map((i) => i.message).join("; "),
            journal: input.journal,
            knownVins: [...input.state.knownVins],
            ...findLoopMeta(bundle, rejections),
          };
        }
      }

      const searches = searchesFromFindJournal(input.journal);
      const gated = validateFindSubmitPicks(
        validated.verdict,
        submitPickGateOpts(input.state, input.deps.budgetUsd ?? null, searches),
      );
      if (!gated.ok) {
        messages.push({
          role: "user",
          content: boundaryRepairMessage({
            issues: gated.issues,
            searches,
            hint: "Finish verdict incomplete. Return a corrected finish action JSON (or keep searching).",
          }),
        });
        continue;
      }
      const guarded = applyFindAgentGuardrails(gated.verdict, {
        allowedVins: input.state.knownVins,
        budgetUsd: input.deps.budgetUsd ?? null,
      });
      const enriched = enrichFindRelaxed(guarded.verdict, input.journal);
      return {
        ok: true,
        agentMode: "next_action",
        requestedMode,
        toolRounds,
        verdictReached: true,
        verdict: enriched,
        relaxedConditions: enriched.relaxedConditions,
        journal: input.journal,
        knownVins: [...input.state.knownVins],
        listingsByVin: input.state.listingsByVin,
        droppedPicks: guarded.dropped,
        shopperFacts: { ...input.state.shopperFacts },
        searchCenter: input.state.searchCenter ?? null,
        ...findLoopMeta(bundle, rejections),
      };
    }

    messages.push({
      role: "user",
      content: 'action must be "search" or "finish". Try again.',
    });
  }

  return {
    ok: false,
    agentMode: "next_action",
    requestedMode,
    toolRounds,
    verdictReached: false,
    error: "max_rounds",
    message: `Hit runaway guard maxRounds=${input.maxRounds}.`,
    journal: input.journal,
    knownVins: [...input.state.knownVins],
    ...findLoopMeta(latestBundle, rejections),
  };
}

/**
 * Run the Find agentic SERV loop.
 * maxRounds is a runaway guard only — not a wall-clock timeout.
 * Pass `deadline` + prior `checkpoint` to step across Hobby 300s requests.
 */
export async function runFindAgentLoop(input: {
  note: string;
  mode?: FindAgentMode;
  formEdits?: Record<string, unknown> | null;
  deps: FindAgentLoopDeps;
  maxRounds?: number;
  /** Per-request wall budget. When nearly spent, returns continue + checkpoint. */
  deadline?: AgentLoopDeadline | null;
  /** Resume mid-loop state from a prior request. */
  checkpoint?: AgentLoopCheckpoint | null;
  /** When true, create a fresh deadline for this request (default). */
  budgetMs?: number;
  /** Shopper reply after ask_shopper — injected into the same conversation. */
  shopperReply?: string | null;
  /** Shopper confirmed the pending submit_brief card. */
  briefConfirmed?: boolean;
  /** Chat path: reject search_listings / submit_picks until the brief is confirmed. */
  requireBriefConfirm?: boolean;
}): Promise<FindAgentLoopResult> {
  // On SERV graphs the loop is always the tool loop (graphs answer like a tool-calling model; no chat mode).
  const requestedMode = loopGraphsEnabled("find") ? ("tools" as const) : (input.mode ?? resolveFindAgentMode(process.env));
  const maxRounds = input.maxRounds ?? 40;
  const fetchImpl = input.deps.fetch ?? fetch;
  const baseUrl = servApiBase(input.deps.servBaseUrl);
  const restored = restoreFindStateFromCheckpoint(input.checkpoint, input.deps.seedListings);
  const journal = restored.journal;
  const state = restored.state;
  const ready = input.checkpoint?.product === "find" ? input.checkpoint.decideReady : null;
  if (ready) {
    // The search already finished in an earlier request; hand back its result unchanged (no SERV call).
    return {
      ok: true,
      agentMode: ready.agentMode as FindAgentModeResolved,
      requestedMode,
      toolRounds: ready.toolRounds,
      verdictReached: true,
      verdict: ready.verdict as unknown as FindAgentVerdict,
      relaxedConditions: ((ready.verdict as { relaxedConditions?: FindAgentRelaxedCondition[] }).relaxedConditions ?? []),
      journal,
      knownVins: [...state.knownVins],
      listingsByVin: state.listingsByVin,
      searchCenter: state.searchCenter ?? null,
      droppedPicks: ready.droppedPicks,
      featureRejections: restored.featureRejections,
      featureFlags: formatFeatureRejectionFlags(restored.featureRejections),
      servFeatures: null as unknown as AgentServFeatureJournal,
      shopperFacts: { ...state.shopperFacts },
      ...(ready.servTimedOut ? { servTimedOut: true } : {}),
    };
  }
  state.requireBriefConfirm = input.requireBriefConfirm === true;
  // Form/decide routes pass briefConfirmed without a pending card — honor that gate.
  if (input.briefConfirmed === true) state.briefConfirmed = true;
  // Provenance → constraintRoles: origin=user form keys are hard; SERV-chosen are relaxable.
  const { constraints: userFormConstraints } = constraintsFromFormEdits(
    input.note,
    input.formEdits,
  );
  state.userHardKeys = hardSearchKeysFromUserBag(userFormConstraints);
  const deadline =
    input.deadline === undefined
      ? makeAgentLoopDeadline(input.budgetMs)
      : input.deadline;
  const toolDeps: FindAgentToolDeps = {
    fetch: fetchImpl,
    autodevKey: input.deps.autodevKey,
    autodev: input.deps.autodev ?? {
      cache: new TtlCache<unknown>(),
      counter: new MemoryCounter(),
    },
    seedListings: input.deps.seedListings,
    chatTranscript: input.note,
    deadline,
  };

  const reply = typeof input.shopperReply === "string" ? input.shopperReply.trim() : "";
  let responsesInput = restored.responsesInput;
  let messages = restored.messages;
  const pendingBrief = input.checkpoint?.pendingBrief as ShopperBrief | null | undefined;
  if (input.briefConfirmed && pendingBrief && responsesInput) {
    const card = formatShopperBriefCard(pendingBrief);
    journal.push({
      kind: "tool",
      name: "submit_brief_confirmed",
      args: pendingBrief,
      summary: `submit_brief confirmed: ${pendingBrief.summary.slice(0, 80)}`,
      ok: true,
    });
    if (pendingBrief.budget.maxUsd != null) state.shopperFacts.budgetUsd = pendingBrief.budget.maxUsd;
    if (pendingBrief.zip) state.shopperFacts.zip = pendingBrief.zip;
    if (Object.prototype.hasOwnProperty.call(pendingBrief, "radiusMi")) {
      state.shopperFacts.radiusMi = pendingBrief.radiusMi;
    }
    if (pendingBrief.budgetOnly === true) state.shopperFacts.budgetOnly = true;
    if (pendingBrief.hardConstraints?.length) {
      state.shopperFacts.hardConstraints = pendingBrief.hardConstraints.map((row) => ({
        key: row.key,
        value: row.value,
      }));
    }
    // Code enforces only the structured limits the shopper confirmed on the card (never the rows' words).
    state.shopperFacts.limits = pendingBrief.limits;
    state.radiusWidenAgreed = pendingBrief.limits?.radiusWidened === true;
    responsesInput = [
      ...responsesInput,
      responsesUserMessage(
        loopGraphsEnabled("find")
          ? `Shopper CONFIRMED the search brief:\n${card}\nJournal recorded submit_brief_confirmed. Search starts now — emit every distinct search_listings you want in this pause (do not ask again, do not resubmit_brief). When the market has been covered, finish with a short plain-text note of what you searched and what you found, without choosing a car.`
          : `Shopper CONFIRMED the search brief:\n${card}\nJournal recorded submit_brief_confirmed. Search starts now — call search_listings next (do not ask again, do not resubmit_brief). Then submit_picks or submit_nothing_fits.`,
      ),
    ];
    messages = [
      ...(messages ?? []),
      { role: "user", content: `Shopper confirmed the search brief:\n${card}` },
    ];
    state.briefConfirmed = true;
    if (input.checkpoint) {
      input.checkpoint.pendingBrief = null;
      input.checkpoint.pendingBriefCallId = null;
      input.checkpoint.pendingAskQuestion = null;
      input.checkpoint.briefConfirmed = true;
      Object.assign(input.checkpoint, clearLoopPhaseFlags());
    }
  } else if (reply && pendingBrief && responsesInput) {
    responsesInput = [
      ...responsesInput,
      responsesUserMessage(
        `Shopper CORRECTED the search brief (previous card held):\n${reply}\nCall submit_brief again with an updated brief. Do not search until they confirm.`,
      ),
    ];
    messages = [
      ...(messages ?? []),
      { role: "user", content: `Shopper corrected the search brief:\n${reply}` },
    ];
    if (input.checkpoint) {
      input.checkpoint.pendingBrief = null;
      input.checkpoint.pendingBriefCallId = null;
      input.checkpoint.pendingAskQuestion = null;
      input.checkpoint.briefConfirmed = false;
    }
  } else if (reply && responsesInput) {
    const question = input.checkpoint?.pendingAskQuestion?.trim() || "your question";
    responsesInput = [
      ...responsesInput,
      responsesUserMessage(
        `Shopper replied to ask_shopper ("${question}"):\n${reply}\nIf you now have budget (or explicit no budget), location, and use — call submit_brief immediately. Do not keep asking. Do not invent facts the shopper did not state.`,
      ),
    ];
    messages = [
      ...(messages ?? []),
      { role: "user", content: `Shopper replied to ask_shopper ("${question}"):\n${reply}` },
    ];
    if (input.checkpoint) {
      input.checkpoint.pendingAskCallId = null;
      input.checkpoint.pendingAskQuestion = null;
    }
  }
  if (state.shopperFacts.budgetUsd != null && (input.deps.budgetUsd == null || input.deps.budgetUsd <= 0)) {
    input.deps.budgetUsd = state.shopperFacts.budgetUsd;
    input.deps.budgetProvenance = input.deps.budgetProvenance ?? "serv";
  }

  const searchPhaseJustOpened = Boolean(input.briefConfirmed && pendingBrief && responsesInput);
  const phaseFlags = searchPhaseJustOpened
    ? clearLoopPhaseFlags()
    : {
        submitNudgeSent: restored.submitNudgeSent,
        capacityRefineNudgeSent: restored.capacityRefineNudgeSent,
        selectionHop: restored.selectionHop,
        forceTerminalTool: restored.forceTerminalTool,
      };
  const resume = {
    toolRounds: restored.toolRounds,
    roundsCompleted: restored.roundsCompleted,
    responsesInput,
    messages,
    ...phaseFlags,
    firstTurn: restored.firstTurn,
    featureRejections: restored.featureRejections,
  };

  const shared = {
    note: input.note,
    formEdits: input.formEdits,
    deps: input.deps,
    toolDeps,
    state,
    journal,
    maxRounds,
    baseUrl,
    fetchImpl,
    deadline,
    resume: input.checkpoint ? resume : null,
  };

  const dispatch = async (): Promise<FindAgentLoopResult> => {
    // Resume sticks to the checkpoint phase when present.
    if (restored.phase === "next_action") {
      return runNextActionMode(shared);
    }
    if (restored.phase === "tools") {
      return runToolsMode(shared);
    }

    if (requestedMode === "next_action") {
      return runNextActionMode(shared);
    }

    if (requestedMode === "tools") {
      return runToolsMode(shared);
    }

    // auto: /v1/responses tools first. Fall back to schema-only chat only when the
    // Responses tools path is unsupported/empty — not on transient serv_http (keep
    // tools ownership; chat is a last resort without function tools).
    const toolsAttempt = await runToolsMode(shared);
    if (toolsAttempt.ok) return toolsAttempt;
    if ("continue" in toolsAttempt && toolsAttempt.continue) return toolsAttempt;
    if ("awaitUser" in toolsAttempt && toolsAttempt.awaitUser) return toolsAttempt;
    if ("reviewReady" in toolsAttempt && toolsAttempt.reviewReady) return toolsAttempt;
    if (!("error" in toolsAttempt)) return toolsAttempt;
    if (toolsAttempt.error !== "tools_unsupported_or_empty") {
      return toolsAttempt;
    }

    journal.push({
      kind: "tool",
      name: "_mode_fallback",
      args: { from: "tools", to: "next_action", reason: toolsAttempt.error },
      summary: `auto mode fell back to next_action after tools error=${toolsAttempt.error}`,
      ok: true,
    });

    return runNextActionMode({
      ...shared,
      // Fresh message transcript for next_action; keep tool state + journal.
      resume: null,
    });

  };
  return findSearchFailureFallback(await dispatch(), { state, requestedMode });
}

/** A finished search, parked so the next request decides with a full time budget (live Find 23). */
export type FindAgentLoopDecided = Extract<FindAgentLoopResult, { ok: true; verdictReached: true }>;

export function isFindAgentLoopDecided(result: FindAgentLoopResult): result is FindAgentLoopDecided {
  return result.ok === true && result.verdictReached === true;
}

export function findDecideCheckpoint(agent: FindAgentLoopDecided): AgentLoopCheckpoint {
  return {
    v: 1,
    product: "find",
    phase: "tools",
    toolRounds: agent.toolRounds,
    roundsCompleted: agent.toolRounds,
    responsesInput: [],
    messages: [],
    journal: agent.journal as unknown as Array<Record<string, unknown>>,
    knownVins: [...agent.knownVins],
    listingsByVin: serializeListingsByVin(agent.listingsByVin),
    submitNudgeSent: false,
    firstTurn: false,
    featureRejections: agent.featureRejections as unknown as Array<Record<string, unknown>>,
    shopperFacts: { ...agent.shopperFacts },
    briefConfirmed: true,
    searchCenter: agent.searchCenter ?? null,
    decideReady: {
      verdict: agent.verdict as unknown as Record<string, unknown>,
      droppedPicks: agent.droppedPicks,
      agentMode: agent.agentMode,
      toolRounds: agent.toolRounds,
      ...(agent.servTimedOut ? { servTimedOut: true } : {}),
    },
  };
}

/** Error code when a SERV call of the search loop got no answer within its HTTP deadline (live Find 23). */
export const FIND_SERV_TIMEOUT = "serv_timeout";

/**
 * A failed search must not hand found cars to F_DECIDE. Shown cars are only the
 * set SERV selected (triage → F_SHORTLIST → F_DECIDE). If the search or shortlist
 * did not pick, the turn fails honestly, nothing is charged, and code adds no cars.
 */
export function findSearchFailureFallback(
  result: FindAgentLoopResult,
  _ctx: { state: FindAgentToolState; requestedMode: FindAgentMode },
): FindAgentLoopResult {
  return result;
}

/** Kept for the Find 23 tests: the timeout case of findSearchFailureFallback. */
export const findTimeoutFallback = findSearchFailureFallback;

/** Journal step counts + per-request SERV usage total for eval reports. */
export function summarizeFindAgentJournal(journal: readonly FindAgentJournalEntry[]): {
  servCalls: number;
  toolCalls: number;
  toolRounds: number;
  servUsageTotal: AgentServUsageTotals;
  featuresActive: string[];
  featuresActivePerCall: string[][];
  featureRejections: string[];
  servResponseIds: string[];
} {
  let servCalls = 0;
  let toolCalls = 0;
  const usageRows: Array<AgentServCallUsage | null> = [];
  const features = new Set<string>();
  const featuresActivePerCall: string[][] = [];
  const featureRejections = new Set<string>();
  const servResponseIds: string[] = [];
  for (const entry of journal) {
    if (entry.kind === "serv") {
      servCalls += 1;
      usageRows.push(entry.usage ?? null);
      const callFeatures: string[] = [];
      for (const f of entry.features ?? []) {
        if (typeof f === "string" && f.trim()) {
          features.add(f.trim());
          callFeatures.push(f.trim());
        }
      }
      featuresActivePerCall.push(callFeatures);
      if (typeof entry.responseId === "string" && entry.responseId.trim()) {
        servResponseIds.push(entry.responseId.trim());
      }
      for (const flag of entry.featureFlags ?? []) {
        if (typeof flag === "string" && flag.includes("FEATURE_REJECTION")) {
          featureRejections.add(flag);
        }
      }
    } else if (entry.kind === "tool" && entry.name !== "_mode_fallback") {
      toolCalls += 1;
    }
  }
  return {
    servCalls,
    toolCalls,
    toolRounds: toolCalls,
    servUsageTotal: sumAgentServUsage(usageRows),
    featuresActive: [...features],
    featuresActivePerCall,
    featureRejections: [...featureRejections],
    servResponseIds,
  };
}
