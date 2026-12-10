/**
 * Resale chat intake — one SERV conversation (ask_shopper + search tools).
 * Briefing turns stay free. Confirming the brief reserves 1 credit BEFORE search SERV;
 * commit on a chosen flip; release on nothing-fits / error.
 */
import { buyerFacingSearchFailure, isGraphDirectedCapacityText, looksLikeInternalServError } from "@/domain/buyer-facing-error";
import { reportCreditNote } from "@/domain/report-credit-notes";
import { emptyAgentVerdict } from "@/domain/agent-verdict-schema";
import { servStepsFromJournalCalls } from "@/server/serv/graph-call-provenance";
import { withGraphMode } from "@/server/serv/graph-mode";
import { adoptRunUsage, currentRunUsage, withRunUsage } from "@/io/run-usage-ledger";
import type { RunUsage } from "@/domain/run-usage";
import { alternativesToShow, orderByReview, screeningShortlistKeys } from "@/domain/resale-review-view";
import { briefTargetProfitUsd } from "@/domain/brief-target-profit";
import { FIRST_TURN_RETRY_MESSAGE } from "@/server/serv/first-turn-reply";
import { BRIEF_CONFIRMED_MESSAGE, CHAT_CONTINUE_PROGRESS, formatServChatTranscript, type ServChatMessage } from "@/domain/serv-chat";
import { chatProgressWriter, readChatProgress } from "@/server/chat-progress";
import { SEARCH_PROGRESS_PREFIX, searchCountsFrom, searchFinishedLine, searchProgressLine } from "@/domain/search-outcome";
import { findChainNoPickCopy, triageFailureFromJournal, triagePickedFromJournal } from "@/domain/find-chain-copy";
import { searchCountsFromHardLimits } from "@/server/serv/mode-graph-chain";
import {
  chatLimitViolation,
  briefForConfirmation,
  formatShopperBriefForPeople,
  type ShopperBrief,
} from "@/domain/shopper-brief";
import { flipVinIdentityResolver, type VinIdentityResolver } from "@/io/vin-identity";
import { createResaleCompsFetcher } from "@/server/resale-comps";
import { makeAgentLoopDeadline } from "@/domain/agent-loop-deadline";
import { RESALE_INTERNAL_BUDGET_MS } from "@/domain/resale-deadline";
import { resaleSearchInputFromBrief, type ResaleSearchInput } from "@/domain/resale-search-input";
import { TtlCache } from "@/io/cache";
import { creditBalance } from "@/io/credit-book";
import type { Kv } from "@/io/kv";
import { MemoryCounter } from "@/io/quota";
import { runResaleAgentLoop, summarizeResaleAgentJournal } from "@/server/resale-agent/loop";
import {
  parkedReviewProgress,
  stepResaleDecide,
  parkAgentForDecide,
  resaleDecideGraphId,
  restoreAgentForDecide,
  shouldDeferResaleGraph,
  resaleAfterSearchDecideNote,
  type PendingResaleDecide,
} from "@/server/resale-graph-decide";
import {
  findSearchIdempotencyKey,
  resaleSearchSpendKey,
  storeResaleSearchDelivery,
} from "@/server/resale-search-credit";
import {
  commitSearchCreditOnDelivery,
  creditsRequiredBody,
  releaseSearchCredit,
  reserveSearchCreditBeforeServ,
  reserveTrialSearchQuota,
  searchReservationFailureBody,
  searchReservationFailureStatus,
} from "@/server/search-billing-gate";
import { syncResaleRun } from "@/server/run-sync";
import { sealDeliveredRunSafely } from "@/server/seal-decision-audit";
import type { AgentLoopCheckpoint } from "@/server/serv/agent-loop-checkpoint";

