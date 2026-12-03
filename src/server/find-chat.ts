/**
 * Find chat intake — one SERV conversation (ask_shopper + search tools).
 * Briefing turns stay free. Confirming the brief reserves 1 credit BEFORE search SERV;
 * commit on a chosen car; release on nothing-fits / error / no car.
 */
import { fromShopperInputEvent } from "@/domain/constraint-provenance";
import type { SearchFormEdits } from "@/domain/search-spec";
import { withGraphMode } from "@/server/serv/graph-mode";
import { plainDecisionAction } from "@/domain/find-buyer-copy";
import { honestTrim } from "@/domain/buyer-trim";
import { buildFindCarCards } from "@/domain/find-car-card";
import { FIRST_TURN_RETRY_MESSAGE } from "@/server/serv/first-turn-reply";
import { findDeliveryChargesCredit } from "@/domain/find-delivery";
import { reportCreditNote } from "@/domain/report-credit-notes";
import { gateFindPublishedResult } from "@/domain/find-publish-eligibility";
import { emptyNeed, type StructuredNeed } from "@/domain/need";
import { BRIEF_CONFIRMED_MESSAGE, CHAT_CONTINUE_PROGRESS, formatServChatTranscript, type ServChatMessage } from "@/domain/serv-chat";
import { chargeOutcomeFromAgentSettlement } from "@/domain/serv-boundary";
import { chatLimitViolation, type ShopperBrief } from "@/domain/shopper-brief";
import { makeAgentLoopDeadline } from "@/domain/agent-loop-deadline";
import { FIND_DECIDE_ROUTE_MS } from "@/domain/route-budget";
import { TtlCache } from "@/io/cache";
import { creditBalance } from "@/io/credit-book";
import type { Kv } from "@/io/kv";
import { MemoryCounter } from "@/io/quota";
import {
  findDecideCheckpoint,
  isFindAgentLoopDecided,
  runFindAgentLoop,
  summarizeFindAgentJournal,
  type FindAgentLoopReviewReady,
  type FindAgentLoopResult,
} from "@/server/find-agent/loop";
import { type FindShortlistOnceResult } from "@/server/find-agent/shortlist-once";
import { F_SCREEN_UNCONFIGURED_MESSAGE, runFindScreenOnce } from "@/server/find-agent/screen-once";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { runRequestedChecks } from "@/server/serv/triage-checks";
import type { FindAgentPick, FindAgentVerdict } from "@/domain/find-agent";
import { findCardEvidence, previewFindDecideGraphPeers, runFindGraphDecide } from "@/server/find-graph-decide";
import { comparedEvidenceNote, runComparedCarsEvidence } from "@/server/find-compared-evidence";
import { formatSourcesCheckedLine } from "@/domain/serv-evidence-gate";
import { mapFindAgentLoopToDecide, publishedShortlistKeys } from "@/server/find-agent/map-to-decide";
import {
  findSearchIdempotencyKey,
  findSearchSpendKey,
  storeFindSearchDelivery,
} from "@/server/find-search-credit";
import {
  commitSearchCreditOnDelivery,
  creditsRequiredBody,
  releaseSearchCredit,
  reserveSearchCreditBeforeServ,
  reserveTrialSearchQuota,
  searchReservationFailureBody,
  searchReservationFailureStatus,
} from "@/server/search-billing-gate";
import { emptyAgentVerdict } from "@/domain/agent-verdict-schema";
import { buyerFacingSearchFailure, isGraphDirectedCapacityText, looksLikeInternalServError, SEARCH_FIELD_TOO_BROAD_MESSAGE, SEARCH_TRIAGE_FAILED_MESSAGE } from "@/domain/buyer-facing-error";
import { listingsFromBestDeal, proofsFromServSteps, syncRunSafely } from "@/server/run-sync";
import { adoptRunUsage, currentRunUsage, withRunUsage } from "@/io/run-usage-ledger";
import type { RunUsage } from "@/domain/run-usage";
import { servStepsFromJournalCalls } from "@/server/serv/graph-call-provenance";
import { sealDeliveredRunSafely } from "@/server/seal-decision-audit";
import type { AgentLoopCheckpoint } from "@/server/serv/agent-loop-checkpoint";
import { briefForConfirmation, formatShopperBriefForPeople } from "@/domain/shopper-brief";
import { sourceAttemptsFromEvidenceRows } from "@/domain/normalized-vehicle";
import { clipBuyerText } from "@/domain/normalized-vehicle";
import { findEligibilityContextFrom, hasImplausiblePrice } from "@/domain/find-hard-eligibility";
import { SEARCH_PROGRESS_PREFIX, searchCountsFrom, searchCountsLine, searchFinishedLine, searchProgressLine } from "@/domain/search-outcome";
import { searchCountsFromHardLimits } from "@/server/serv/mode-graph-chain";
import { findChainNoPickCopy, triageFailureFromJournal, triagePickedFromJournal, type FindChainOutcome } from "@/domain/find-chain-copy";
import { shopperConstraintText } from "@/domain/shopper-brief";
import { FLIP_VIN_DECODE_BUDGET_MS, scanVinIdentityResolver, type VinIdentityResolver } from "@/io/vin-identity";
import { chatProgressWriter, readChatProgress } from "@/server/chat-progress";
import { createResaleCompsFetcher, RESALE_COMPS_MIN_MS } from "@/server/resale-comps";
import { decodeScanIdentity, topUpSameModelComps, type SameModelCompsReport } from "@/server/scan-evidence";
import type { Listing } from "@/domain/types";
import { loopFuelFacts, loopGovFacts, withLoopFuelFacts, withLoopGovFacts } from "@/domain/loop-recalls";

/** A per-VIN sources line in `unknowns`: "<VIN>: Sources: ...". */
const SOURCES_UNKNOWN_LINE = /^[A-Z0-9]{11,17}: Sources:/;


function formEditsFromConfirmedBrief(brief: ShopperBrief | null): SearchFormEdits | null {
  if (!brief) return null;
  const edits: SearchFormEdits = {};
  if (brief.budget.maxUsd != null && brief.budget.maxUsd > 0) {
    edits.priceMaxUsd = fromShopperInputEvent({ kind: "form_edit", field: "priceMaxUsd", value: brief.budget.maxUsd });
  }
  if (brief.zip && /^\d{5}$/.test(brief.zip)) {
    edits.zip = fromShopperInputEvent({ kind: "form_edit", field: "zip", value: brief.zip });
  }
  if (brief.radiusMi != null) {
    edits.radiusMi = fromShopperInputEvent({ kind: "form_edit", field: "radiusMi", value: brief.radiusMi });
  }
  return Object.keys(edits).length ? edits : null;
}


export type FindChatSession = {
  sessionId: string;
  userId: string;
  messages: ServChatMessage[];
  checkpoint: AgentLoopCheckpoint | null;
  status: "open" | "awaiting_user" | "searching" | "done" | "failed";
  pendingQuestion: string | null;
  pendingBrief: ShopperBrief | null;
  /** Set once the shopper confirms the card; kept after pendingBrief is cleared. */
  confirmedBrief: ShopperBrief | null;
  spendKey: string;
  idempotencyKey: string;
  /** True after reserveSearchCreditBeforeServ for this search. */
  reserved: boolean;
  charged: boolean;
  result: Record<string, unknown> | null;
  error: string | null;
  updatedAt: string;
  /** Eval-only; default "on". Never accepted from the public /api/find/chat body. */
  servVerdictFeatures?: "on" | "off";
  /** The run's usage ledger so far, carried across the turns of one search (see run-usage-ledger.ts). */
  runUsage?: RunUsage | null;
};

