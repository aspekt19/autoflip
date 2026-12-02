/**
 * One bounded F_SHORTLIST run after F_TRIAGE, then the caller runs F_DECIDE.
 * This replaces the old Find select loop that started a new F_SHORTLIST run on
 * every missed submit_picks (Find#8: 24 new runs, growing request, no F_DECIDE).
 *
 * Under SERV_GRAPH_ONLY the shortlist desk may call evidence tools in at most two
 * pauses, then must finish. Code does not rank or invent a shortlist.
 */
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { GRAPH_SCREEN_MAX_NEW_RUNS, GRAPH_SCREEN_MAX_RESUMES } from "@/server/serv/mode-graph-chain";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { logGraphCallProvenance } from "@/server/serv/graph-call-provenance";
import { runGraphWithTools, type GraphToolDef } from "@/server/serv/graph-session";
import { extractFirstJsonValue } from "@/server/serv/search-triage-graph";
import {
  createFindAgentToolState,
  executeFindAgentTool,
  findAgentResponsesTools,
  type FindAgentToolDeps,
  type FindAgentToolState,
} from "@/server/find-agent/tools";
import type { FindAgentJournalEntry } from "@/server/find-agent/loop";

const SHORTLIST_TOOLS = new Set([
  "get_vin_decode",
  "get_recalls_complaints",
  "get_safety_ratings",
  "get_fuel_economy",
  "get_market_comps",
  "submit_picks",
  "submit_nothing_fits",
]);

const REPLY_FORMAT = JSON.stringify({
  shortlist: [{ key: "<VIN from the cars table>", reason: "<why this car is worth a careful comparison>" }],
  others: "<why the rest were left out, or empty if every car is on the shortlist>",
});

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

function compactCar(listing: Listing) {
  return {
    key: listing.vin.toUpperCase(),
    vin: listing.vin.toUpperCase(),
    year: listing.year,
    make: listing.make,
    model: listing.model,
    trim: listing.trim,
    price_usd: listing.priceUsd,
    miles: listing.miles,
    distance_mi: listing.distanceMiles ?? null,
    accidents: listing.accidentCount ?? null,
    body: listing.bodyStyle ?? null,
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

  const runInput = buildTaskGraphInput({
    task: "find_shortlist",
    request: JSON.stringify({
      brief: input.brief,
      confirmed_brief: input.brief,
      cars: cars.map(compactCar),
      capacity: 5,
      cars_total: cars.length,
    }),
    replyFormat: REPLY_FORMAT,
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
    const ran = await runGraphWithTools({
      graphId,
      runInput,
      tools,
      maxPauses: GRAPH_SCREEN_MAX_RESUMES,
      mayContinue: () => submitted.length === 0,
      runTool: async (call) => {
        let args: unknown = call.arguments;
        if (typeof call.arguments === "string") {
          try { args = JSON.parse(call.arguments); } catch { args = call.arguments; }
        }
        if (call.name === "submit_picks" || call.name === "submit_nothing_fits") {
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
        const executed = await executeFindAgentTool(call.name, args, input.toolDeps, state);
        return executed.result ?? { ok: executed.ok, summary: executed.summary };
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