type Session = {
  sessionId: string;
  userId: string;
  messages: ServChatMessage[];
  checkpoint: AgentLoopCheckpoint | null;
  status: "open" | "awaiting_user" | "searching" | "done" | "failed";
  pendingQuestion: string | null;
  pendingBrief: ShopperBrief | null;
  confirmedBrief: ShopperBrief | null;
  spendKey: string;
  idempotencyKey: string;
  reserved: boolean;
  charged: boolean;
  result: Record<string, unknown> | null;
  /** Finished loop result waiting for the decide graph on the next hop (too little time left in the last one). */
  pendingDecide?: PendingResaleDecide | null;
  /** The run's usage ledger so far, carried across the turns of one search (see run-usage-ledger.ts). */
  runUsage?: RunUsage | null;
  updatedAt: string;
};

/** Vercel route cap for one chat hop, minus headroom (route maxDuration 300 s). */
const RESALE_CHAT_ROUTE_CAP_MS = 285_000;

const key = (id: string) => `resale:chat:v1:${id}`;

async function load(kv: Kv, id: string): Promise<Session | null> {
  const raw = await kv.get(key(id));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Session;
    parsed.confirmedBrief = parsed.confirmedBrief ?? null;
    parsed.pendingBrief = parsed.pendingBrief ?? null;
    parsed.reserved = parsed.reserved ?? false;
    parsed.idempotencyKey = parsed.idempotencyKey ?? parsed.sessionId;
    return parsed;
  } catch {
    return null;
  }
}

/** Read-only: a saved Resale chat session for its owner (null when missing or another account's). */
export async function loadResaleChatSessionForOwner(
  kv: Kv,
  sessionId: string,
  userId: string,
): Promise<Pick<Session, "sessionId" | "status" | "confirmedBrief" | "result"> | null> {
  const session = await load(kv, sessionId);
  if (!session || session.userId !== userId) return null;
  return session;
}

/**
 * The decision's live status for the chat's poll (live Flip 17): the latest real step line, kept apart from the
 * session so a poll never races the turn's own save. Only the session's owner reads it.
 */
const progressKey = (id: string) => `resale:chat:progress:v1:${id}`;

export function decideProgressWriter(kv: Kv, sessionId: string) {
  return chatProgressWriter(kv, progressKey(sessionId));
}

/** Read-only peek at the decision's latest step for the session's owner; never runs or changes a turn. */
export async function peekResaleChatProgress(
  kv: Kv,
  userId: string,
  sessionId: string,
): Promise<{ ok: true; status: "progress"; sessionId: string; line: string | null; at: string | null } | null> {
  const session = await load(kv, sessionId);
  if (!session || session.userId !== userId) return null;
  const { line, at } = await readChatProgress(kv, progressKey(sessionId));
  return { ok: true, status: "progress", sessionId, line, at };
}

export type ResaleChatRestore = {
  ok: true;
  sessionId: string;
  status: "ask" | "brief" | "continue" | "done";
  messages: Session["messages"];
  question: string | null;
  brief: Session["pendingBrief"];
  result: Record<string, unknown> | null;
  charged: boolean;
};

