/**
 * Find chat intake — one SERV conversation (ask_shopper + search tools).
 * Briefing turns stay free. Confirming the brief reserves 1 credit BEFORE search SERV;
 * commit on a chosen car; release on nothing-fits / error / no car.
 */
import { FIRST_TURN_RETRY_MESSAGE } from "@/server/serv/first-turn-reply";
import { findDeliveryChargesCredit } from "@/domain/find-delivery";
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
  runFindAgentLoop,
  searchesFromFindJournal,
  summarizeFindAgentJournal,
  type FindAgentLoopResult,
} from "@/server/find-agent/loop";
import { findCardEvidence, runFindGraphDecide } from "@/server/find-graph-decide";
import { formatSourcesCheckedLine } from "@/domain/serv-evidence-gate";
import { mapFindAgentLoopToDecide } from "@/server/find-agent/map-to-decide";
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
import { listingsFromBestDeal, proofsFromServSteps, syncRunSafely } from "@/server/run-sync";
import { sealDeliveredRunSafely } from "@/server/seal-decision-audit";
import type { AgentLoopCheckpoint } from "@/server/serv/agent-loop-checkpoint";
import { briefForConfirmation, formatShopperBriefForPeople } from "@/domain/shopper-brief";
import { sourceAttemptsFromEvidenceRows } from "@/domain/normalized-vehicle";
import { clipBuyerText } from "@/domain/normalized-vehicle";
import { findEligibilityContextFrom } from "@/domain/find-hard-eligibility";

/** A per-VIN sources line in `unknowns`: "<VIN>: Sources: ...". */
const SOURCES_UNKNOWN_LINE = /^[A-Z0-9]{11,17}: Sources:/;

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
  await kv.set(sessionKey(session.sessionId), JSON.stringify(session));
}

function progressFromJournal(agent: FindAgentLoopResult): string[] {
  const lines: string[] = [];
  for (const entry of agent.journal) {
    if (entry.kind !== "tool") continue;
    if (entry.name === "ask_shopper" || entry.name === "record_shopper_facts") continue;
    if (entry.name.startsWith("_")) continue;
    const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (summary) lines.push(summary);
  }
  return lines.slice(-6);
}

/** Find chat route maxDuration is 300s; keep 15s headroom for the session write. */
const FIND_CHAT_ROUTE_CAP_MS = 285_000;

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
    bodyStyle: (eligibility.bodyStyle as StructuredNeed["bodyStyle"]) ?? null,
    milesMax: eligibility.milesMax ?? null,
    yearMin: eligibility.yearMin ?? null,
    yearMax: eligibility.yearMax ?? null,
  };
}

