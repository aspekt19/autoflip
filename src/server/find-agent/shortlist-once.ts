/**
 * One bounded F_SHORTLIST run after F_TRIAGE, then the caller runs F_DECIDE.
 * This replaces the old Find select loop that started a new F_SHORTLIST run on
 * every missed submit_picks (Find#8: 24 new runs, growing request, no F_DECIDE).
 *
 * Request contract (Find#11): send `brief` as the same {facts, limits} object F_TRIAGE
 * already receives, plus `confirmed_brief` (JSON string of that object) and
 * `shopper_requirements` (the confirmed brief in plain words). Keep `cars`/`judgments`.
 *
 * Evidence contract: the graph chooses which checks to run in one pause; code runs
 * them in parallel and resumes once; then the graph submits. Bound: one evidence
 * round, at most two. Code does not choose checks or invent a shortlist.
 *
 * The live F_SHORTLIST v3 graph (gr_9c24e932adcc4789) was rebuilt submit-only after
 * v2 looped evidence tools and never submitted. A new v4 graph is required for the
 * batched evidence round (see docs/graphs/expansion/f-shortlist-v4.txt).
 */
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { F_SHORTLIST_ITEM_CAP } from "@/server/serv/graph-batch-caps";
import { withListingKey } from "@/server/serv/graph-loop-evidence";
import { GRAPH_SCREEN_MAX_NEW_RUNS } from "@/server/serv/mode-graph-chain";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { logGraphCallProvenance } from "@/server/serv/graph-call-provenance";
import {
  beginEvidenceRoundCounter,
  CHAIN_SHORTLIST_REPLY_FORMAT,
  CHAIN_SHORTLIST_TOOL_NAMES,
  GRAPH_EVIDENCE_THEN_SUBMIT_MAX_PAUSES,
  isEvidenceToolName,
  isSubmitToolName,
} from "@/server/serv/graph-evidence-round";
import { runGraphWithTools, type GraphToolDef } from "@/server/serv/graph-session";
import { confirmedBriefText, extractFirstJsonValue } from "@/server/serv/search-triage-graph";
import {
  createFindAgentToolState,
  executeFindAgentTool,
  findAgentResponsesTools,
  type FindAgentShopperFacts,
  type FindAgentToolDeps,
  type FindAgentToolState,
} from "@/server/find-agent/tools";
import type { FindAgentJournalEntry } from "@/server/find-agent/loop";

const SHORTLIST_TOOLS = new Set<string>(CHAIN_SHORTLIST_TOOL_NAMES);

export type FindShortlistOnceResult =
  | {
      ok: true;
      nothingFits: false;
      vins: string[];
      reasons: Record<string, string>;
      others: string;
      journal: FindAgentJournalEntry[];
    }
  | {
      ok: true;
      nothingFits: true;
      reason: string;
      journal: FindAgentJournalEntry[];
    }
  | { ok: false; error: string; message: string; journal: FindAgentJournalEntry[] };

/** One inventory row in the field names F_SHORTLIST v3 scripts read (`cars`, `key`, `asking_price`). */
export function shortlistCarRow(listing: Listing): Record<string, unknown> {
  const price = listing.priceUsd;
  return withListingKey({
    key: listing.vin.toUpperCase(),
    vin: listing.vin.toUpperCase(),
    year: listing.year,
    make: listing.make,
    model: listing.model,
    trim: listing.trim,
    price,
    price_usd: price,
    asking_price: price,
    miles: listing.miles,
    distance_mi: listing.distanceMiles ?? null,
    distanceMiles: listing.distanceMiles ?? null,
    accidents: listing.accidentCount ?? null,
    body: listing.bodyStyle ?? null,
    bodyStyle: listing.bodyStyle ?? null,
    city: listing.city ?? null,
    state: listing.state ?? null,
    drivetrain: listing.drivetrain ?? null,
  });
}

/**
 * Structured brief in the same shape F_TRIAGE already receives ({facts, limits}).
 * Confirmed brief fields win; recorded shopper facts fill only what the brief omits.
 */