/** Read-only snapshot of an in-progress Resale chat for the session's owner. Does not run a turn. */
export async function restoreResaleChatSession(
  kv: Kv,
  userId: string,
  sessionId: string,
): Promise<ResaleChatRestore | null> {
  const session = await load(kv, sessionId);
  if (!session || session.userId !== userId) return null;
  const awaiting = session.status === "awaiting_user";
  const status: ResaleChatRestore["status"] = session.status === "done" || session.status === "failed"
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

async function save(kv: Kv, s: Session) {
  const usage = currentRunUsage();
  if (usage) s.runUsage = usage;
  await kv.set(key(s.sessionId), JSON.stringify(s));
}

async function runResaleChatTurn__graphModeInner(input: {
  kv: Kv;
  /** VIN identity resolver (tests inject one; production builds it from this turn's fetch and KV). */
  identity?: VinIdentityResolver;
  userId: string;
  sessionId?: string | null;
  message?: string | null;
  continue?: boolean;
  confirmBrief?: boolean;
  skipCredit?: boolean;
  servKey: string;
  autodevKey: string;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const turnStartedAtMs = Date.now();
  const fetchImpl = input.fetchImpl ?? fetch;
  let session = input.sessionId?.trim() ? await load(input.kv, input.sessionId.trim()) : null;
  if (session && session.userId !== input.userId) {
    return { ok: false, status: 403, body: { ok: false, error: "forbidden", message: "Wrong account." } };
  }
  if (session) adoptRunUsage(session.runUsage);
  const userText = typeof input.message === "string" ? input.message.trim() : "";
  const isContinue = input.continue === true;
  const confirmBrief = input.confirmBrief === true;

  if (!session) {
    if (!userText) {
      return { ok: false, status: 400, body: { ok: false, error: "message_required", message: "Send a message." } };
    }
    if (!input.skipCredit) {
      const bal = await creditBalance(input.kv, input.userId);
      if (bal < 1) {
        return {
          ok: false,
          status: 403,
          body: creditsRequiredBody({ balance: bal, surface: "resale" }),
        };
      }
    }
    const idem = findSearchIdempotencyKey({ clientKey: null });
    if (!input.skipCredit) {
      const quota = await reserveTrialSearchQuota(input.kv, input.userId, `resale:${idem}`);
      if (!quota.ok) {
        const reason = quota.reason === "limit" ? "trial_limit" : "quota_unavailable";
        return {
          ok: false,
          status: searchReservationFailureStatus(reason),
          body: searchReservationFailureBody({
            balance: await creditBalance(input.kv, input.userId),
            surface: "resale",
            reason,
            trialUsed: quota.used,
            trialLimit: quota.limit,
          }),
        };
      }
    }
    session = {
      sessionId: crypto.randomUUID(),
      userId: input.userId,
      messages: [{ role: "user", content: userText, at: new Date().toISOString() }],
      checkpoint: null,
      status: "searching",
      pendingQuestion: null,
      pendingBrief: null,
      confirmedBrief: null,
      idempotencyKey: idem,
      spendKey: resaleSearchSpendKey(input.userId, idem),
      reserved: false,
      charged: false,
      result: null,
      updatedAt: new Date().toISOString(),
    };
  } else if (session.status === "done" && session.result) {
    return {
      ok: true,
      status: 200,
      body: { ok: true, status: "done", sessionId: session.sessionId, messages: session.messages, result: session.result, charged: session.charged },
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
    session.status = "searching";
    session.pendingQuestion = null;
    if (!input.skipCredit && !session.reserved && !session.charged) {
      const reserved = await reserveSearchCreditBeforeServ(
        input.kv,
        "resale",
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
              surface: "resale",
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
    session.status = "searching";
    session.pendingQuestion = null;
    session.pendingBrief = null;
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

  const limit = chatLimitViolation({
    message: userText,
    messages: session.messages,
    // Message already appended above when present — do not double-count.
    addingUserMessage: false,
  });
  if (!limit.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        error: "chat_limit",
        message: limit.message,
        sessionId: session.sessionId,
        messages: session.messages,
        charged: false,
      },
    };
  }

  const transcript = formatServChatTranscript(session.messages);
  const shopperReply = !confirmBrief && session.checkpoint?.pendingAskQuestion && userText ? userText : null;
  const parkedState = isContinue && session.pendingDecide ? session.pendingDecide : null;
  const parked = parkedState ? restoreAgentForDecide(parkedState) : null;
  const agent = parked ?? await runResaleAgentLoop({
    note: transcript,
    shopperContext: null,
    checkpoint: session.checkpoint,
    shopperReply,
    briefConfirmed: confirmBrief,
    requireBriefConfirm: true,
    budgetMs: RESALE_INTERNAL_BUDGET_MS,
    deadline: makeAgentLoopDeadline(RESALE_INTERNAL_BUDGET_MS),
    deps: {
      servKey: input.servKey,
      autodevKey: input.autodevKey,
      fetch: fetchImpl,
      servBaseUrl: input.servBaseUrl,
      autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      budgetUsd: session.checkpoint?.shopperFacts?.budgetUsd ?? null,
    },
  });

  if ("awaitUser" in agent && agent.awaitUser) {
    const a = agent;
    session.checkpoint = a.checkpoint;
    session.pendingQuestion = a.question;
    session.pendingBrief = a.awaitKind === "brief" ? (a.brief ?? null) : null;
    session.status = "awaiting_user";
    session.messages.push({ role: "assistant", content: a.question, at: new Date().toISOString() });
    await save(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        status: a.awaitKind === "brief" ? "brief" : "ask",
        sessionId: session.sessionId,
        messages: session.messages,
        question: a.question,
        brief: session.pendingBrief,
        charged: false,
      },
    };
  }
  if ("continue" in agent && agent.continue) {
    session.checkpoint = agent.checkpoint;
    session.status = "searching";
    // Real counts from the loop's journal, one line updated in place as the search goes on.
    const line = searchProgressLine({ journal: agent.journal ?? [], carsSeen: agent.knownVins?.length ?? 0 });
    const last = session.messages[session.messages.length - 1];
    const progress = { role: "progress" as const, content: line, at: new Date().toISOString() };
    if (last?.role === "progress" && (last.content === CHAT_CONTINUE_PROGRESS || last.content.startsWith(SEARCH_PROGRESS_PREFIX))) {
      session.messages[session.messages.length - 1] = progress;
    } else {
      session.messages.push(progress);
    }
    await save(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: { ok: true, status: "continue", sessionId: session.sessionId, messages: session.messages, detail: isGraphDirectedCapacityText(agent.message) ? undefined : agent.message, charged: false },
    };
  }
  if (!agent.ok && !session.confirmedBrief && !session.reserved) {
    // Nothing was started or charged (the brief is not confirmed): a failed turn must not end the chat.
    const checkpoint = "checkpoint" in agent ? agent.checkpoint : null;
    const pendingBrief =
      (checkpoint && typeof checkpoint === "object" ? (checkpoint as { pendingBrief?: ShopperBrief | null }).pendingBrief : null) ??
      session.pendingBrief;
    if (pendingBrief) {
      session.checkpoint = (checkpoint as typeof session.checkpoint) ?? session.checkpoint;
      session.pendingBrief = pendingBrief;
      session.pendingQuestion = formatShopperBriefForPeople(pendingBrief) || session.pendingQuestion;
      session.status = "awaiting_user";
      if (session.pendingQuestion) {
        session.messages.push({ role: "assistant", content: session.pendingQuestion, at: new Date().toISOString() });
      }
      await save(input.kv, session);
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
    await save(input.kv, session);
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
    const failListings =
      "listingsByVin" in agent && agent.listingsByVin ? [...agent.listingsByVin.values()] : [];
    const fromListings =
      failListings.length > 0
        ? searchCountsFromHardLimits({ journal: agent.journal ?? [], listings: failListings, eligibility: null })
        : null;
    const fromJournal = searchCountsFrom({ journal: agent.journal ?? [], passedLimits: 0, dropped: [] });
    const honestCounts = fromListings
      ? { ...fromListings, providerFailure: null, limitsChecked: true }
      : fromJournal.found > 0
        ? { ...fromJournal, limitsChecked: false, providerFailure: null }
        : fromJournal;
    const triageFailure = triageFailureFromJournal(
      agent.journal ?? [],
      "error" in agent ? agent.error : null,
      agent.message,
    );
    const honesty = triageFailure
      ? findChainNoPickCopy({
          found: honestCounts.found,
          passedLimits: honestCounts.passedLimits > 0 ? honestCounts.passedLimits : honestCounts.found,
          triagePicked: triagePickedFromJournal(agent.journal ?? []),
          shortlistCount: 0,
          shortlistStatus: "triage_failed",
          triageFailure,
        }).objection
      : buyerFacingSearchFailure(
          agent.message,
          "error" in agent ? agent.error : null,
          "We couldn't finish this flip search. Nothing was charged; please try again.",
        );
    const servSteps = servStepsFromJournalCalls(agent.journal ?? []);
    const agentVerdict = emptyAgentVerdict({
      serv_steps: servSteps,
      no_serv_step: servSteps.length === 0,
    });
    if (session.reserved && !session.charged && !input.skipCredit) {
      await releaseSearchCredit(input.kv, input.userId, session.spendKey);
      session.reserved = false;
    }
    session.status = "done";
    const journalMeta = summarizeResaleAgentJournal(agent.journal ?? []);
    const failBrief = session.confirmedBrief;
    const runId = await syncResaleRun(input.kv, {
      ownerId: input.userId,
      note: failBrief ? formatShopperBriefForPeople(failBrief, { confirmed: true }) : "",
      limits: failBrief?.limits ?? null,
      search: failBrief
        ? {
            budgetUsd: failBrief.budget.maxUsd ?? 1,
            zip: failBrief.zip ?? null,
            distanceMiles: failBrief.radiusMi ?? null,
            yearMin: null,
            yearMax: null,
            milesMax: null,
            sellWithinDays: null,
          }
        : null,
      client: {
        best: null,
        alternatives: [],
        agentVerdict,
        message: honesty,
        chargedCredit: false,
        done: true,
        emptyReason: "error" in agent && agent.error ? String(agent.error) : "could_not_finish",
        providerQueriesUsed: journalMeta.toolCalls,
        searchCounts: honestCounts,
      },
    });
    if (runId) {
      await sealDeliveredRunSafely({
        kv: input.kv,
        runId,
        runPayload: {
          runId,
          kind: "resale",
          pick: null,
          verdict: null,
          confidence: null,
          shown: [],
        },
        agentVerdict,
        resaleJournal: null,
      });
    }
    const honestyWithRun = runId
      ? `${honesty} This incomplete search is saved at /run/${runId}. Check this saved decision: /verify?id=${runId}.`
      : honesty;
    session.messages.push({ role: "assistant", content: honestyWithRun, at: new Date().toISOString() });
    const result = {
      ok: false,
      searchFailedAtProvider: Boolean(searchCountsFrom({ journal: agent.journal ?? [], passedLimits: 0, dropped: [] }).providerFailure),
      best: null,
      alternatives: [],
      agentVerdict,
      message: honestyWithRun,
      charged: false,
      creditNote: "No report credit charged — incomplete search released the reservation.",
      transcript: session.messages,
      journalMeta,
      passReason: null,
      confirmedBrief: session.confirmedBrief,
      runId,
      agentLoop: {
        agentMode: "agentMode" in agent ? agent.agentMode : null,
        toolRounds: "toolRounds" in agent ? agent.toolRounds : 0,
        verdictReached: false,
        relaxedConditions: [],
        journalServCalls: journalMeta.servCalls,
        journalToolCalls: journalMeta.toolCalls,
        servUsageTotal: journalMeta.servUsageTotal,
        carsFound: honestCounts.found || ("knownVins" in agent ? agent.knownVins.length : 0),
        passReason: null,
        featuresActive: journalMeta.featuresActive,
        featuresActivePerCall: journalMeta.featuresActivePerCall,
        featureRejections: journalMeta.featureRejections,
        servResponseIds: journalMeta.servResponseIds,
      },
      error: "error" in agent ? agent.error : "could_not_finish",
    };
    session.result = result;
    session.checkpoint = null;
    await save(input.kv, session);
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
        runId,
        message: honestyWithRun,
      },
    };

  }

  const graphId = resaleDecideGraphId();
  const remainingMs = () => RESALE_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs);
  if (!parked && shouldDeferResaleGraph({ graphId, servKey: input.servKey, remainingMs: remainingMs(), reviewAll: true })) {
    // The review graph never runs on what the search left of this request: it starts on a fresh request with its
    // own budget, and continues over as many requests as its rounds need.
    session.pendingDecide = parkAgentForDecide(agent);
    session.checkpoint = null;
    session.status = "searching";
    const stopped = "searchStoppedEarly" in agent && agent.searchStoppedEarly ? `${agent.searchStoppedEarly} ` : "";
    const note = `${stopped}${searchFinishedLine({ journal: agent.journal ?? [], carsSeen: agent.knownVins.length })} ${resaleAfterSearchDecideNote(agent.verdict.picks.length)}`;
    session.messages.push({ role: "progress", content: note, at: new Date().toISOString() });
    await save(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: { ok: true, status: "continue", sessionId: session.sessionId, messages: session.messages, detail: note, charged: false },
    };
  }
  session.pendingDecide = null;
  const brief = session.confirmedBrief;
  const fromAgent = [...agent.pnlByVin.values()].find((r) => r.targetProfitUsd != null)?.targetProfitUsd;
  const extras = {
    targetProfitUsd: fromAgent ?? briefTargetProfitUsd(brief),
    freeText: formatServChatTranscript(session.messages),
  };
  const searchInput: ResaleSearchInput = brief
    ? resaleSearchInputFromBrief(brief, extras)
    : resaleSearchInputFromBrief(
        { summary: "", budget: { maxUsd: 1, userQuote: null }, zip: null, radiusMi: null, notes: null },
        extras,
      );
  // One decision chokepoint (shared with resale-job): hard limits on input, pick and publish;
  // the review graph decides; code caps the action and never swaps the car.
  const identity = input.identity ?? flipVinIdentityResolver({ fetch: fetchImpl, kv: input.kv });
  const status = decideProgressWriter(input.kv, session.sessionId);
  status.write("Checking every car against your hard limits and its VIN record…");
  const step = await stepResaleDecide({
    onProgress: status.write,
    agent,
    identity,
    searchInput,
    brief,
    graphId,
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl,
    remainingMs: remainingMs(),
    // Flip: the graph reviews every eligible car (group rounds + final), not only the first five.
    // When triage already chose a review set (including after a search graph failure), stay inside that set.
    candidateVins:
      "reviewVins" in agent && Array.isArray(agent.reviewVins)
        ? new Set(agent.reviewVins.map((vin) => vin.trim().toUpperCase()).filter(Boolean))
        : undefined,
    triageChecks: "triageChecks" in agent ? agent.triageChecks : undefined,
    checkToolDeps: {
      fetch: fetchImpl,
      autodevKey: input.autodevKey,
      autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter(), identity },
      deadline: makeAgentLoopDeadline(remainingMs()),
    },
    reviewAll: true,
    // Real profit numbers for the top unpriced cars: bounded, cached Auto.dev comps.
    fetchComps: input.autodevKey
      ? createResaleCompsFetcher({
          fetch: fetchImpl,
          autodevKey: input.autodevKey,
          zip: searchInput.zip,
          radiusMi: searchInput.distanceMiles,
          kv: input.kv,
          identity,
        })
      : undefined,
    review: { resume: parkedReviewProgress(parkedState), pausable: Boolean(parkedState) },
  }).finally(() => status.clear());
  if (step.pending && parkedState) {
    // The review's rounds did not all fit in this request: save where it stands and continue on the next one.
    session.pendingDecide = { ...parkedState, review: step.pending };
    session.checkpoint = null;
    session.status = "searching";
    const last = session.messages[session.messages.length - 1];
    const progress = { role: "progress" as const, content: step.note, at: new Date().toISOString() };
    if (last?.role === "progress" && /^(The review graph is comparing|Preparing the cars for the review graph|Search finished[.:])/.test(last.content)) {
      session.messages[session.messages.length - 1] = progress;
    } else {
      session.messages.push(progress);
    }
    await save(input.kv, session);
    return {
      ok: true,
      status: 200,
      body: { ok: true, status: "continue", sessionId: session.sessionId, messages: session.messages, detail: step.note, charged: false },
    };
  }
  const settled = step.out!;
  session.pendingDecide = null;
  const decidedVin = settled.decision.pickVin;
  const best = decidedVin ? settled.decision.eligible.find((r) => r.vin.toUpperCase() === decidedVin) ?? null : null;
  // Alternatives come only from cars that passed the hard limits, in the review's order (live Flip 13): the graph's
  // ranking, then the screening's shortlist, then the cars it left out; never re-ranked by profit.
  const alternatives = orderByReview(
    settled.decision.eligible,
    settled.delivery.agentVerdict?.review ?? null,
    settled.delivery.agentVerdict?.ranking ?? null,
  );
  const shownAlternatives = alternativesToShow(
    alternatives.filter((row) => row.vin !== best?.vin),
    screeningShortlistKeys(settled.delivery.agentVerdict?.review ?? null),
  );
  const summary = settled.summary?.trim() || "Resale search finished.";
  session.messages.push({ role: "assistant", content: summary, at: new Date().toISOString() });
  const journalMeta = summarizeResaleAgentJournal(agent.journal);
  const passReason = best ? null : summary;
  // Commit only a chosen flip — nothing-fits releases.
  const shouldCharge = Boolean(best);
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
  const runId = await syncResaleRun(input.kv, {
    ownerId: input.userId,
    note: brief ? formatShopperBriefForPeople(brief, { confirmed: true }) : searchInput.freeText || "",
    limits: brief?.limits ?? null,
    search: {
      budgetUsd: searchInput.budgetUsd,
      zip: searchInput.zip,
      distanceMiles: searchInput.distanceMiles,
      yearMin: searchInput.yearMin,
      yearMax: searchInput.yearMax,
      milesMax: searchInput.milesMax,
      sellWithinDays: searchInput.sellWithinDays,
    },
    client: {
      ...settled.delivery,
      best,
      alternatives: shownAlternatives,
      chargedCredit: charged,
      done: true,
      message: summary,
      providerQueriesUsed: journalMeta.toolCalls,
    },
  });
  if (runId) {
    await sealDeliveredRunSafely({
      kv: input.kv,
      runId,
      runPayload: {
        runId,
        kind: "resale",
        pick: best?.vin ?? null,
        verdict: settled.delivery.agentVerdict?.verdict ?? null,
        confidence: settled.delivery.agentVerdict?.confidence ?? null,
        shown: [best, ...shownAlternatives].flatMap((row) =>
          row ? [{ vin: row.vin, askUsd: row.askingUsd ?? null, profitMidUsd: row.profitMidUsd ?? null }] : [],
        ),
      },
      agentVerdict: settled.delivery.agentVerdict ?? null,
      resaleJournal: settled.delivery.journal ?? null,
    });
  }
  const result = {
    ok: true,
    searchFailedAtProvider: Boolean(searchCountsFrom({ journal: agent.journal ?? [], passedLimits: 0, dropped: [] }).providerFailure),
    best,
    alternatives: shownAlternatives,
    agentVerdict: settled.delivery.agentVerdict ?? null,
    journal: settled.delivery.journal ?? null,
    sourcesCheckedByVin: settled.delivery.sourcesCheckedByVin ?? {},
    message: summary,
    charged,
    balance,
    creditNote: reportCreditNote({
      charged,
      skipCredit: input.skipCredit === true,
      delivered: Boolean(best),
      nothingFit: !best,
      product: "resale",
    }),
    transcript: session.messages,
    journalMeta,
    passReason,
    confirmedBrief: session.confirmedBrief,
    runId,
    agentLoop: {
      agentMode: agent.agentMode,
      toolRounds: agent.toolRounds,
      verdictReached: true,
      relaxedConditions: agent.relaxedConditions,
      journalServCalls: journalMeta.servCalls,
      journalToolCalls: journalMeta.toolCalls,
      servUsageTotal: journalMeta.servUsageTotal,
      carsFound: agent.knownVins.length,
      passReason,
      featuresActive: journalMeta.featuresActive,
      featuresActivePerCall: journalMeta.featuresActivePerCall,
      featureRejections: journalMeta.featureRejections,
      servResponseIds: journalMeta.servResponseIds,
    },
  };
  session.result = result;
  session.charged = charged;
  session.status = "done";
  session.checkpoint = null;
  await save(input.kv, session);
  await storeResaleSearchDelivery(input.kv, session.spendKey, result);
  return {
    ok: true,
    status: 200,
    body: { ok: true, status: "done", sessionId: session.sessionId, messages: session.messages, result, charged, balance },
  };
}

/** Runs in the resale graph mode, so shared SERV profiles reach this mode's own graphs (graph-registry.ts). */
export async function runResaleChatTurn(...args: Parameters<typeof runResaleChatTurn__graphModeInner>): ReturnType<typeof runResaleChatTurn__graphModeInner> {
  return withRunUsage(() => withGraphMode("resale", () => runResaleChatTurn__graphModeInner(...args)));
}