function sessionKey(sessionId: string): string {
  return `find:chat:v1:${sessionId}`;
}

export async function loadFindChatSession(kv: Kv, sessionId: string): Promise<FindChatSession | null> {
  const raw = await kv.get(sessionKey(sessionId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as FindChatSession;
    if (!parsed || typeof parsed !== "object" || typeof parsed.sessionId !== "string") return null;
    if (!("pendingBrief" in parsed)) (parsed as FindChatSession).pendingBrief = null;
    if (!("confirmedBrief" in parsed)) (parsed as FindChatSession).confirmedBrief = null;
    if (!("reserved" in parsed)) (parsed as FindChatSession).reserved = false;
    if (!("idempotencyKey" in parsed) || typeof parsed.idempotencyKey !== "string") {
      (parsed as FindChatSession).idempotencyKey = parsed.sessionId;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function storeFindChatSession(kv: Kv, session: FindChatSession): Promise<void> {
  const usage = currentRunUsage();
  if (usage) session.runUsage = usage;
  await kv.set(sessionKey(session.sessionId), JSON.stringify(session));
}

/**
 * The turn's live status for the chat's poll (live Find 19: nothing showed for the first 90 seconds after confirm).
 * Same store and words as Flip's (chat-progress.ts); only the session's owner reads it.
 */
const findProgressKey = (id: string) => `find:chat:progress:v1:${id}`;

/** Read-only peek at the turn's latest step for the session's owner; never runs or changes a turn. */
export async function peekFindChatProgress(
  kv: Kv,
  userId: string,
  sessionId: string,
): Promise<{ ok: true; status: "progress"; sessionId: string; line: string | null; at: string | null } | null> {
  const session = await loadFindChatSession(kv, sessionId);
  if (!session || session.userId !== userId) return null;
  const { line, at } = await readChatProgress(kv, findProgressKey(sessionId));
  return { ok: true, status: "progress", sessionId, line, at };
}

export type FindChatRestore = {
  ok: true;
  sessionId: string;
  status: "ask" | "brief" | "continue" | "done";
  messages: FindChatSession["messages"];
  question: string | null;
  brief: FindChatSession["pendingBrief"];
  result: Record<string, unknown> | null;
  charged: boolean;
};

/**
 * Read-only snapshot of an in-progress chat for the session's owner (live Find #3:
 * a reload dropped the in-memory sessionId, so the KV transcript was never shown).
 * Does not run a turn.
 */
export async function restoreFindChatSession(
  kv: Kv,
  userId: string,
  sessionId: string,
): Promise<FindChatRestore | null> {
  const session = await loadFindChatSession(kv, sessionId);
  if (!session || session.userId !== userId) return null;
  const awaiting = session.status === "awaiting_user";
  const status: FindChatRestore["status"] = session.status === "done" || session.status === "failed"
    ? "done"
    : session.status === "searching"
      ? "continue"
      : awaiting && session.pendingBrief
        ? "brief"
        : "ask";
  return {
    ok: true,
    sessionId: session.sessionId,
    status,
    messages: session.messages,
    question: session.pendingQuestion,
    brief: session.pendingBrief,
    result: session.result,
    charged: session.charged === true,
  };
}

/** One in-search progress line, replaced in place as the counts grow (never the tools' internal summaries). */
function putSearchProgress(session: FindChatSession, line: string): void {
  const last = session.messages[session.messages.length - 1];
  const progress = { role: "progress" as const, content: line, at: new Date().toISOString() };
  if (last?.role === "progress" && (last.content === CHAT_CONTINUE_PROGRESS || last.content.startsWith(SEARCH_PROGRESS_PREFIX))) {
    session.messages[session.messages.length - 1] = progress;
  } else {
    session.messages.push(progress);
  }
}

/** Plain words for the extra same-model listings step, for the trail. */
function compsTopUpNote(report: SameModelCompsReport | null): string | null {
  if (!report) return null;
  if (report.skipped) return `No extra same-model listings were fetched: ${report.skipped}.`;
  const found = report.groups.reduce((n, g) => n + (g.source === "failed" ? 0 : g.compsFound), 0);
  const failed = report.groups.filter((g) => g.source === "failed").length;
  const why = [...new Set(report.groups.flatMap((g) => (g.source === "failed" && g.failure?.trim() ? [g.failure.trim()] : [])))];
  return [
    `Fetched extra same-model listings for ${report.groups.length - failed} model${report.groups.length - failed === 1 ? "" : "s"} (${report.autodevCalls} extra Auto.dev call${report.autodevCalls === 1 ? "" : "s"}): ${found} listing${found === 1 ? "" : "s"} for price comparison only.`,
    failed ? `${failed} lookup${failed === 1 ? "" : "s"} did not return data${why.length ? ` (${why.join("; ")})` : ""}.` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Listings the search saw that are not in the shown pool, for price comparison only (placeholder prices dropped).
 * Exported for tests.
 */
export function scanComparisonListings(listingsByVin: ReadonlyMap<string, Listing>, shownVins: ReadonlySet<string>): Listing[] {
  const out: Listing[] = [];
  const seen = new Set<string>();
  for (const listing of listingsByVin.values()) {
    const vin = listing.vin?.trim().toUpperCase();
    if (!vin || shownVins.has(vin) || seen.has(vin) || hasImplausiblePrice(listing)) continue;
    seen.add(vin);
    out.push(listing);
  }
  return out;
}

/** Find chat route maxDuration is 300s; keep 15s headroom for the session write. */
const FIND_CHAT_ROUTE_CAP_MS = 285_000;
/** Left for the seller pages and the review graph after the comps step (graph max + safety + seller pages). */
const FIND_DECIDE_RESERVE_MS = 125_000;
/** What the stages after the search need: the VIN decode's own budget, the free checks, then the graph's reserve. */
export const FIND_AFTER_SEARCH_MIN_MS = FLIP_VIN_DECODE_BUDGET_MS + 20_000 + FIND_DECIDE_RESERVE_MS;

/**
 * What a shopper reads when the search could not finish. A runtime's own error text ("The operation was aborted due
 * to timeout", "fetch failed", an HTTP status) never reaches the chat (live Find 23); the loop's own plain sentences do.
 */
export function plainSearchFailure(message: string | null | undefined, error?: string | null): string {
  if (error === "search_triage_failed") return SEARCH_TRIAGE_FAILED_MESSAGE;
  if (error === "review_capacity_exceeded" || isGraphDirectedCapacityText(message)) {
    return SEARCH_FIELD_TOO_BROAD_MESSAGE;
  }
  const text = (message ?? "").trim();
  if (/out of credits \(HTTP 402\)/i.test(text)) {
    return "We couldn't finish this search: the AI review service is out of credits right now, so no car could be reviewed. Nothing was charged; please try again later.";
  }
  const raw = /aborted|timed? ?out|timeout|fetch failed|ECONN|ETIMEDOUT|socket|network|HTTP \d{3}|status \d{3}/i;
  if (!text || raw.test(text) && !/^SERV did not answer within/.test(text)) {
    return "We couldn't finish this search: a step took too long or could not be reached. Nothing was charged; please try again.";
  }
  if (/^SERV did not answer within/.test(text)) {
    return `We couldn't finish this search: ${text} Nothing was charged; please try again.`;
  }
  return buyerFacingSearchFailure(text, error);
}

function needFromChat(
  transcript: string,
  facts: { budgetUsd: number | null; zip: string | null; radiusMi: number | null },
  brief?: import("@/domain/shopper-brief").ShopperBrief | null,
): StructuredNeed {
  const need = emptyNeed("personal");
  const eligibility = findEligibilityContextFrom({ need: null, brief: brief ?? null });
  const budget = facts.budgetUsd ?? eligibility.budgetUsd ?? null;
  return {
    ...need,
    note: transcript,
    budgetUsd: budget,
    budgetKnown: budget != null,
    zip: facts.zip ?? brief?.zip ?? null,
    distanceMiles: facts.radiusMi ?? brief?.radiusMi ?? eligibility.maxRadiusMi ?? null,
    milesMax: eligibility.milesMax ?? null,
    yearMin: eligibility.yearMin ?? null,
    yearMax: eligibility.yearMax ?? null,
  };
}

async function runFindChatTurn__graphModeInner(input: {
  kv: Kv;
  userId: string;
  sessionId?: string | null;
  message?: string | null;
  continue?: boolean;
  /** Shopper confirmed the pending submit_brief card. */
  confirmBrief?: boolean;
  /** Eval/internal: do not charge report credits. */
  skipCredit?: boolean;
  /** Eval-only: "off" disables Kronos/Multipath/Shadow on the verdict hop. */
  servVerdictFeatures?: "on" | "off";
  servKey: string;
  autodevKey: string;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** SERV graph id for the final Find decision. `undefined` reads SERV_GRAPH_FIND_DECIDE_ID; `null` skips the graph and publishes the loop pick. */
  graphId?: string | null;
  /** VIN identity resolver (tests inject one; production builds the whole-scan one from this turn's fetch and KV). */
  identity?: VinIdentityResolver;
  /** Extra same-model listings for thin comparisons. `undefined` = production (Auto.dev, cached); `null` = off. */
  fetchComps?: import("@/server/resale-comps").ResaleCompsFetcher | null;
}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const turnStartedAtMs = Date.now();
  const fetchImpl = input.fetchImpl ?? fetch;
  let session: FindChatSession | null =
    input.sessionId && input.sessionId.trim()
      ? await loadFindChatSession(input.kv, input.sessionId.trim())
      : null;

  if (session && session.userId !== input.userId) {
    return {
      ok: false,
      status: 403,
      body: { ok: false, error: "forbidden", message: "This chat belongs to another account." },
    };
  }
  if (session) adoptRunUsage(session.runUsage);

  const userText = typeof input.message === "string" ? input.message.trim() : "";
  const isContinue = input.continue === true;
  const confirmBrief = input.confirmBrief === true;

  const limit = chatLimitViolation({
    message: userText,
    messages: session?.messages ?? [],
    addingUserMessage: Boolean(userText) && !confirmBrief,
  });
  if (!limit.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        error: "chat_limit",
        message: limit.message,
        sessionId: session?.sessionId ?? null,
        messages: session?.messages ?? [],
        charged: false,
      },
    };
  }

  if (!session) {
    if (!userText) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          error: "message_required",
          message: "Send a message to start chatting with SERV.",
        },
      };
    }
    const sessionId = crypto.randomUUID();
    const idem = findSearchIdempotencyKey({ clientKey: null });
    // Must have ≥1 credit to start Find (buy-credits CTA). Reserve happens on brief confirm.
    if (!input.skipCredit) {
      const bal = await creditBalance(input.kv, input.userId);
      if (bal < 1) {
        return {
          ok: false,
          status: 403,
          body: creditsRequiredBody({ balance: bal, surface: "find" }),
        };
      }
      const quota = await reserveTrialSearchQuota(input.kv, input.userId, `find:${idem}`);
      if (!quota.ok) {
        const reason = quota.reason === "limit" ? "trial_limit" : "quota_unavailable";
        return {
          ok: false,
          status: searchReservationFailureStatus(reason),
          body: searchReservationFailureBody({
            balance: bal,
            surface: "find",
            reason,
            trialUsed: quota.used,
            trialLimit: quota.limit,
          }),
        };
      }
    }
    session = {
      sessionId,
      userId: input.userId,
      messages: [{ role: "user", content: userText, at: new Date().toISOString() }],
      checkpoint: null,
      status: "searching",
      pendingQuestion: null,
      pendingBrief: null,
      confirmedBrief: null,
      idempotencyKey: idem,
      spendKey: findSearchSpendKey(input.userId, idem),
      reserved: false,
      charged: false,
      result: null,
      error: null,
      updatedAt: new Date().toISOString(),
      servVerdictFeatures: input.servVerdictFeatures === "off" ? "off" : "on",
    };
  } else if (session.status === "done" && session.result) {
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: "done",
        sessionId: session.sessionId,
        messages: session.messages,
        result: session.result,
        charged: session.charged,
      },
    };
  } else if (confirmBrief) {
    if (!session.pendingBrief) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          error: "brief_required",
          message: "There is no search brief to confirm. Wait for SERV to propose one.",
          sessionId: session.sessionId,
          messages: session.messages,
        },
      };
    }
    session.confirmedBrief = briefForConfirmation(session.pendingBrief);
    session.messages.push({
      role: "user",
      content: BRIEF_CONFIRMED_MESSAGE,
      at: new Date().toISOString(),
    });
    session.pendingQuestion = null;
    session.status = "searching";
    // Reserve 1 credit BEFORE search SERV runs.
    if (!input.skipCredit && !session.reserved && !session.charged) {
      const reserved = await reserveSearchCreditBeforeServ(
        input.kv,
        "find",
        input.userId,
        session.idempotencyKey,
      );
      if (!reserved.ok) {
        return {
          ok: false,
          status: searchReservationFailureStatus(reserved.reason),
          body: {
            ...searchReservationFailureBody({
              balance: reserved.balance,
              surface: "find",
              reason: reserved.reason,
              trialUsed: reserved.trialUsed,
              trialLimit: reserved.trialLimit,
            }),
            sessionId: session.sessionId,
            messages: session.messages,
          },
        };
      }
      session.reserved = true;
      session.spendKey = reserved.spendKey;
    }
  } else if (userText) {
    session.messages.push({ role: "user", content: userText, at: new Date().toISOString() });
    session.pendingQuestion = null;
    session.pendingBrief = null;
    session.status = "searching";
  } else if (!isContinue && session.status === "awaiting_user") {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        error: "reply_required",
        message: session.pendingQuestion || "SERV is waiting for your reply.",
        sessionId: session.sessionId,
        messages: session.messages,
        status: session.pendingBrief ? "brief" : "ask",
        question: session.pendingQuestion,
        brief: session.pendingBrief,
      },
    };
  }

  if (input.servVerdictFeatures === "off" || session.servVerdictFeatures === "off") {
    session.servVerdictFeatures = "off";
  } else {
    session.servVerdictFeatures = "on";
  }
  const transcript = formatServChatTranscript(session.messages);
  const shopperReply =
    !confirmBrief && session.checkpoint?.pendingAskQuestion && userText ? userText : null;

  // One resolver for the whole turn (search and decision), same caps as Flip: every car the scan sees is decoded.
  const identity = input.identity ?? scanVinIdentityResolver({ fetch: fetchImpl, kv: input.kv });
  const status = chatProgressWriter(input.kv, findProgressKey(session.sessionId));
  const searching = Boolean(session.confirmedBrief);
  if (searching) {
    // A continuing search shows where it stood; a new one says what it is doing. Both are real states, not guesses.
    const last = session.messages[session.messages.length - 1];
    status.write(
      last?.role === "progress" && last.content.startsWith(SEARCH_PROGRESS_PREFIX)
        ? last.content
        : "Searching live listings for cars that fit your brief…",
    );
  }
  let agent: FindAgentLoopResult = await runFindAgentLoop({
    note: transcript,
    formEdits: formEditsFromConfirmedBrief(session.confirmedBrief),
    checkpoint: session.checkpoint,
    shopperReply,
    briefConfirmed: confirmBrief,
    requireBriefConfirm: true,
    budgetMs: FIND_DECIDE_ROUTE_MS,
    deadline: makeAgentLoopDeadline(FIND_DECIDE_ROUTE_MS),
    deps: {
      servKey: input.servKey,
      autodevKey: input.autodevKey,
      fetch: fetchImpl,
      servBaseUrl: input.servBaseUrl,
      autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter(), identity },
      budgetUsd: null,
      budgetProvenance: null,
      servVerdictFeatures: session.servVerdictFeatures === "off" ? "off" : (input.servVerdictFeatures ?? "on"),
      // Real counts from the journal for the chat's poll, once the search is running (never during the briefing).
      onRound: searching ? (snap) => status.write(searchProgressLine(snap)) : null,
    },
  }).catch(async (error) => {
    await status.clear();
    throw error;
  });
  const proceeding =
    ("reviewReady" in agent && agent.reviewReady) ||
    (agent.ok && !("awaitUser" in agent && agent.awaitUser) && !("continue" in agent && agent.continue));
  if (!proceeding) await status.clear();

  if ("awaitUser" in agent && agent.awaitUser) {
    session.checkpoint = agent.checkpoint;
    session.pendingQuestion = agent.question;
    session.pendingBrief = agent.awaitKind === "brief" ? (agent.brief ?? null) : null;
    session.status = "awaiting_user";
    session.messages.push({ role: "assistant", content: agent.question, at: new Date().toISOString() });
    session.updatedAt = new Date().toISOString();
    await storeFindChatSession(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: agent.awaitKind === "brief" ? "brief" : "ask",
        sessionId: session.sessionId,
        messages: session.messages,
        question: agent.question,
        brief: session.pendingBrief,
        charged: false,
      },
    };
  }

  if ("continue" in agent && agent.continue) {
    session.checkpoint = agent.checkpoint;
    session.status = "searching";
    // Real counts from the loop's journal, one line updated in place as the search goes on (same as Flip).
    putSearchProgress(session, searchProgressLine({ journal: agent.journal ?? [], carsSeen: agent.knownVins?.length ?? 0 }));
    await status.clear();
    session.updatedAt = new Date().toISOString();
    await storeFindChatSession(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: "continue",
        sessionId: session.sessionId,
        messages: session.messages,
        detail: isGraphDirectedCapacityText(agent.message) ? undefined : agent.message,
        charged: false,
      },
    };
  }

  // Graph mode: after triage, code runs the named checks, then one text-only F_SCREEN, then F_DECIDE.
  // F_SHORTLIST v4 is not a fallback: if F_SCREEN is unset, Find stops honestly.
  if ("reviewReady" in agent && agent.reviewReady) {
    const remainingMs = Math.max(
      15_000,
      FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs) - Math.min(FIND_DECIDE_RESERVE_MS, 60_000),
    );
    if (agent.reviewVins.length === 0) {
      // Empty triage is the graph's judgment (R_TRIAGE v2 can wipe picks). Do not call F_SCREEN.
      agent = finishFindReviewFromShortlist(agent, {
        ok: true,
        nothingFits: true,
        reason: "The triage graph kept no cars for a closer look.",
        journal: [],
      });
    } else if (!configuredGraphId("F_SCREEN")) {
      agent = finishFindReviewFromShortlist(agent, {
        ok: false,
        error: "f_screen_unconfigured",
        message: F_SCREEN_UNCONFIGURED_MESSAGE,
        journal: [],
      });
    } else {
      const toolDeps = {
        fetch: fetchImpl,
        autodevKey: input.autodevKey,
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter(), identity },
        chatTranscript: transcript,
        deadline: makeAgentLoopDeadline(remainingMs),
      };
      const checksByVin =
        Object.keys(agent.triageChecks).length > 0
          ? agent.triageChecks
          : Object.fromEntries(agent.reviewVins.map((vin) => [vin, [] as string[]]));
      const ran = await runRequestedChecks({
        checksByVin,
        listings: agent.listingsByVin,
        shopperFacts: agent.shopperFacts,
        toolDeps,
      });
      console.info(
        `[serv_graph] triage_checks named=${ran.named} evidence=${ran.evidence.length} cars=${agent.reviewVins.length}`,
      );
      const screen = await runFindScreenOnce({
        reviewVins: agent.reviewVins,
        listingsByVin: agent.listingsByVin,
        brief: session.confirmedBrief,
        shopperFacts: agent.shopperFacts,
        transcript,
        evidence: ran.evidence,
        evidenceNote: ran.note,
        toolDeps,
        servKey: input.servKey,
        servBaseUrl: input.servBaseUrl,
        fetchImpl,
        timeoutMs: remainingMs,
      });
      agent = finishFindReviewFromShortlist(agent, screen);
    }
  }

  if (!agent.ok && !session.confirmedBrief && !session.reserved) {
    // Nothing was started or charged (the brief is not confirmed): a failed turn must not end the chat.
    // Keep a pending brief card if the loop already accepted submit_brief. Only the empty first-turn
    // path uses the generic "couldn't start" retry line (Find#13: that line appeared after submit_brief).
    const checkpoint = "checkpoint" in agent ? agent.checkpoint : null;
    const pendingBrief =
      (checkpoint && typeof checkpoint === "object" ? (checkpoint as { pendingBrief?: ShopperBrief | null }).pendingBrief : null) ??
      session.pendingBrief;
    if (pendingBrief) {
      session.checkpoint = (checkpoint as AgentLoopCheckpoint | null) ?? session.checkpoint;
      session.pendingBrief = pendingBrief;
      session.pendingQuestion = formatShopperBriefForPeople(pendingBrief) || session.pendingQuestion;
      session.status = "awaiting_user";
      if (session.pendingQuestion) {
        session.messages.push({ role: "assistant", content: session.pendingQuestion, at: new Date().toISOString() });
      }
      session.updatedAt = new Date().toISOString();
      await storeFindChatSession(input.kv, session);
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          status: "brief",
          sessionId: session.sessionId,
          messages: session.messages,
          question: session.pendingQuestion,
          brief: session.pendingBrief,
          charged: false,
        },
      };
    }
    const firstTurnEmpty = "error" in agent && agent.error === "tools_unsupported_or_empty";
    const raw = "message" in agent && typeof agent.message === "string" ? agent.message.trim() : "";
    const question =
      firstTurnEmpty || !raw || looksLikeInternalServError(raw) ? FIRST_TURN_RETRY_MESSAGE : raw;
    session.checkpoint = null;
    session.pendingBrief = null;
    session.pendingQuestion = question;
    session.status = "awaiting_user";
    session.messages.push({ role: "assistant", content: question, at: new Date().toISOString() });
    session.updatedAt = new Date().toISOString();
    await storeFindChatSession(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: "ask",
        sessionId: session.sessionId,
        messages: session.messages,
        question,
        brief: null,
        charged: false,
      },
    };
  }
  if (!agent.ok) {
    // Boundary / terminal failures never 502 — honest couldn't-finish after repairs.
    const servSteps = servStepsFromJournalCalls(agent.journal ?? []);
    const pickAgentVerdict = emptyAgentVerdict({
      serv_steps: servSteps,
      no_serv_step: servSteps.length === 0,
    });
    const failListings =
      "listingsByVin" in agent && agent.listingsByVin
        ? [...agent.listingsByVin.values()]
        : [];
    if (session.reserved && !session.charged && !input.skipCredit) {
      await releaseSearchCredit(input.kv, input.userId, session.spendKey);
      session.reserved = false;
    }
    const journalMeta = summarizeFindAgentJournal(agent.journal ?? []);
    const rawFacts =
      "shopperFacts" in agent && agent.shopperFacts && typeof agent.shopperFacts === "object"
        ? (agent.shopperFacts as {
            budgetUsd?: number | null;
            zip?: string | null;
            radiusMi?: number | null;
          })
        : null;
    const facts = {
      budgetUsd: rawFacts?.budgetUsd ?? null,
      zip: rawFacts?.zip ?? null,
      radiusMi: rawFacts?.radiusMi ?? null,
    };
    const failNeed = needFromChat(transcript, facts);
    const failEligibility = session.confirmedBrief
      ? findEligibilityContextFrom({ need: failNeed, brief: session.confirmedBrief })
      : null;
    const fromListings =
      failListings.length > 0
        ? searchCountsFromHardLimits({
            journal: agent.journal ?? [],
            listings: failListings,
            eligibility: failEligibility,
          })
        : null;
    const fromJournal = searchCountsFrom({ journal: agent.journal ?? [], passedLimits: 0, dropped: [] });
    const honestCounts = fromListings
      ? { ...fromListings, providerFailure: null, limitsChecked: true }
      : fromJournal.found > 0
        ? { ...fromJournal, limitsChecked: false, providerFailure: null }
        : fromJournal;
    const carsFound = honestCounts.found;
    const screenUnconfigured = "error" in agent && agent.error === "f_screen_unconfigured";
    const shortlistScriptFailed = "error" in agent && agent.error === "f_shortlist_script_error";
    const shortlistFailed =
      screenUnconfigured ||
      shortlistScriptFailed ||
      ("error" in agent && (agent.error === "f_shortlist_unfinished" || agent.error === "f_screen_unfinished"));
    const triageFailure = triageFailureFromJournal(
      agent.journal ?? [],
      "error" in agent ? agent.error : null,
      "message" in agent ? agent.message : null,
    );
    const chainOutcome = (): FindChainOutcome => ({
      found: honestCounts.found,
      passedLimits: honestCounts.passedLimits > 0 ? honestCounts.passedLimits : honestCounts.found,
      triagePicked: triagePickedFromJournal(agent.journal ?? []),
      shortlistCount: 0,
      shortlistStatus: triageFailure
        ? "triage_failed"
        : screenUnconfigured
          ? "unconfigured"
          : shortlistScriptFailed
            ? "script_error"
            : "invalid",
      triageFailure,
    });
    const honesty =
      triageFailure || shortlistFailed
        ? findChainNoPickCopy(chainOutcome()).objection
        : plainSearchFailure(
            "message" in agent ? agent.message : "The search could not finish.",
            "error" in agent ? agent.error : null,
          );
    session.status = "done";
    session.error = honesty;
    session.checkpoint = null;
    session.messages.push({
      role: "assistant",
      content: honesty,
      at: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
    const limitsChecked = Boolean(honestCounts || session.confirmedBrief?.limits);
    const result: Record<string, unknown> = {
      ok: false,
      need: failNeed,
      bestDeal: null,
      pickAgentVerdict,
      offerPool: [],
      shortlistKeys: [],
      agentLoop: {
        agentMode: "agentMode" in agent ? agent.agentMode : null,
        toolRounds: "toolRounds" in agent ? agent.toolRounds : 0,
        verdictReached: false,
        relaxedConditions: [],
        journalServCalls: journalMeta.servCalls,
        journalToolCalls: journalMeta.toolCalls,
        servUsageTotal: journalMeta.servUsageTotal,
        carsFound,
        passReason: null,
        featuresActive: journalMeta.featuresActive,
        featuresActivePerCall: journalMeta.featuresActivePerCall,
        featureRejections: journalMeta.featureRejections,
        servResponseIds: journalMeta.servResponseIds,
      },
      honesty,
      creditNote: reportCreditNote({
        charged: false,
        skipCredit: input.skipCredit === true,
        delivered: false,
        product: "find",
      }),
      charged: false,
      transcript: session.messages,
      confirmedBrief: session.confirmedBrief,
      error: "error" in agent ? agent.error : "could_not_finish",
      message: honesty,
    };
    // A confirmed search that could not finish still gets a run page with what was done (live Find 23: none was saved).
    if (session.confirmedBrief) {
      const runId = await syncRunSafely(input.kv, {
        ownerId: input.userId,
        kind: "find",
        note: formatShopperBriefForPeople(session.confirmedBrief, { confirmed: true }) || transcript,
        limits: session.confirmedBrief.limits ?? null,
        listings: failListings,
        picks: [],
        sources: journalMeta.toolCalls > 0 ? ["cars_for_sale"] : [],
        queryCount: journalMeta.toolCalls,
        verdict: null,
        confidence: null,
        buyerMessage: honesty,
        creditsCharged: 0,
        spendKey: session.spendKey,
        proofs: proofsFromServSteps(servSteps),
        searchCounts: honestCounts,
        ...((carsFound > 0 || triageFailure) ? { failureReasons: ["stopped_before_review" as const] } : {}),
        terminal: true,
      });
      if (runId) result.runId = runId;
    }
    session.result = result;
    await storeFindChatSession(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: "done",
        sessionId: session.sessionId,
        messages: session.messages,
        result,
        charged: false,
        message: honesty,
      },
    };
  }

  if (!isFindAgentLoopDecided(agent)) {
    throw new Error("Find graph chain did not finish the shortlist before the review graph.");
  }

  const carsSeen = agent.knownVins?.length ?? agent.listingsByVin.size;
  const earlyNeed = needFromChat(transcript, agent.shopperFacts, session.confirmedBrief);
  const earlyCounts = searchCountsFromHardLimits({
    journal: agent.journal ?? [],
    listings: [...agent.listingsByVin.values()],
    eligibility: findEligibilityContextFrom({ need: earlyNeed, brief: session.confirmedBrief }),
  });
  const finished = searchFinishedLine({ journal: agent.journal ?? [], carsSeen, counts: earlyCounts });

  // The review graph always gets its turn (live Find 23): when the search finished too late in this request for the
  // VIN decode, the checks and the graph, park the finished search and run them in the next request with a full budget.
  if (FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs) < FIND_AFTER_SEARCH_MIN_MS) {
    session.checkpoint = findDecideCheckpoint(agent);
    session.status = "searching";
    putSearchProgress(session, `${finished} Checking and comparing the cars next…`);
    await status.clear();
    session.updatedAt = new Date().toISOString();
    await storeFindChatSession(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: { ok: true, status: "continue", sessionId: session.sessionId, messages: session.messages, detail: "decide_next", charged: false },
    };
  }

  // Fixed data step (scan-evidence.ts, the same code Flip runs), not a check the triage or review graph named:
  // decode every car the search saw (picks first), then fetch extra same-model listings for compared cars whose
  // comparison is thin, and look up public records so every compared car has the same facts. The review graph still decides.
  session.messages.push({ role: "progress", content: finished, at: new Date().toISOString() });
  status.write(`${finished} Checking each car's VIN record…`);
  const pickVins = new Set(agent.verdict.picks.map((p) => p.vin.trim().toUpperCase()));
  const decodedAgent = { ...agent, listingsByVin: await decodeScanIdentity(agent.listingsByVin, identity, pickVins) };
  const loopMapped = mapFindAgentLoopToDecide({ agent: decodedAgent });
  const need = needFromChat(transcript, agent.shopperFacts, session.confirmedBrief);
  // The cars the graph will compare, known before it runs, so each gets the same objective checks (live Find 22:
  // the graph compared five cars with fuel, recall and crash-rating answers for only the loop's pick).
  const comparedCars = previewFindDecideGraphPeers({
    need,
    bestDeal: loopMapped.bestDeal,
    agentVerdict: loopMapped.agentVerdict,
    shortlistKeys: loopMapped.shortlistKeys,
    marketPool: loopMapped.offerPool,
    brief: session.confirmedBrief,
    eligibility: findEligibilityContextFrom({ need, brief: session.confirmedBrief }),
    servKey: input.servKey,
    remainingRouteMs: 0,
    graphId: input.graphId,
  });
  const fetchComps =
    input.fetchComps !== undefined
      ? input.fetchComps
      : input.autodevKey
        ? createResaleCompsFetcher({
            fetch: fetchImpl,
            autodevKey: input.autodevKey,
            // The brief may name only a city (live Find 20: "Phoenix", no ZIP); the search's own resolved centre
            // is then the place the same-model lookup searches around.
            zip: session.confirmedBrief?.zip ?? agent.shopperFacts.zip ?? agent.searchCenter?.zip ?? null,
            radiusMi: session.confirmedBrief?.radiusMi ?? agent.shopperFacts.radiusMi ?? null,
            kv: input.kv,
            identity,
          })
        : null;
  // One comparison pool for every card, the run page and the graph input: every car the search saw (including
  // the listings the search loop's own market-comps lookups returned), not only the capped, model-varied display
  // pool. Live Find 20: the 40-row display pool held one Prius while the loop had priced it against local comps.
  const shownVins = new Set(loopMapped.offerPool.map((l) => l.vin?.trim().toUpperCase()).filter(Boolean));
  const scanComps = scanComparisonListings(decodedAgent.listingsByVin, shownVins);
  let compsPool: Listing[] = scanComps;
  let compsReport: SameModelCompsReport | null = null;
  const topUpComps = async () => {
    if (!fetchComps) return;
    const budgetMs = Math.min(30_000, FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs) - FIND_DECIDE_RESERVE_MS);
    if (budgetMs < RESALE_COMPS_MIN_MS) {
      compsReport = { skipped: "not enough time left in this request", groups: [], autodevCalls: 0 };
      return;
    }
    // The compared cars first (they were missing here in live Find 22), then the loop's shortlist and ranking.
    const order = [
      ...comparedCars.map((r) => r.key),
      ...loopMapped.shortlistKeys,
      ...loopMapped.bestDeal.ranked.slice(0, 8).map((r) => r.key),
    ].map((k) => k.toUpperCase());
    const byVin = new Map(loopMapped.offerPool.filter((l) => l.vin).map((l) => [l.vin.trim().toUpperCase(), l] as const));
    const candidates = [...new Set(order)].map((vin) => byVin.get(vin)).filter((l): l is Listing => Boolean(l));
    try {
      const topped = await topUpSameModelComps({
        candidates,
        pool: [...loopMapped.offerPool, ...scanComps],
        fetchComps,
        budgetMs,
      });
      compsPool = [...scanComps, ...topped.comps];
      compsReport = topped.report;
    } catch (error) {
      console.error(`[find_chat] comps top-up: ${error instanceof Error ? error.message : "failed"}`);
    }
  };
  status.write(`${finished} Checking recalls, crash ratings, fuel economy and similar listings for the cars being compared…`);
  const [compared] = await Promise.all([
    runComparedCarsEvidence({
      cars: comparedCars,
      listingsByVin: decodedAgent.listingsByVin,
      journal: agent.journal ?? [],
      fetch: fetchImpl,
      budgetMs: Math.min(20_000, FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs) - FIND_DECIDE_RESERVE_MS),
    }).catch((error) => {
      console.error(`[find_chat] compared-car checks: ${error instanceof Error ? error.message : "failed"}`);
      return null;
    }),
    topUpComps(),
  ]);
  // The loop's answers and the evidence stage's are read the same way (one journal); the loop's own tool counts
  // below still read the loop's journal only.
  const evidenceJournal = [...(agent.journal ?? []), ...(compared?.rows ?? [])];
  const mappedRaw = compared?.rows.length
    ? mapFindAgentLoopToDecide({ agent: { ...decodedAgent, journal: evidenceJournal } })
    : loopMapped;
  // The loop's recall, complaint and crash-rating answers ride on the cars they were for (same as Flip's recalls).
  const govFacts = loopGovFacts(evidenceJournal);
  const fuelFacts = loopFuelFacts(evidenceJournal);
  const withGov = <T extends Parameters<typeof withLoopGovFacts>[0] & { vin?: string | null; fuelEconomy?: import("@/domain/loop-recalls").LoopFuelFact | null }>(row: T) =>
    withLoopFuelFacts(withLoopGovFacts(row, govFacts), fuelFacts);
  const mappedLoop = {
    ...mappedRaw,
    bestDeal: {
      ...mappedRaw.bestDeal,
      ranked: mappedRaw.bestDeal.ranked.map(withGov),
      ...(mappedRaw.bestDeal.allRanked ? { allRanked: mappedRaw.bestDeal.allRanked.map(withGov) } : {}),
      pick: mappedRaw.bestDeal.pick ? withGov(mappedRaw.bestDeal.pick) : mappedRaw.bestDeal.pick,
    },
  };
  const comparedNote = comparedEvidenceNote(compared?.report ?? null);
  // Honest counts from the journal and the same hard-limit check the graph input uses: seen, passed, set aside.
  const eligibilityCtx = findEligibilityContextFrom({ need, brief: session.confirmedBrief });
  const searchCounts = searchCountsFromHardLimits({
    journal: agent.journal ?? [],
    listings: [...decodedAgent.listingsByVin.values()],
    eligibility: eligibilityCtx,
  });
  status.write(`${finished} The review graph is comparing the cars…`);
  // SERV graph is the primary final decider (SERV_GRAPH_FIND_DECIDE_ID). Off or failed → loop pick, with an honest fallback reason.
  // Not charged: the delivered Find result already carries its one credit (see find-graph-decide).
  const shortlistKeys = mappedLoop.shortlistKeys;
  const triagePicked = triagePickedFromJournal(agent.journal ?? []);
  const chainOutcome: FindChainOutcome = {
    found: searchCounts.found,
    passedLimits: searchCounts.passedLimits ?? searchCounts.found,
    triagePicked,
    shortlistCount: shortlistKeys.length,
    shortlistStatus: shortlistKeys.length > 0
      ? "named"
      : triagePicked === 0
        ? "triage_empty"
        : agent.verdict.passReason
          ? "nothing_fits"
          : "not_run",
    shortlistReason: agent.verdict.passReason ?? null,
  };
  const graphCheck = await runFindGraphDecide({
    need,
    bestDeal: mappedLoop.bestDeal,
    agentVerdict: mappedLoop.agentVerdict,
    shortlistKeys,
    marketPool: mappedLoop.offerPool,
    chainOutcome,
    compsPool,
    extraNotes: [
      { label: "Search", text: searchCountsLine(searchCounts) },
      ...(compsTopUpNote(compsReport) ? [{ label: "Similar listings", text: compsTopUpNote(compsReport)! }] : []),
      ...(comparedNote ? [{ label: "Checks on compared cars", text: comparedNote }] : []),
    ],
    brief: session.confirmedBrief,
    eligibility: findEligibilityContextFrom({ need, brief: session.confirmedBrief }),
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl,
    remainingRouteMs: FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs),
    graphId: input.graphId,
    kv: input.kv,
  }).finally(() => status.clear());
  // Final chokepoint before publishing: same hard-eligibility rule as before graph input.
  const published = gateFindPublishedResult({
    bestDeal: graphCheck.bestDeal,
    agentVerdict: graphCheck.agentVerdict,
    ctx: findEligibilityContextFrom({ need, brief: session.confirmedBrief }),
    pool: mappedLoop.offerPool,
  });
  // One truth per card: the price comparison and the sources line come from the evidence the graph was given.
  const cardEvidence = findCardEvidence(graphCheck.cardCars, mappedLoop.sourcesCheckedByVin);
  const publishedPickVin = published.bestDeal.pick?.vin?.toUpperCase() ?? published.bestDeal.pick?.key?.toUpperCase() ?? null;
  const mapped = {
    ...mappedLoop,
    shortlistKeys: publishedShortlistKeys({
      loopKeys: mappedLoop.shortlistKeys,
      pickKey: publishedPickVin,
      ranked: published.bestDeal.ranked,
    }),
    bestDeal: published.bestDeal,
    sourcesCheckedByVin: { ...mappedLoop.sourcesCheckedByVin, ...cardEvidence.sourcesCheckedByVin },
    agentVerdict: {
      ...published.agentVerdict,
      // The per-source lines name the published car only (they used to list the loop's finalists).
      unknowns: [
        ...published.agentVerdict.unknowns.filter((line) => !SOURCES_UNKNOWN_LINE.test(line)),
        ...(publishedPickVin && cardEvidence.sourcesCheckedByVin[publishedPickVin]
          ? [`${publishedPickVin}: ${formatSourcesCheckedLine(cardEvidence.sourcesCheckedByVin[publishedPickVin]!)}`]
          : []),
      ],
    },
  };
  const journalMeta = summarizeFindAgentJournal(agent.journal);
  const chosenVin = mapped.bestDeal.pick?.vin ?? null;
  const nothingFits = !chosenVin && Boolean(agent.verdict.passReason?.trim());
  const outcome = chargeOutcomeFromAgentSettlement({
    chosenVin,
    nothingFitsDocumented: nothingFits,
    settled: true,
  });
  const servChosen =
    graphCheck.decidedBy === "graph" ||
    Boolean(
      chosenVin &&
        agent.verdict.picks.some((pick) => pick.vin.trim().toUpperCase() === chosenVin.toUpperCase()),
    );
  const shouldCharge = findDeliveryChargesCredit({
    ok: true,
    providerQueriesUsed: journalMeta.toolCalls,
    listingCount: mapped.offerPool.length,
    outcome,
    chosenVin,
    nothingFitsDocumented: nothingFits,
    agentSettled: true,
    servChosen,
  });

  let charged = session.charged;
  let balance = await creditBalance(input.kv, input.userId);
  if (!input.skipCredit && session.reserved) {
    if (shouldCharge && !charged) {
      const committed = await commitSearchCreditOnDelivery(input.kv, input.userId, session.spendKey);
      charged = committed.committed;
      balance = committed.balance;
    } else if (!shouldCharge) {
      balance = (await releaseSearchCredit(input.kv, input.userId, session.spendKey)).balance;
      session.reserved = false;
      charged = false;
    }
  }

  // When the review graph decided, the closing message is the graph's decision, not the search loop's summary that
  // was written before it (live Find 20: "Inspect these two hybrids before buying…" under a Negotiate decision).
  const graphPick = graphCheck.decidedBy === "graph" ? published.agentVerdict.pick : null;
  const graphAction = published.agentVerdict.verdict;
  const graphSummary =
    graphPick && graphAction
      ? `The review graph chose the ${graphPick.label}: ${plainDecisionAction(graphAction)}${
          published.agentVerdict.confidence ? `, ${String(published.agentVerdict.confidence).toLowerCase()} confidence` : ""
        }.`
      : null;
  const assistantSummary = clipBuyerText(
    graphSummary ||
    agent.verdict.summary?.trim() ||
      (nothingFits
        ? agent.verdict.passReason || "Nothing in live inventory fit this request."
        : "Here are the cars SERV chose from live listings."),
    1200,
  );
  session.messages.push({ role: "assistant", content: assistantSummary, at: new Date().toISOString() });

  const briefCard = session.confirmedBrief ? formatShopperBriefForPeople(session.confirmedBrief, { confirmed: true }) : "";
  const pickWhyByVin = new Map(
    agent.verdict.picks.map((p) => [p.vin.toUpperCase(), p.why] as const),
  );
  // One card per car, built once from the verified evidence and shown the same in the chat and on the run page
  // (live Find 21: the two views read different sources and disagreed on fair value, accidents, fuel and trim).
  const agentNoteByVin = Object.fromEntries(pickWhyByVin);
  const cards = buildFindCarCards({
    bestDeal: mapped.bestDeal,
    verdict: mapped.agentVerdict,
    offerPool: mapped.offerPool,
    sourcesCheckedByVin: mapped.sourcesCheckedByVin,
    priceBadgeByVin: cardEvidence.priceBadgeByVin,
    dossierByVin: cardEvidence.dossierByVin,
    agentNoteByVin,
    agentPickVins: agent.verdict.picks.map((p) => p.vin),
  });
  const cardByVin = new Map(cards.filter((c) => c.vin).map((c) => [c.vin!, c] as const));
  const listings = listingsFromBestDeal(
    {
      ...mapped.bestDeal,
      ranked: mapped.bestDeal.ranked.map((car) => ({
        ...car,
        excludedReason: car.vin ? pickWhyByVin.get(car.vin.toUpperCase()) ?? car.excludedReason : car.excludedReason,
      })),
    },
    mapped.agentVerdict.verdict,
    // The same comparison pool the cards and the graph read (shown cars plus the scan's other listings).
    [...mapped.offerPool, ...compsPool],
  ).map((row) => {
    const listing = mapped.offerPool.find((l) => l.vin?.toUpperCase() === row.vin.toUpperCase());
    const evidenceRows = mapped.sourcesCheckedByVin[row.vin.toUpperCase()] ?? [];
    return {
      ...row,
      trim: honestTrim(row.trim ?? listing?.trim ?? null, listing?.vehicleIdentity?.trim ?? null),
      distanceMiles: listing?.distanceMiles ?? row.distanceMiles ?? null,
      bodyStyle: listing?.bodyStyle ?? row.bodyStyle ?? null,
      drivetrain: listing?.drivetrain ?? row.drivetrain ?? null,
      reason: pickWhyByVin.get(row.vin.toUpperCase()) ?? row.reason ?? null,
      dealerUrl: listing?.dealerUrl ?? null,
      sourcesChecked: sourceAttemptsFromEvidenceRows(evidenceRows),
      card: cardByVin.get(row.vin.toUpperCase()) ?? null,
    };
  });
  const runId = await syncRunSafely(input.kv, {
    ownerId: input.userId,
    kind: "find",
    note: briefCard || transcript,
    limits: session.confirmedBrief?.limits ?? null,
    formEdits: formEditsFromConfirmedBrief(session.confirmedBrief),
    clarifications: session.confirmedBrief
      ? [
          session.confirmedBrief.budget.maxUsd != null
            ? `Budget $${session.confirmedBrief.budget.maxUsd.toLocaleString("en-US")}${
                session.confirmedBrief.budget.userQuote
                  ? ` (“${session.confirmedBrief.budget.userQuote}”)`
                  : ""
              }`
            : null,
          session.confirmedBrief.zip
            ? `Location ${session.confirmedBrief.zip}${
                session.confirmedBrief.radiusMi != null
                  ? ` · ${session.confirmedBrief.radiusMi} mi`
                  : ""
              }`
            : null,
          // The chat card's words (formatShopperBriefForPeople), never raw key=value pairs.
          ...(session.confirmedBrief.hardConstraints ?? []).map((c) => `You asked for: ${shopperConstraintText(c)}`),
          ...(session.confirmedBrief.softConstraints ?? []).map((c) => `Nice to have: ${shopperConstraintText(c)}`),
          ...(session.confirmedBrief.agreedRelaxations ?? []).map((c) => `You agreed to relax: ${shopperConstraintText(c)}`),
        ].filter((line): line is string => Boolean(line))
      : [],
    listings,
    picks: chosenVin ? [chosenVin] : [],
    // Generic SourceId kept for legacy run store; per-VIN checklist is on each listing.
    sources: journalMeta.toolCalls > 0 ? ["cars_for_sale"] : [],
    queryCount: journalMeta.toolCalls,
    verdict: mapped.agentVerdict.verdict,
    confidence: mapped.agentVerdict.confidence,
    buyerMessage: assistantSummary,
    creditsCharged: charged ? 1 : 0,
    spendKey: session.spendKey,
    proofs: [
      ...proofsFromServSteps(mapped.agentVerdict.serv_steps),
      {
        purpose: "facts_given",
        status: "ok",
        responseId: null,
        model: null,
        timestamp: null,
        detail:
          "Fixed data step (not a check the triage or review graph named): code looked up each compared car's factory identity, public records, and local same-model asking prices.",
        note:
          "Fixed data step (not a check the triage or review graph named): code looked up each compared car's factory identity, public records, and local same-model asking prices.",
      },
    ],
    searchCounts,
    terminal: true,
  });

  if (runId) {
    await sealDeliveredRunSafely({
      kv: input.kv,
      runId,
      runPayload: {
        runId,
        kind: "find",
        pick: chosenVin,
        verdict: mapped.agentVerdict.verdict,
        confidence: mapped.agentVerdict.confidence,
        shown: listings.map((row) => row.vin),
      },
      agentVerdict: mapped.agentVerdict,
    });
  }

  const result: Record<string, unknown> = {
    ok: true,
    need,
    bestDeal: mapped.bestDeal,
    pickAgentVerdict: mapped.agentVerdict,
    pickSecondPass: graphCheck.secondPass,
    pickProofRecords: graphCheck.proofRecords,
    offerPool: mapped.offerPool,
    shortlistKeys: mapped.shortlistKeys,
    sourcesCheckedByVin: mapped.sourcesCheckedByVin,
    priceBadgeByVin: cardEvidence.priceBadgeByVin,
    agentNoteByVin,
    cards,
    searchCounts,
    agentLoop: {
      agentMode: agent.agentMode,
      toolRounds: agent.toolRounds,
      verdictReached: true,
      relaxedConditions: agent.relaxedConditions,
      journalServCalls: journalMeta.servCalls,
      journalToolCalls: journalMeta.toolCalls,
      servUsageTotal: journalMeta.servUsageTotal,
      carsFound: mapped.offerPool.length,
      passReason: agent.verdict.passReason,
      featuresActive: journalMeta.featuresActive,
      featuresActivePerCall: journalMeta.featuresActivePerCall,
      featureRejections: journalMeta.featureRejections,
      servResponseIds: journalMeta.servResponseIds,
    },
    honesty: nothingFits
      ? (agent.verdict.passReason
          ? `SERV searched live inventory. The shortlist graph said nothing fit: ${agent.verdict.passReason}`
          : "SERV searched live inventory. The shortlist graph returned no cars, without a written reason.")
      : "SERV searched live inventory and chose from returned listings.",
    creditNote: reportCreditNote({
      charged,
      skipCredit: input.skipCredit === true,
      delivered: !nothingFits,
      nothingFit: nothingFits,
      product: "find",
    }),
    charged,
    balance,
    transcript: session.messages,
    confirmedBrief: session.confirmedBrief,
    runId,
  };

  session.result = result;
  session.charged = charged;
  session.status = "done";
  session.checkpoint = null;
  session.pendingQuestion = null;
  session.updatedAt = new Date().toISOString();
  await storeFindChatSession(input.kv, session);
  await storeFindSearchDelivery(input.kv, session.spendKey, result);

  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      status: "done",
      sessionId: session.sessionId,
      messages: session.messages,
      result,
      charged,
      balance,
    },
  };
}


