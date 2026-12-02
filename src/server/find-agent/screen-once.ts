/**
 * One bounded, text-only F_SCREEN run after F_TRIAGE (and after code has run
 * exactly the checks triage named). Replaces the tool-calling F_SHORTLIST path
 * on the live Find chain. The F_SHORTLIST v4 runner stays in the repo so it can
 * be removed later; it is not a fallback when F_SCREEN is unset.
 *
 * Request: brief {facts, limits}, cars, evidence. Reply: shortlist JSON (≤5
 * VINs from the set, each with a reason) or nothing_fits with a reason.
 */
import { type ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { logGraphCallProvenance } from "@/server/serv/graph-call-provenance";
import { postServGraph, type GraphPostDeps } from "@/server/serv/graph-session";
import { FIND_REVIEW_CAPACITY_CARS } from "@/server/serv/graph-loop-evidence";
import { confirmedBriefText, extractFirstJsonValue } from "@/server/serv/search-triage-graph";
import type { CompactCheckEvidence } from "@/server/serv/triage-checks";
import type { FindAgentJournalEntry } from "@/server/find-agent/loop";
import type { FindAgentShopperFacts, FindAgentToolDeps } from "@/server/find-agent/tools";
import {
  SHORTLIST_MAX_PICKS,
  shortlistBriefObject,
  shortlistCarRow,
  shortlistShopperRequirements,
  validateShortlistPicks,
  type FindShortlistOnceResult,
} from "@/server/find-agent/shortlist-once";

export const FIND_SCREEN_TIMEOUT_MS = 90_000;

/** Same cap as F_TRIAGE. F_SCREEN v1 loops a decision+state script per car and exhausts 50 steps around 64 cars. */
export const FIND_SCREEN_MAX_CARS = FIND_REVIEW_CAPACITY_CARS;

export const FIND_SCREEN_REPLY_FORMAT =
  `One JSON object with no text around it: {"shortlist":[{"vin":"<a VIN from request.cars>","reason":"<one line>"}],"others":"<why the rest were left out>"} or {"nothing_fits":true,"reason":"<why none of these cars fit the brief>"}. List at most ${SHORTLIST_MAX_PICKS} cars, all from the cars in the request. Every shortlisted car needs a written reason. Empty evidence for a car is not a reason to reject it by itself. An empty shortlist is not a valid way to say nothing fits; use the nothing_fits object.`;

export const F_SCREEN_UNCONFIGURED_MESSAGE =
  "The screen graph is not configured, so the final review was not run.";

export type FindScreenOnceResult = FindShortlistOnceResult;

export function buildFindScreenRequest(input: {
  brief: ShopperBrief | null;
  shopperFacts?: FindAgentShopperFacts | null;
  transcript?: string | null;
  cars: readonly Listing[];
  evidence: readonly CompactCheckEvidence[];
  evidenceNote: string;
}): { task: string; request: Record<string, unknown>; replyFormat: string } {
  const cap = FIND_SCREEN_MAX_CARS;
  const inThisRun = input.cars.slice(0, cap);
  const rows = inThisRun.map(shortlistCarRow);
  const sent = new Set(inThisRun.map((row) => row.vin.toUpperCase()));
  const evidence = input.evidence.filter((row) => row.vins.some((vin) => sent.has(vin.trim().toUpperCase())));
  const brief = shortlistBriefObject(input.brief, input.shopperFacts);
  const shopperRequirements = shortlistShopperRequirements(input.brief, input.transcript);
  const request: Record<string, unknown> = {
    product: "find",
    brief,
    confirmed_brief: confirmedBriefText(brief),
    shopper_requirements: shopperRequirements,
    cars: rows,
    evidence,
    evidence_note: input.evidenceNote,
  };
  if (input.cars.length > cap) {
    request.screen_batch = {
      cars_total: input.cars.length,
      cars_in_this_run: cap,
      cars_not_in_this_run: input.cars.length - cap,
      order_rule:
        "Cars are sent in the order the triage graph named them. This cap is the screen graph's step budget, not a ranking.",
      reason: `F_SCREEN reviews up to ${cap} cars in one run, so at most ${cap} of the ${input.cars.length} triage picks go into this run. The further ${input.cars.length - cap} cars still exist; they are not hidden.`,
    };
  }
  return {
    task: "find_screen",
    request,
    replyFormat: FIND_SCREEN_REPLY_FORMAT,
  };
}

function parseScreenText(
  text: string,
  allowed: ReadonlySet<string>,
):
  | { ok: true; nothingFits: false; vins: string[]; reasons: Record<string, string>; others: string }
  | { ok: true; nothingFits: true; reason: string }
  | { ok: false; error: string } {
  const extracted = extractFirstJsonValue(text);
  if (!extracted || typeof extracted.value !== "object" || extracted.value == null) {
    return { ok: false, error: "the screen graph did not answer in JSON" };
  }
  const row = extracted.value as Record<string, unknown>;
  if (row.nothing_fits === true) {
    const reason =
      typeof row.reason === "string" && row.reason.trim()
        ? row.reason.trim()
        : "";
    if (!reason) return { ok: false, error: "the screen graph said nothing fits, without a written reason" };
    return { ok: true, nothingFits: true, reason };
  }
  const items = Array.isArray(row.shortlist) ? row.shortlist : Array.isArray(row.picks) ? row.picks : null;
  const parsed = validateShortlistPicks(items, allowed);
  if (!parsed.ok) return { ok: false, error: parsed.error.replace(/^submit_picks/, "the screen graph") };
  return {
    ok: true,
    nothingFits: false,
    vins: parsed.vins,
    reasons: parsed.reasons,
    others: typeof row.others === "string" ? row.others.trim() : "",
  };
}

function journalServ(input: {
  responseId: string | null;
  runId: string | null;
  retried?: boolean;
}): FindAgentJournalEntry {
  return {
    kind: "serv",
    responseId: input.responseId,
    model: configuredGraphId("F_SCREEN") ?? "graph",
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
    step: "select",
    graphName: "F_SCREEN",
    graphId: configuredGraphId("F_SCREEN"),
    runId: input.runId,
    callKind: "new",
    retried: input.retried === true,
  };
}

export async function runFindScreenOnce(input: {
  reviewVins: readonly string[];
  listingsByVin: ReadonlyMap<string, Listing>;
  brief: ShopperBrief | null;
  shopperFacts?: FindAgentShopperFacts | null;
  transcript?: string | null;
  evidence: readonly CompactCheckEvidence[];
  evidenceNote: string;
  toolDeps?: FindAgentToolDeps;
  servKey: string;
  servBaseUrl?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  post?: (input: { graphId: string; instructions: string; deps: GraphPostDeps }) => Promise<import("@/server/serv/graph-session").GraphCallResult>;
}): Promise<FindScreenOnceResult> {
  const journal: FindAgentJournalEntry[] = [];
  const graphId = configuredGraphId("F_SCREEN");
  if (!graphId) {
    return { ok: false, error: "f_screen_unconfigured", message: F_SCREEN_UNCONFIGURED_MESSAGE, journal };
  }
  const cars: Listing[] = [];
  const seen = new Set<string>();
  for (const raw of input.reviewVins) {
    const vin = raw.trim().toUpperCase();
    if (!vin || seen.has(vin)) continue;
    const listing = input.listingsByVin.get(vin);
    if (!listing) continue;
    seen.add(vin);
    cars.push(listing);
  }
  if (cars.length === 0) {
    return {
      ok: false,
      error: "f_screen_unfinished",
      message: "The screen graph was not run because there were no review cars left.",
      journal,
    };
  }
  if (cars.length > FIND_SCREEN_MAX_CARS) {
    console.info(
      `[serv_graph] f_screen_cap kept=${FIND_SCREEN_MAX_CARS} of ${cars.length} omitted=${cars.length - FIND_SCREEN_MAX_CARS} order=triage`,
    );
  }
  const built = buildFindScreenRequest({
    brief: input.brief,
    shopperFacts: input.shopperFacts,
    transcript: input.transcript,
    cars,
    evidence: input.evidence,
    evidenceNote: input.evidenceNote,
  });
  const sentRows = built.request.cars;
  const allowed = new Set(
    Array.isArray(sentRows)
      ? sentRows.map((row) => String((row as { vin?: unknown }).vin ?? "").toUpperCase()).filter(Boolean)
      : [],
  );
  const instructions = JSON.stringify(
    buildTaskGraphInput({
      task: built.task,
      request: JSON.stringify(built.request),
      replyFormat: built.replyFormat,
    }),
  );
  const deps: GraphPostDeps = {
    apiKey: input.servKey,
    baseUrl: input.servBaseUrl,
    fetch: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  };
  const post = input.post ?? ((body) => postServGraph(body));
  const result = await post({ graphId, instructions, deps });
  logGraphCallProvenance({
    graphName: "F_SCREEN",
    graphId,
    runId: result.meta.runId,
    responseId: result.meta.responseId,
    model: graphId,
    callKind: "new",
    retried: result.meta.retriedUnbilled502 === true,
    httpStatus: result.meta.httpStatus,
    durationMs: result.meta.durationMs,
    product: "find",
  });
  journal.push(
    journalServ({
      responseId: result.meta.responseId,
      runId: result.meta.runId,
      retried: result.meta.retriedUnbilled502 === true,
    }),
  );
  if (!result.ok) {
    return {
      ok: false,
      error: "f_screen_unfinished",
      message: "The screen graph did not return a valid shortlist.",
      journal,
    };
  }
  if (result.calls.length) {
    return {
      ok: false,
      error: "f_screen_unfinished",
      message: "The screen graph asked for a tool, but this screen graph offers none.",
      journal,
    };
  }
  const parsed = parseScreenText(result.text, allowed);
  if (!parsed.ok) {
    return {
      ok: false,
      error: "f_screen_unfinished",
      message: "The screen graph did not return a valid shortlist.",
      journal,
    };
  }
  if (parsed.nothingFits) {
    return { ok: true, nothingFits: true, reason: parsed.reason, journal };
  }
  return {
    ok: true,
    nothingFits: false,
    vins: parsed.vins,
    reasons: parsed.reasons,
    others: parsed.others,
    journal,
  };
}
