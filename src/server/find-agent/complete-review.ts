/**
 * The step after F_TRIAGE on every Find path (chat and /api/find/decide): code runs exactly the checks triage named,
 * then one text-only F_SCREEN names the cars kept for F_DECIDE. If F_SCREEN is unset, Find stops honestly.
 */
import { makeAgentLoopDeadline } from "@/domain/agent-loop-deadline";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { FindAgentPick, FindAgentVerdict } from "@/domain/find-agent";
import type { FindAgentLoopResult, FindAgentLoopReviewReady } from "@/server/find-agent/loop";
import { F_SCREEN_UNCONFIGURED_MESSAGE, runFindScreenOnce } from "@/server/find-agent/screen-once";
import type { FindShortlistOnceResult } from "@/server/find-agent/shortlist-once";
import type { FindAgentToolDeps } from "@/server/find-agent/tools";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { runRequestedChecks } from "@/server/serv/triage-checks";
import { searchCountsFrom, searchCountsLine } from "@/domain/search-outcome";

export async function completeFindReview(
  agent: FindAgentLoopReviewReady,
  input: {
    brief: ShopperBrief | null;
    transcript: string | null;
    toolDeps: Omit<FindAgentToolDeps, "deadline">;
    remainingMs: number;
    servKey: string;
    servBaseUrl?: string;
    fetchImpl: typeof fetch;
  },
): Promise<Exclude<FindAgentLoopResult, FindAgentLoopReviewReady>> {
  // No car came back because the listing provider refused every search: that is a failed search, not a triage or
  // shortlist judgment (live Find run_d223b78903b94302bde9 said "the triage graph kept no cars").
  const counts = searchCountsFrom({ journal: agent.journal, passedLimits: 0, dropped: [] });
  if (agent.listingsByVin.size === 0 && counts.providerFailure) {
    return finishFindReviewFromShortlist(agent, {
      ok: false,
      error: "search_provider_failed",
      message: searchCountsLine(counts),
      journal: [],
    });
  }
  if (agent.reviewVins.length === 0) {
    // Empty triage is the graph's judgment (R_TRIAGE v2 can wipe picks). Do not call F_SCREEN.
    return finishFindReviewFromShortlist(agent, {
      ok: true,
      nothingFits: true,
      reason: "The triage graph kept no cars for a closer look.",
      journal: [],
    });
  }
  if (!configuredGraphId("F_SCREEN")) {
    return finishFindReviewFromShortlist(agent, {
      ok: false,
      error: "f_screen_unconfigured",
      message: F_SCREEN_UNCONFIGURED_MESSAGE,
      journal: [],
    });
  }
  const toolDeps: FindAgentToolDeps = { ...input.toolDeps, deadline: makeAgentLoopDeadline(input.remainingMs) };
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
  console.info(`[serv_graph] triage_checks named=${ran.named} evidence=${ran.evidence.length} cars=${agent.reviewVins.length}`);
  const screen = await runFindScreenOnce({
    reviewVins: agent.reviewVins,
    listingsByVin: agent.listingsByVin,
    brief: input.brief,
    shopperFacts: agent.shopperFacts,
    transcript: input.transcript,
    evidence: ran.evidence,
    evidenceNote: ran.note,
    toolDeps,
    servKey: input.servKey,
    servBaseUrl: input.servBaseUrl,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.remainingMs,
  });
  return finishFindReviewFromShortlist(agent, screen);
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