function finishFindReviewFromShortlist(
  ready: FindAgentLoopReviewReady,
  screen: FindShortlistOnceResult,
): Exclude<FindAgentLoopResult, FindAgentLoopReviewReady> {
  const journal = [...ready.journal, ...screen.journal];
  if (!screen.ok) {
    return {
      ok: false,
      agentMode: ready.agentMode,
      requestedMode: ready.requestedMode,
      toolRounds: ready.toolRounds,
      verdictReached: false,
      error: screen.error,
      message: screen.message,
      journal,
      knownVins: ready.knownVins,
      listingsByVin: ready.listingsByVin,
      featureRejections: ready.featureRejections,
      featureFlags: ready.featureFlags,
      servFeatures: ready.servFeatures,
      shopperFacts: ready.shopperFacts,
      reviewCapacity: ready.reviewCapacity,
    };
  }
  return shortlistAsFindLoopSuccess(ready, screen, journal);
}

function shortlistAsFindLoopSuccess(
  ready: FindAgentLoopReviewReady,
  screen: Extract<FindShortlistOnceResult, { ok: true }>,
  journal: FindAgentLoopReviewReady["journal"],
): Extract<FindAgentLoopResult, { ok: true; verdictReached: true }> {
  const picks: FindAgentPick[] = screen.nothingFits
    ? []
    : screen.vins.map((vin) => {
        const listing = ready.listingsByVin.get(vin);
        const reason =
          screen.reasons[vin] ?? "The screen graph kept this car for the review graph.";
        const label = listing
          ? [listing.year, listing.make, listing.model, listing.trim].filter(Boolean).join(" ").trim() || vin
          : vin;
        return {
          vin,
          label,
          action: "inspect_first" as const,
          offerUsd: null,
          openingOffer: null,
          walkAway: null,
          why: reason,
        };
      });
  const verdict: FindAgentVerdict = {
    picks,
    summary: screen.nothingFits
      ? screen.reason
      : `The screen graph kept ${picks.length} car${picks.length === 1 ? "" : "s"} for the review graph.`,
    confidence: "medium",
    passReason: screen.nothingFits ? screen.reason : null,
    relaxedConditions: [],
  };
  return {
    ok: true,
    agentMode: ready.agentMode,
    requestedMode: ready.requestedMode,
    toolRounds: ready.toolRounds,
    verdictReached: true,
    verdict,
    relaxedConditions: [],
    journal,
    knownVins: ready.knownVins,
    listingsByVin: ready.listingsByVin,
    searchCenter: ready.searchCenter ?? null,
    droppedPicks: [],
    featureRejections: ready.featureRejections,
    featureFlags: ready.featureFlags,
    servFeatures: ready.servFeatures,
    shopperFacts: ready.shopperFacts,
  };
}

/** Runs in the find graph mode, so shared SERV profiles reach this mode's own graphs (graph-registry.ts). */
export async function runFindChatTurn(...args: Parameters<typeof runFindChatTurn__graphModeInner>): ReturnType<typeof runFindChatTurn__graphModeInner> {
  return withRunUsage(() => withGraphMode("find", () => runFindChatTurn__graphModeInner(...args)));
}