export function shortlistBriefObject(
  brief: ShopperBrief | null,
  shopperFacts?: FindAgentShopperFacts | null,
): { facts: Record<string, unknown>; limits: NonNullable<FindAgentShopperFacts["limits"]> | null } {
  const facts: Record<string, unknown> = { ...(shopperFacts ?? {}) };
  if (brief) {
    facts.budgetUsd = brief.budget.maxUsd ?? shopperFacts?.budgetUsd ?? null;
    facts.zip = brief.zip ?? shopperFacts?.zip ?? null;
    facts.radiusMi = brief.radiusMi ?? shopperFacts?.radiusMi ?? null;
    if (brief.summary) facts.summary = brief.summary;
    if (brief.budget.userQuote) facts.userQuote = brief.budget.userQuote;
    if (brief.notes) facts.notes = brief.notes;
    if (brief.hardConstraints) facts.hardConstraints = brief.hardConstraints;
    if (brief.softConstraints) facts.softConstraints = brief.softConstraints;
  }
  return { facts, limits: brief?.limits ?? shopperFacts?.limits ?? null };
}

export function shortlistShopperRequirements(brief: ShopperBrief | null, transcript?: string | null): string {
  if (brief) {
    return `Shopper CONFIRMED the search brief:\n${formatShopperBriefForPeople(brief, { confirmed: true })}`;
  }
  return (transcript ?? "").trim();
}

/** Request body: `brief` is the field F_SHORTLIST scripts read; confirmed_brief matches F_TRIAGE. */
export function buildFindShortlistRequest(input: {
  brief: ShopperBrief | null;
  shopperFacts?: FindAgentShopperFacts | null;
  transcript?: string | null;
  cars: readonly Listing[];
}): { task: string; request: Record<string, unknown>; replyFormat: string } {
  const rows = input.cars.map(shortlistCarRow);
  const cap = F_SHORTLIST_ITEM_CAP.cap;
  const inThisRun = rows.slice(0, cap);
  const transcript = (input.transcript ?? "").trim();
  const brief = shortlistBriefObject(input.brief, input.shopperFacts);
  const shopperRequirements = shortlistShopperRequirements(input.brief, transcript);
  const request: Record<string, unknown> = {
    product: "find",
    brief,
    confirmed_brief: confirmedBriefText(brief),
    shopper_requirements: shopperRequirements,
    conversation: [shopperRequirements, transcript].filter((row, index, all) => row && all.indexOf(row) === index),
    inventory: inThisRun,
    cars: inThisRun,
    judgments: [],
    check_evidence: [],
    tool_history: [],
  };
  if (rows.length > cap) {
    request.shortlist_batch = {
      cars_total: rows.length,
      cars_in_this_run: cap,
      cars_not_in_this_run: rows.length - cap,
      order_rule:
        "Cars are sent in the order the triage graph named them. This cap is the shortlist graph's 50-step budget, not a ranking.",
      reason: `F_SHORTLIST spends four steps per car and a run stops at 50 steps, so at most ${cap} of the ${rows.length} triage picks go into this run. The further ${rows.length - cap} cars still exist; they are not hidden.`,
    };
  }
  return {
    task: "find_shortlist",
    request,
    replyFormat: CHAIN_SHORTLIST_REPLY_FORMAT,
  };
}

function parseVin(raw: unknown): string | null {
  const text = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^VIN:/, "");
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(text) ? text : null;
}

function parseShortlistText(
  text: string,
  allowed: Set<string>,
): { vins: string[]; reasons: Record<string, string>; others: string; nothingFits: boolean; reason?: string } | null {
  const extracted = extractFirstJsonValue(text);
  if (!extracted || typeof extracted.value !== "object" || extracted.value == null) return null;
  const row = extracted.value as Record<string, unknown>;
  if (row.nothing_fits === true) {
    const reason = typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : "The shortlist graph said nothing fits.";
    return { vins: [], reasons: {}, others: "", nothingFits: true, reason };
  }
  const items = Array.isArray(row.shortlist) ? row.shortlist : Array.isArray(row.picks) ? row.picks : null;
  // A reason-only object, an empty list, or names that are not in the review set
  // are an invalid reply — not "nothing fits". The caller may retry once.
  if (!items || items.length === 0) return null;
  const vins: string[] = [];
  const reasons: Record<string, string> = {};
  for (const item of items) {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const vin = parseVin(rec.key ?? rec.vin);
    if (!vin || !allowed.has(vin) || vins.includes(vin)) continue;
    vins.push(vin);
    reasons[vin] = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : typeof rec.why === "string" && rec.why.trim() ? rec.why.trim() : "Listed for careful comparison.";
  }
  if (vins.length === 0) return null;
  return {
    vins,
    reasons,
    others: typeof row.others === "string" ? row.others.trim() : "",
    nothingFits: false,
  };
}