export async function runFindChatTurn(input: {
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
          body: searchReservationFailureBody({ balance: bal, surface: "find", reason }),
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

  const agent = await runFindAgentLoop({
    note: transcript,
    formEdits: null,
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
      autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      budgetUsd: null,
      budgetProvenance: null,
      servVerdictFeatures: session.servVerdictFeatures === "off" ? "off" : (input.servVerdictFeatures ?? "on"),
    },
  });

  for (const line of progressFromJournal(agent)) {
    const last = session.messages[session.messages.length - 1];
    if (last?.role === "progress" && last.content === line) continue;
    session.messages.push({ role: "progress", content: line, at: new Date().toISOString() });
  }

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
    const lastLine = session.messages[session.messages.length - 1];
    if (!(lastLine?.role === "progress" && lastLine.content === CHAT_CONTINUE_PROGRESS)) {
      session.messages.push({ role: "progress", content: CHAT_CONTINUE_PROGRESS, at: new Date().toISOString() });
    }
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
        detail: agent.message,
        charged: false,
      },
    };
  }

  if (!agent.ok && !session.confirmedBrief && !session.reserved) {
    // Nothing was started or charged (the brief is not confirmed): a failed turn must not end the chat.
    // The shopper keeps the input and gets a plain message; the next message re-runs from the transcript.
    session.checkpoint = null;
    session.pendingBrief = null;
    session.pendingQuestion = FIRST_TURN_RETRY_MESSAGE;
    session.status = "awaiting_user";
    session.messages.push({ role: "assistant", content: FIRST_TURN_RETRY_MESSAGE, at: new Date().toISOString() });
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
        question: FIRST_TURN_RETRY_MESSAGE,
        brief: null,
        charged: false,
      },
    };
  }
  if (!agent.ok) {
    // Boundary / terminal failures never 502 — honest couldn't-finish after repairs.
    const honesty =
      agent.message?.trim() ||
      "We couldn't finish this search.";
    if (session.reserved && !session.charged && !input.skipCredit) {
      await releaseSearchCredit(input.kv, input.userId, session.spendKey);
      session.reserved = false;
    }
    session.status = "done";
    session.error = honesty;
    session.checkpoint = null;
    session.messages.push({
      role: "assistant",
      content: honesty,
      at: new Date().toISOString(),
    });
    session.updatedAt = new Date().toISOString();
    const journalMeta = summarizeFindAgentJournal(agent.journal ?? []);
    const searchRows = searchesFromFindJournal(agent.journal ?? []);
    const carsFoundFromJournal =
      searchRows.length > 0 ? Math.max(...searchRows.map((row) => row.resultCount)) : 0;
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
    const result: Record<string, unknown> = {
      ok: false,
      need: needFromChat(transcript, facts),
      bestDeal: null,
      pickAgentVerdict: null,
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
        carsFound: carsFoundFromJournal,
        passReason: null,
        featuresActive: journalMeta.featuresActive,
        featuresActivePerCall: journalMeta.featuresActivePerCall,
        featureRejections: journalMeta.featureRejections,
        servResponseIds: journalMeta.servResponseIds,
      },
      honesty,
      creditNote: "No report credit charged — incomplete search released the reservation.",
      charged: false,
      transcript: session.messages,
      confirmedBrief: session.confirmedBrief,
      error: "error" in agent ? agent.error : "could_not_finish",
      message: honesty,
    };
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

  const mappedLoop = mapFindAgentLoopToDecide({ agent });
  const need = needFromChat(transcript, agent.shopperFacts, session.confirmedBrief);
  // SERV graph is the primary final decider (SERV_GRAPH_FIND_DECIDE_ID). Off or failed → loop pick, with an honest fallback reason.
  // Not charged: the delivered Find result already carries its one credit (see find-graph-decide).
  const graphCheck = await runFindGraphDecide({
    need,
    bestDeal: mappedLoop.bestDeal,
    agentVerdict: mappedLoop.agentVerdict,
    shortlistKeys: mappedLoop.shortlistKeys,
    marketPool: mappedLoop.offerPool,
    brief: session.confirmedBrief,
    eligibility: findEligibilityContextFrom({ need, brief: session.confirmedBrief }),
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl,
    remainingRouteMs: FIND_CHAT_ROUTE_CAP_MS - (Date.now() - turnStartedAtMs),
    graphId: input.graphId,
  });
  // Final chokepoint before publishing: same hard-eligibility rule as before graph input.
  const published = gateFindPublishedResult({
    bestDeal: graphCheck.bestDeal,
    agentVerdict: graphCheck.agentVerdict,
    ctx: findEligibilityContextFrom({ need, brief: session.confirmedBrief }),
    pool: mappedLoop.offerPool,
  });
  // One truth per card: the price comparison and the sources line come from the evidence the graph was given.
  const cardEvidence = findCardEvidence(graphCheck.cardCars, mappedLoop.sourcesCheckedByVin);
  const publishedPickVin = published.bestDeal.pick?.vin?.toUpperCase() ?? null;
  const mapped = {
    ...mappedLoop,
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
  const shouldCharge = findDeliveryChargesCredit({
    ok: true,
    providerQueriesUsed: journalMeta.toolCalls,
    listingCount: mapped.offerPool.length,
    outcome,
    chosenVin,
    nothingFitsDocumented: nothingFits,
    agentSettled: true,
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

  const assistantSummary = clipBuyerText(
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
  const listings = listingsFromBestDeal(
    {
      ...mapped.bestDeal,
      ranked: mapped.bestDeal.ranked.map((car) => ({
        ...car,
        excludedReason: car.vin ? pickWhyByVin.get(car.vin.toUpperCase()) ?? car.excludedReason : car.excludedReason,
      })),
    },
    mapped.agentVerdict.verdict,
    mapped.offerPool,
  ).map((row) => {
    const listing = mapped.offerPool.find((l) => l.vin?.toUpperCase() === row.vin.toUpperCase());
    const evidenceRows = mapped.sourcesCheckedByVin[row.vin.toUpperCase()] ?? [];
    return {
      ...row,
      distanceMiles: listing?.distanceMiles ?? row.distanceMiles ?? null,
      bodyStyle: listing?.bodyStyle ?? row.bodyStyle ?? null,
      drivetrain: listing?.drivetrain ?? row.drivetrain ?? null,
      reason: pickWhyByVin.get(row.vin.toUpperCase()) ?? row.reason ?? null,
      dealerUrl: listing?.dealerUrl ?? null,
      sourcesChecked: sourceAttemptsFromEvidenceRows(evidenceRows),
    };
  });
  const runId = await syncRunSafely(input.kv, {
    ownerId: input.userId,
    kind: "find",
    note: briefCard || transcript,
    limits: session.confirmedBrief?.limits ?? null,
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
          ...(session.confirmedBrief.hardConstraints ?? []).map((c) => `Hard ${c.key}=${c.value}`),
          ...(session.confirmedBrief.softConstraints ?? []).map((c) => `Soft ${c.key}=${c.value}`),
          ...(session.confirmedBrief.agreedRelaxations ?? []).map(
            (c) => `Agreed ${c.key}=${c.value}`,
          ),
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
    proofs: proofsFromServSteps(mapped.agentVerdict.serv_steps),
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
      ? "SERV searched live inventory and explained why nothing fit."
      : "SERV searched live inventory and chose from returned listings.",
    creditNote: charged
      ? "1 report credit used for this delivered Find verdict."
      : nothingFits
        ? "No report credit charged — nothing fit; the reserved credit was released."
        : "No report credit charged — incomplete search released the reservation.",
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