function parseSubmitArgs(name: string, raw: unknown, allowed: Set<string>) {
  const row = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (name === "submit_nothing_fits") {
    const reason = typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : "The shortlist graph said nothing fits.";
    return { nothingFits: true as const, reason };
  }
  const items = Array.isArray(row.picks) ? row.picks : [];
  const vins: string[] = [];
  const reasons: Record<string, string> = {};
  for (const item of items) {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const vin = parseVin(rec.vin ?? rec.key);
    if (!vin || !allowed.has(vin) || vins.includes(vin)) continue;
    vins.push(vin);
    reasons[vin] = typeof rec.why === "string" && rec.why.trim() ? rec.why.trim() : typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : "Listed for careful comparison.";
  }
  if (!vins.length) return null;
  return { nothingFits: false as const, vins, reasons, others: "" };
}

export async function runFindShortlistOnce(input: {
  reviewVins: readonly string[];
  listingsByVin: ReadonlyMap<string, Listing>;
  brief: ShopperBrief | null;
  shopperFacts: FindAgentToolState["shopperFacts"];
  toolDeps: FindAgentToolDeps;
  servKey: string;
  servBaseUrl?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<FindShortlistOnceResult> {
  const journal: FindAgentJournalEntry[] = [];
  const graphId = configuredGraphId("F_SHORTLIST");
  if (!graphId) {
    return {
      ok: false,
      error: "f_shortlist_unconfigured",
      message: "The shortlist graph is not configured, so the review could not start.",
      journal,
    };
  }
  const allowed = new Set(input.reviewVins.map((vin) => vin.trim().toUpperCase()).filter(Boolean));
  const cars = input.reviewVins
    .map((vin) => input.listingsByVin.get(vin.trim().toUpperCase()))
    .filter((row): row is Listing => Boolean(row));
  if (cars.length === 0) {
    return {
      ok: true,
      nothingFits: true,
      reason: "No eligible car was left for the shortlist graph to review.",
      journal,
    };
  }

  const shortlistRequest = buildFindShortlistRequest({
    brief: input.brief,
    shopperFacts: input.shopperFacts,
    transcript: input.toolDeps.chatTranscript ?? "",
    cars,
  });
  const runInput = buildTaskGraphInput({
    task: shortlistRequest.task,
    request: JSON.stringify(shortlistRequest.request),
    replyFormat: shortlistRequest.replyFormat,
  });

  const state = createFindAgentToolState(cars);
  state.briefConfirmed = true;
  state.requireBriefConfirm = false;
  state.shopperFacts = { ...input.shopperFacts };
  state.triageVins = [...allowed];

  const tools = findAgentResponsesTools().filter((tool) => SHORTLIST_TOOLS.has(tool.name)) as GraphToolDef[];

  let lastMessage =
    "The shortlist graph did not name a shortlist or say that nothing fits, so no car was sent to the final review.";
  for (let attempt = 1; attempt <= GRAPH_SCREEN_MAX_NEW_RUNS; attempt += 1) {
    const submitted: Array<NonNullable<ReturnType<typeof parseSubmitArgs>>> = [];
    const evidence = beginEvidenceRoundCounter();
    const ran = await runGraphWithTools({
      graphId,
      runInput,
      tools,
      maxPauses: GRAPH_EVIDENCE_THEN_SUBMIT_MAX_PAUSES,
      parallelTools: true,
      mayContinue: () => submitted.length === 0,
      runTool: async (call) => {
        let args: unknown = call.arguments;
        if (typeof call.arguments === "string") {
          try { args = JSON.parse(call.arguments); } catch { args = call.arguments; }
        }
        if (isSubmitToolName(call.name)) {
          const parsed = parseSubmitArgs(call.name, args, allowed);
          if (!parsed) {
            return {
              ok: false,
              error: "invalid_shortlist",
              message: "submit_picks must name cars from the review set, or call submit_nothing_fits.",
            };
          }
          submitted.push(parsed);
          return { ok: true, status: "accepted", message: "Recorded as the shortlist, not the final pick." };
        }
        if (isEvidenceToolName(call.name)) {
          const { round, started } = evidence.noteEvidenceToolStart();
          try {
            if (evidence.overBudget()) {
              return {
                ok: false,
                error: "evidence_budget",
                message: "The evidence-round limit is already used. Submit submit_picks or submit_nothing_fits from the results you have.",
              };
            }
            if (started) {
              console.info(`[serv_graph] shortlist_evidence_round graph=F_SHORTLIST round=${round}`);
            }
            const executed = await executeFindAgentTool(call.name, args, input.toolDeps, state);
            return executed.result ?? { ok: executed.ok, summary: executed.summary };
          } finally {
            evidence.noteEvidenceToolEnd();
          }
        }
        return { ok: false, error: "unknown_tool", message: `The shortlist graph called ${call.name}, which is not an evidence or submit tool.` };
      },
      deps: {
        apiKey: input.servKey,
        baseUrl: input.servBaseUrl,
        fetch: input.fetchImpl,
        timeoutMs: input.timeoutMs,
      },
    });

    ran.calls.forEach((meta, index) => {
      const callKind = index === 0 ? "new" : "resume";
      logGraphCallProvenance({
        product: "find",
        graphName: "F_SHORTLIST",
        graphId,
        model: graphId,
        runId: meta.runId,
        responseId: meta.responseId,
        callKind,
        retried: meta.retriedUnbilled502 === true,
        httpStatus: meta.httpStatus,
        durationMs: meta.durationMs,
      });
      journal.push({
        kind: "serv",
        responseId: meta.responseId ?? null,
        model: graphId,
        latencyMs: meta.durationMs ?? 0,
        mode: "tools",
        finishReason: null,
        hadToolCalls: true,
        endpoint: "responses",
        features: [],
        promptGuard: "not_used",
        shadowRequested: false,
        shadowMaxIterations: null,
        shadowOutcome: null,
        featureRejections: [],
        featureFlags: [],
        step: "select",
        graphName: "F_SHORTLIST",
        graphId,
        runId: meta.runId ?? null,
        callKind,
        retried: meta.retriedUnbilled502 === true,
      });
    });

    const terminal = submitted.at(-1) ?? null;
    if (terminal) {
      if (terminal.nothingFits) {
        return { ok: true, nothingFits: true, reason: terminal.reason, journal };
      }
      return { ok: true, nothingFits: false, vins: terminal.vins, reasons: terminal.reasons, others: terminal.others, journal };
    }

    if (ran.ok && ran.text) {
      const parsed = parseShortlistText(ran.text, allowed);
      if (parsed?.nothingFits) {
        return { ok: true, nothingFits: true, reason: parsed.reason ?? "The shortlist graph said nothing fits.", journal };
      }
      if (parsed && parsed.vins.length) {
        return { ok: true, nothingFits: false, vins: parsed.vins, reasons: parsed.reasons, others: parsed.others, journal };
      }
    }

    lastMessage = !ran.ok
      ? "The shortlist graph did not finish in its bounded run, so no car was sent to the final review."
      : "The shortlist graph did not name a shortlist or say that nothing fits, so no car was sent to the final review.";
    if (attempt < GRAPH_SCREEN_MAX_NEW_RUNS) {
      console.info(`[serv_graph] shortlist_retry graph=F_SHORTLIST attempt=${attempt} of ${GRAPH_SCREEN_MAX_NEW_RUNS}`);
    }
  }

  return { ok: false, error: "f_shortlist_unfinished", message: lastMessage, journal };
}
