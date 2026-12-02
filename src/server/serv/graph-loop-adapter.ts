/**
 * The Find and Resale agent loops on SERV graphs (F_INTAKE / F_SEARCH / F_SHORTLIST, R_INTAKE / R_SEARCH).
 *
 * A graph that calls tools answers like a tool-calling model (function_call items), so the loops keep their tool
 * code, journal, validation and checkpoints unchanged; only the transport changes:
 * - A new run gets the task-style input (task, request, reply_format). `request` carries the loop's own
 *   instructions, every user message so far and a compact history of earlier tool calls and results.
 * - A resume sends only the function_call_output items with `previous_response_id` (platform protocol).
 * - Each function_call item the graph returns is stamped with `graph_run` (graph id, response id, pause count,
 *   pause time). The loop keeps those items in its Responses input, which its checkpoint already stores, so a run
 *   paused in one Vercel request resumes in the next one without any new checkpoint field.
 * - When the run cannot be resumed (another graph's step, a user message after the pause, 10 pauses used, the
 *   pause window nearly over, the pause budget is near (8 of 10), a resume returns a server error, or the
 *   platform refuses the resume), a new run starts with the history so far, including attempted_filters and inventory.
 * Code makes no choice here: the graph decides which tool to call and when to stop.
 */
import type { ResponsesInputItem } from "./agent-tool-loop-protocol";
import { buildTaskGraphInput } from "./graph-task-input";
import type { GraphName } from "./graph-registry";
import {
  GRAPH_MAX_TOOL_PAUSES,
  GRAPH_PAUSE_RESUME_MARGIN_MS,
  GRAPH_PAUSE_TTL_MS,
  postServGraph,
  type GraphCallResult,
  type GraphToolDef,
} from "./graph-session";
import { SERV_AGENT_HTTP_DEADLINE_MS } from "./agent-chat-turn";

import { GRAPH_RUN_MARK, GRAPH_TOOL_NAME_MARK } from "./graph-run-mark";
import type { FindEligibilityContext, FindEligibilityListing } from "@/domain/find-hard-eligibility";
import {
  boundGraphHandover,
  capSearchListingsHandover,
  compactFlipPnlToolResult,
  compactSearchInventoryRows,
  compactSearchListingsToolResult,
  summarizeSearchToolHistoryResult,
  declaredToolName,
  FIRST_SHORTLIST_BATCH,
  loopEvidenceFromItems,
  pickedVins,
  FIND_REVIEW_CAPACITY_CARS,
  R_SEARCH_BATCH_COPY,
  RESALE_REVIEW_CAPACITY_CARS,
  SHORTLIST_GRAPH_MAX_CARS,
  reviewCapacityInfo,
  reviewCapacityAttemptedFilter,
  shortlistBatch,
  marketSummaryFromListings,
  type GraphHandover,
  type ReviewCapacityInfo,
  type ShortlistBatchState,
} from "./graph-loop-evidence";
import { F_SEARCH_ITEM_CAP, R_SEARCH_ITEM_CAP } from "./graph-batch-caps";
import { configuredGraphId, loopGraphName, loopGraphStep, type LoopGraphStep } from "./graph-registry";
import { postServResponsesTurn } from "./agent-chat-turn";
import { logGraphCallProvenance } from "./graph-call-provenance";
import {
  GRAPH_SEARCH_MAX_RUNS,
  SEARCH_PHASE_BOUND_ERROR,
  graphSearchMaxResumes,
  searchPhaseRequestField,
  searchPhaseShouldRefuseResume,
} from "./search-phase";

export { GRAPH_RUN_MARK, stripGraphRunMarks } from "./graph-run-mark";

export type GraphRunMark = {
  graph_id: string;
  response_id: string;
  pauses: number;
  paused_at_ms: number;
  /** F_SHORTLIST batch the paused run belongs to (only when the cars were split into batches). */
  shortlist?: ShortlistBatchState;
};

/** Intake is a short ask-or-confirm turn. Waiting the full 210s search deadline left shoppers on a hung first send. */
export const SERV_INTAKE_HTTP_DEADLINE_MS = 45_000;

export function loopGraphHttpDeadlineMs(graph: GraphName): number {
  return graph === "F_INTAKE" || graph === "R_INTAKE" ? SERV_INTAKE_HTTP_DEADLINE_MS : SERV_AGENT_HTTP_DEADLINE_MS;
}

/** Tools each loop graph may call. Anything else the loop offers is not sent to that graph. */
export const LOOP_GRAPH_TOOLS: Readonly<Partial<Record<GraphName, readonly string[]>>> = {
  F_INTAKE: ["ask_shopper", "record_shopper_facts", "submit_brief"],
  F_SEARCH: [
    "search_listings",
    "get_vin_decode",
    "get_recalls_complaints",
    "get_safety_ratings",
    "get_fuel_economy",
    "get_market_comps",
  ],
  // Submit only: evidence tools are run by code on the cars the graph compares (runComparedCarsEvidence).
  // Live Atlanta Find (Dec 2, 2026): F_SHORTLIST used all 10 pauses on evidence tools across two runs
  // and never reached submit_picks, so code filled the comparison. Those tools also blow the 10-pause
  // cap (four calls per car).
  F_SHORTLIST: [
    "submit_picks",
    "submit_nothing_fits",
  ],
  R_INTAKE: ["ask_shopper", "record_shopper_facts", "submit_brief"],
  R_SEARCH: [
    "search_listings",
    "get_flip_pnl",
    "submit_picks",
    "submit_nothing_fits",
  ],
};

/** Task text per loop graph (the `task` field of the run input). */
export const LOOP_GRAPH_TASK: Readonly<Partial<Record<GraphName, string>>> = {
  F_INTAKE: "find_intake",
  F_SEARCH: "find_search",
  F_SHORTLIST: "find_shortlist",
  R_INTAKE: "resale_intake",
  R_SEARCH: "resale_search",
};

/**
 * Format for the graph's final handoff only. Inner agent steps must emit JSON (or a tool call),
 * so this text must not invite a prose answer as an alternative to a required tool.
 */
export const LOOP_GRAPH_REPLY_FORMAT: Readonly<Partial<Record<GraphName, string>>> = {
  F_INTAKE:
    "Finish the run by calling exactly one of ask_shopper or submit_brief, after recording any new facts.",
  R_INTAKE:
    "Finish the run by calling exactly one of ask_shopper or submit_brief, after recording any new facts.",
  F_SEARCH:
    "attempted_filters includes review_capacity and market_summary as information about the latest search (counts by make, model, year, price, miles, and distance). Finish with a short plain-text note of what you searched and what you found, without choosing a car, once the market has been covered. You may search again when a clearly different filter would still uncover cars the brief allows. A later triage desk, not this one, chooses which cars get a deeper review when the field is larger than the review can finish. This format applies only to that final handoff, not to earlier steps.",
  F_SHORTLIST:
    "Finish the run by calling exactly one of submit_picks or submit_nothing_fits.",
  R_SEARCH:
    "attempted_filters includes review_capacity and market_summary as information about the latest search (counts by make, model, year, price, miles, and distance). Finish with a short plain-text note of what you searched and what you found, without choosing a car, once the market has been covered. You may search again when a clearly different filter would still uncover cars the brief allows. A later triage desk, not this one, chooses which cars get a deeper review when the field is larger than the review can finish. This format applies only to that final handoff, not to earlier steps.",
};

/** Most characters of one earlier tool result carried into a new run's history.
 * Compact search_listings results are about 5.5k; this cap must stay above that so a
 * result is never mid-cut. */
export const LOOP_HISTORY_RESULT_MAX_CHARS = 8_000;
/** Most earlier tool calls carried into a new run's history (the latest ones). */
export const LOOP_HISTORY_MAX_CALLS = 40;
/** Hard cap for a new F_SEARCH / R_SEARCH instructions payload (Resale#5 run C was 113,889 and 502'd). */
export const SEARCH_GRAPH_NEW_RUN_REQUEST_MAX_CHARS = 24_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function vinKey(row: Record<string, unknown>): string {
  const vin = typeof row.vin === "string" ? row.vin.trim().toUpperCase() : "";
  const key = typeof row.key === "string" ? row.key.trim().toUpperCase() : "";
  return vin || key;
}

/** Latest-search inventory in first-seen order; ignores earlier broader searches. */
export function inventoryForReviewField(
  inventory: ReadonlyArray<Record<string, unknown>>,
  reviewVins: readonly string[] | null | undefined,
): Record<string, unknown>[] {
  if (reviewVins == null) return [...inventory];
  const allow = new Set(reviewVins.map((vin) => vin.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const row of inventory) {
    const id = vinKey(row);
    if (!id || !allow.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function markOf(item: ResponsesInputItem): GraphRunMark | null {
  const raw = item[GRAPH_RUN_MARK];
  if (!isRecord(raw)) return null;
  if (typeof raw.graph_id !== "string" || typeof raw.response_id !== "string") return null;
  return {
    graph_id: raw.graph_id,
    response_id: raw.response_id,
    pauses: typeof raw.pauses === "number" ? raw.pauses : GRAPH_MAX_TOOL_PAUSES,
    paused_at_ms: typeof raw.paused_at_ms === "number" ? raw.paused_at_ms : 0,
    ...(isRecord(raw.shortlist) ? { shortlist: shortlistStateOf(raw.shortlist) } : {}),
  };
}

function shortlistStateOf(raw: Record<string, unknown>): ShortlistBatchState {
  return {
    index: typeof raw.index === "number" ? raw.index : 0,
    offset: typeof raw.offset === "number" ? raw.offset : 0,
    carried: Array.isArray(raw.carried) ? raw.carried.filter((vin): vin is string => typeof vin === "string") : [],
  };
}

/** Graphs whose first script reads inventory / attempted_filters / check_evidence from the top of `request`. */
const EVIDENCE_GRAPHS: ReadonlySet<GraphName> = new Set(["F_SEARCH", "F_SHORTLIST", "R_SEARCH"]);

function userTexts(items: readonly ResponsesInputItem[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.type !== "message" || item.role !== "user") continue;
    const content = item.content;
    if (typeof content === "string") {
      if (content.trim()) out.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    const text = content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text.trim()) out.push(text);
  }
  return out;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)} [cut at ${max} characters]` : text;
}

/** Earlier tool calls with their results, oldest first (the latest LOOP_HISTORY_MAX_CALLS). */
export function loopToolHistory(items: readonly ResponsesInputItem[]): Array<{ tool: string; arguments: string; result: string }> {
  const outputs = new Map<string, string>();
  for (const item of items) {
    if (item.type === "function_call_output" && typeof item.call_id === "string") {
      outputs.set(item.call_id, typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? null));
    }
  }
  const rows: Array<{ tool: string; arguments: string; result: string }> = [];
  for (const item of items) {
    if (item.type !== "function_call") continue;
    const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "";
    const name = typeof item.name === "string" ? item.name : "";
    if (!name || name.startsWith("serv_")) continue;
    const raw = outputs.get(callId) ?? "(no result yet)";
    const compacted =
      name === "search_listings"
        ? compactSearchListingsToolResult(raw)
        : name === "get_flip_pnl"
          ? compactFlipPnlToolResult(raw)
          : raw;
    rows.push({
      tool: name,
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
      result: cut(compacted, LOOP_HISTORY_RESULT_MAX_CHARS),
    });
  }
  return rows.slice(-LOOP_HISTORY_MAX_CALLS);
}

/**
 * New F_SEARCH / R_SEARCH runs get a compact history: queries already tried and how many
 * rows came back, not the listing tables. Resume payloads stay as tool outputs only.
 */
export function searchLoopToolHistory(
  items: readonly ResponsesInputItem[],
): Array<{ tool: string; arguments: string; result: string }> {
  return loopToolHistory(items).map((row) => ({
    ...row,
    result: summarizeSearchToolHistoryResult(row.tool, row.result),
  }));
}

/** The run input of a new loop-graph run. */
export type LoopGraphHandoverOpts = {
  eligibility?: FindEligibilityContext | null;
  factsByVin?: ReadonlyMap<string, FindEligibilityListing>;
  /**
   * VINs from the latest search_listings call (the review field). When set, inventory
   * is this set in arrival order, not the union of earlier searches.
   */
  reviewVins?: readonly string[] | null;
  /** Unique cars seen across all searches, for the market summary only. */
  carsSeen?: number;
};

export function buildLoopGraphRunInput(input: {
  graph: GraphName;
  product: "find" | "resale";
  instructions: string;
  items: readonly ResponsesInputItem[];
  /** F_SHORTLIST / R_SEARCH batch (default: the first). */
  shortlist?: ShortlistBatchState;
  handover?: LoopGraphHandoverOpts;
}) {
  const searchGraph = input.graph === "F_SEARCH" || input.graph === "R_SEARCH";
  const request: Record<string, unknown> = {
    product: input.product,
    app_instructions: input.instructions,
    conversation: userTexts(input.items),
    tool_history: searchGraph ? searchLoopToolHistory(input.items) : loopToolHistory(input.items),
  };
  let fieldInventory: Record<string, unknown>[] = [];
  let carsSeen = 0;
  if (EVIDENCE_GRAPHS.has(input.graph)) {
    const evidence = loopEvidenceFromItems(input.items);
    fieldInventory = inventoryForReviewField(evidence.inventory, input.handover?.reviewVins);
    request.inventory = fieldInventory;
    request.attempted_filters = evidence.attempted_filters;
    request.check_evidence = evidence.check_evidence;
    carsSeen = input.handover?.carsSeen ?? evidence.inventory.length;
    if (input.graph === "F_SHORTLIST") {
      const handover = boundGraphHandover(fieldInventory, {
        eligibility: input.handover?.eligibility,
        factsByVin: input.handover?.factsByVin,
        perBatch: SHORTLIST_GRAPH_MAX_CARS,
      });
      const batch = shortlistBatch(handover.cars, input.shortlist ?? FIRST_SHORTLIST_BATCH);
      request.inventory = batch.cars;
      if (batch.info) request.shortlist_batch = batch.info;
      if (handover.info) request.shortlist_handover = handover.info;
    } else if (input.graph === "R_SEARCH") {
      const cap = R_SEARCH_ITEM_CAP.cap;
      const handover = boundGraphHandover(fieldInventory, {
        eligibility: input.handover?.eligibility,
        factsByVin: input.handover?.factsByVin,
        perBatch: cap,
      });
      const capacity = reviewCapacityInfo({
        foundCount: handover.foundCount,
        eligibleCount: handover.eligibleCount,
        capacity: RESALE_REVIEW_CAPACITY_CARS,
        perBatch: cap,
      });
      request.review_capacity = capacity;
      request.market_summary = marketSummaryFromListings({
        latestEligible: handover.cars,
        latestSearchCount: handover.foundCount,
        earlierUniqueSeen: Math.max(0, carsSeen - handover.foundCount),
        capacity: RESALE_REVIEW_CAPACITY_CARS,
      });
      if (capacity.fits) {
        const batch = shortlistBatch(handover.cars, input.shortlist ?? FIRST_SHORTLIST_BATCH, cap, R_SEARCH_BATCH_COPY);
        request.inventory = batch.cars;
        if (batch.info) request.inventory_batch = batch.info;
        if (handover.info) request.shortlist_handover = handover.info;
      } else if (fieldInventory.length > cap) {
        request.inventory = fieldInventory.slice(0, cap);
        request.search_inventory_cap = {
          cars_total: fieldInventory.length,
          cars_in_this_run: cap,
          cars_not_in_this_run: fieldInventory.length - cap,
          order_rule: "Cars from the latest search are sent in the order that search first returned them. This cap is the graph's 50-step budget, not a ranking.",
          reason: `${input.graph} spends two steps per candidate fact and a run stops at 50 steps, so at most ${cap} already-found cars from the latest search are sent in one run. The further ${fieldInventory.length - cap} cars from that search still exist; they are not hidden. Refine search filters until the latest eligible set fits review_capacity before reviewing cars.`,
        };
      }
    } else if (input.graph === "F_SEARCH") {
      const cap = F_SEARCH_ITEM_CAP.cap;
      const handover = boundGraphHandover(fieldInventory, {
        eligibility: input.handover?.eligibility,
        factsByVin: input.handover?.factsByVin,
        perBatch: FIND_REVIEW_CAPACITY_CARS,
      });
      const capacity = reviewCapacityInfo({
        foundCount: handover.foundCount,
        eligibleCount: handover.eligibleCount,
        capacity: FIND_REVIEW_CAPACITY_CARS,
        perBatch: FIND_REVIEW_CAPACITY_CARS,
      });
      request.review_capacity = capacity;
      request.market_summary = marketSummaryFromListings({
        latestEligible: handover.cars,
        latestSearchCount: handover.foundCount,
        earlierUniqueSeen: Math.max(0, carsSeen - handover.foundCount),
        capacity: FIND_REVIEW_CAPACITY_CARS,
      });
      if (fieldInventory.length > cap) {
        request.inventory = fieldInventory.slice(0, cap);
        request.search_inventory_cap = {
          cars_total: fieldInventory.length,
          cars_in_this_run: cap,
          cars_not_in_this_run: fieldInventory.length - cap,
          order_rule: "Cars from the latest search are sent in the order that search first returned them. This cap is the graph's 50-step budget, not a ranking.",
          reason: `${input.graph} spends two steps per candidate fact and a run stops at 50 steps, so at most ${cap} already-found cars from the latest search are sent in one run. The further ${fieldInventory.length - cap} cars from that search still exist; they are not hidden.`,
        };
      }
    }
  } else {
    request.check_evidence = [];
  }
  if (request.review_capacity && typeof request.review_capacity === "object") {
    const attempted = Array.isArray(request.attempted_filters)
      ? (request.attempted_filters as Array<Record<string, unknown>>)
      : [];
    const cap = isRecord(request.search_inventory_cap) ? request.search_inventory_cap : null;
    const capacity = request.review_capacity as ReviewCapacityInfo;
    const market = isRecord(request.market_summary) ? request.market_summary : marketSummaryFromListings({
      latestEligible: fieldInventory,
      latestSearchCount: capacity.cars_found,
      earlierUniqueSeen: Math.max(0, carsSeen - capacity.cars_found),
      capacity: capacity.review_capacity_cars,
    });
    request.market_summary = market;
    request.attempted_filters = [
      { ...market, review_capacity: capacity, ...(cap ? { search_inventory_cap: cap } : {}) },
      reviewCapacityAttemptedFilter(capacity, cap),
      ...attempted,
    ];
  }
  // Names the generated scripts actually read (console Notes, Dec 1, 2026): F_SEARCH/R_SEARCH keep
  // confirmed_brief and tool_history; F_SHORTLIST v2 required cars and judgments arrays. Do not also
  // alias the same value as instructions/messages/tool_calls — inner agent steps were confused by the
  // duplicates, and a shared reply_format that invited a "plain-text note" leaked into JSON steps.
  const conversation = Array.isArray(request.conversation) ? (request.conversation as string[]) : [];
  const confirmed = conversation.find((text) => /\bCONFIRMED\b/i.test(text));
  request.confirmed_brief = confirmed ?? conversation.join("\n");
  if ((input.graph === "F_SEARCH" || input.graph === "R_SEARCH") && Array.isArray(request.inventory)) {
    request.inventory = compactSearchInventoryRows(request.inventory);
  }
  if (searchGraph) {
    const history = Array.isArray(request.tool_history)
      ? (request.tool_history as Array<{ tool?: string }>)
      : [];
    request.search_so_far = {
      search_listings_calls: history.filter((row) => row.tool === "search_listings").length,
      unique_cars_gathered: carsSeen,
      note: "Earlier searches are summarized as filters and result counts only; listing tables are not repeated. Inventory holds already-found cars from the latest search, capped for the step budget.",
    };
    request.search_phase = searchPhaseRequestField(graphSearchMaxResumes());
  }
  if (Array.isArray(request.inventory)) {
    request.cars = request.inventory;
    if (request.judgments === undefined) request.judgments = [];
  }
  const replyFormat = LOOP_GRAPH_REPLY_FORMAT[input.graph];
  if (!replyFormat) {
    throw new Error(`No final-handoff reply_format for loop graph ${input.graph}`);
  }
  return buildTaskGraphInput({
    task: LOOP_GRAPH_TASK[input.graph] ?? input.graph.toLowerCase(),
    request: JSON.stringify(request),
    replyFormat,
  });
}

/** Function tools of the loop body that this graph may call (SERV feature tools are never sent to a graph). */
export function loopGraphTools(graph: GraphName, bodyTools: unknown): GraphToolDef[] {
  const allowed = new Set(LOOP_GRAPH_TOOLS[graph] ?? []);
  if (!Array.isArray(bodyTools)) return [];
  const out: GraphToolDef[] = [];
  for (const tool of bodyTools) {
    if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") continue;
    if (tool.name.startsWith("serv_") || !allowed.has(tool.name)) continue;
    out.push({
      type: "function",
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(isRecord(tool.parameters) ? { parameters: tool.parameters } : {}),
      ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
    });
  }
  return out;
}

/**
 * How the next call continues: resume the paused run (with these outputs) or start a new one.
 * Resume only when the newest stamped pause belongs to this graph, every one of its calls has an output, no user
 * message came after it, fewer than GRAPH_ROTATE_AFTER_PAUSES pauses were used, and the pause window is still open.
 * Rotating before the platform's 10-pause / 50-step hard limits lets F_SEARCH and R_SEARCH continue a broad brief
 * as a new run that carries attempted_filters and inventory, instead of dying on a late resume.
 */
const SHORTLIST_TERMINAL_TOOLS = new Set(["submit_picks", "submit_nothing_fits"]);

export function planLoopGraphCall(input: {
  graphId: string;
  items: readonly ResponsesInputItem[];
  nowMs: number;
}): { kind: "resume"; responseId: string; pauses: number; outputs: Array<{ callId: string; output: string }> } | { kind: "new" } {
  let lastIdx = -1;
  let mark: GraphRunMark | null = null;
  for (let i = input.items.length - 1; i >= 0; i -= 1) {
    const found = input.items[i]!.type === "function_call" ? markOf(input.items[i]!) : null;
    if (found) {
      lastIdx = i;
      mark = found;
      break;
    }
  }
  if (!mark || mark.graph_id !== input.graphId) return { kind: "new" };
  if (mark.pauses >= GRAPH_ROTATE_AFTER_PAUSES) return { kind: "new" };
  if (input.nowMs - mark.paused_at_ms >= GRAPH_PAUSE_TTL_MS - GRAPH_PAUSE_RESUME_MARGIN_MS) return { kind: "new" };
  const callIds: string[] = [];
  for (const item of input.items) {
    if (item.type !== "function_call") continue;
    const m = markOf(item);
    if (m && m.response_id === mark.response_id && typeof item.call_id === "string") callIds.push(item.call_id);
  }
  const after = input.items.slice(lastIdx + 1);
  if (after.some((item) => item.type === "message")) return { kind: "new" };
  const outputs: Array<{ callId: string; output: string }> = [];
  for (const callId of callIds) {
    const row = after.find((item) => item.type === "function_call_output" && item.call_id === callId);
    if (!row) return { kind: "new" };
    outputs.push({ callId, output: typeof row.output === "string" ? row.output : JSON.stringify(row.output ?? null) });
  }
  if (!outputs.length) return { kind: "new" };
  // A batch that already finished with submit_picks / submit_nothing_fits has ended
  // that graph run. The next hop must start a new run at the stamped shortlist state
  // rather than resume a completed terminal call.
  const markedCalls = input.items.filter((item) => {
    if (item.type !== "function_call") return false;
    const m = markOf(item);
    return Boolean(m && m.response_id === mark.response_id);
  });
  if (
    markedCalls.length > 0 &&
    markedCalls.every((item) => item.type === "function_call" && SHORTLIST_TERMINAL_TOOLS.has(String(item.name)))
  ) {
    return { kind: "new" };
  }
  return { kind: "resume", responseId: mark.response_id, pauses: mark.pauses, outputs };
}

/** Stamp the graph's function_call items so a later request can resume this run. */
export function stampGraphCalls(payload: unknown, mark: GraphRunMark): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.output)) return payload;
  return {
    ...payload,
    output: payload.output.map((item) =>
      isRecord(item) && item.type === "function_call" ? { ...item, [GRAPH_RUN_MARK]: { ...mark } } : item,
    ),
  };
}

const TEXT_CALL_NAME_KEYS = ["name", "tool", "tool_name", "function"] as const;
const TEXT_CALL_ARGS_KEYS = ["arguments", "args", "input", "parameters"] as const;

function unfence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

function textCallOf(value: unknown, offered: ReadonlySet<string>): { name: string; arguments: string } | null {
  if (!isRecord(value)) return null;
  let name = "";
  for (const key of TEXT_CALL_NAME_KEYS) {
    const raw = value[key];
    if (typeof raw === "string" && offered.has(raw.trim())) {
      name = raw.trim();
      break;
    }
  }
  if (!name) return null;
  for (const key of TEXT_CALL_ARGS_KEYS) {
    const raw = value[key];
    if (isRecord(raw)) return { name, arguments: JSON.stringify(raw) };
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) return { name, arguments: raw };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * A graph whose tool step was generated as a script ends its run with the call written in its final text instead
 * of pausing with a function_call item. When that text is exactly JSON naming an offered tool with an arguments
 * object (one call, or an array / `calls` list of them), it is turned into function_call items so the loop runs
 * the tool as usual; the run has ended, so the next turn starts a new run with the result in its history.
 * Anything else stays text. Code adds nothing the graph did not write.
 */
export function graphTextToolCalls(payload: unknown, offeredTools: readonly string[]): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.output)) return payload;
  if (payload.output.some((item) => isRecord(item) && item.type === "function_call")) return payload;
  const offered = new Set(offeredTools);
  if (!offered.size) return payload;
  const texts: string[] = [];
  for (const item of payload.output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && typeof part.text === "string" && part.text.trim()) texts.push(part.text);
    }
  }
  if (texts.length !== 1) return payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(texts[0]!));
  } catch {
    return payload;
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.calls)
      ? parsed.calls
      : [parsed];
  const calls = rows.map((row) => textCallOf(row, offered));
  if (!calls.length || calls.some((call) => !call)) return payload;
  const base = typeof payload.id === "string" && payload.id ? payload.id : "graph";
  return {
    ...payload,
    output: [
      ...payload.output,
      ...calls.map((call, index) => ({
        type: "function_call",
        call_id: `${base}_text_${index + 1}`,
        name: call!.name,
        arguments: call!.arguments,
      })),
    ],
  };
}

/** function_call names outside the run's declared tools are mapped by declaredToolName (original kept). */
export function mapDeclaredToolNames(payload: unknown, declared: readonly string[]): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.output) || !declared.length) return payload;
  let changed = false;
  const output = payload.output.map((item) => {
    if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string") return item;
    const name = declaredToolName(item.name, declared);
    if (name === item.name) return item;
    changed = true;
    return { ...item, name, [GRAPH_TOOL_NAME_MARK]: item.name };
  });
  return changed ? { ...payload, output } : payload;
}

export type LoopTurnResult = {
  ok: boolean;
  status: number;
  payload: unknown;
  latencyMs: number;
  error?: string;
  timedOut?: boolean;
  /** Graph run details for the journal (never a secret). */
  graph?: {
    name: GraphName;
    graphId: string;
    runId: string | null;
    resumed: boolean;
    pauses: number;
    retried?: boolean;
  };
  /**
   * A shortlist / R_SEARCH batch finished, but more eligible cars remain and this
   * request is out of chain time. The loop should checkpoint and continue; it must
   * not treat the batch's submit_picks as the final shortlist.
   */
  shortlistContinue?: ShortlistBatchState;
  /**
   * The search phase used its planned rounds (or a further search run was refused).
   * The loop should hand the gathered cars to triage; this is not a billing failure.
   */
  searchPhaseEnded?: boolean;
};

function toTurn(
  result: GraphCallResult,
  graph: NonNullable<LoopTurnResult["graph"]>,
  mark: GraphRunMark | null,
  offeredTools: readonly string[],
): LoopTurnResult {
  logGraphCallProvenance({
    product: graph.name.startsWith("R_") ? "resale" : "find",
    graphName: graph.name,
    graphId: graph.graphId,
    runId: graph.runId,
    responseId: result.meta.responseId,
    model: graph.graphId,
    callKind: graph.resumed ? "resume" : "new",
    retried: graph.retried === true,
    httpStatus: result.meta.httpStatus,
    durationMs: result.meta.durationMs,
  });
  if (!result.ok) {
    return {
      ok: false,
      status: result.meta.httpStatus ?? 0,
      payload: result.payload,
      latencyMs: result.meta.durationMs,
      error: `SERV graph ${graph.name}: ${result.error}`,
      ...(result.transportErrorClass === "timeout" ? { timedOut: true } : {}),
      graph,
    };
  }
  const named = mapDeclaredToolNames(result.payload, offeredTools);
  return {
    ok: true,
    status: result.meta.httpStatus ?? 200,
    payload: mark ? stampGraphCalls(named, mark) : graphTextToolCalls(named, offeredTools),
    latencyMs: result.meta.durationMs,
    graph,
  };
}

/** Most time one turn may spend starting further F_SHORTLIST batches (each batch is a whole run). */
export const SHORTLIST_BATCH_CHAIN_BUDGET_MS = 150_000;

/** The batch a new F_SHORTLIST run continues: the newest stamped batch in the items, else the first. */
function shortlistStateFromItems(items: readonly ResponsesInputItem[], graphId: string): ShortlistBatchState {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const mark = items[i]!.type === "function_call" ? markOf(items[i]!) : null;
    if (mark && mark.graph_id === graphId && mark.shortlist) return mark.shortlist;
  }
  return FIRST_SHORTLIST_BATCH;
}

/** The terminal call of a finished batch run, when the run ended with one. */
function batchTerminal(result: GraphCallResult, declared: readonly string[]) {
  if (!result.ok) return null;
  const calls = result.calls.length
    ? result.calls
    : graphFunctionCallsOf(graphTextToolCalls(result.payload, declared));
  const named = calls.map((call) => ({ ...call, name: declaredToolName(call.name, declared) }));
  return named.find((call) => SHORTLIST_TERMINAL_TOOLS.has(call.name)) ?? null;
}

function graphFunctionCallsOf(payload: unknown): Array<{ callId: string; name: string; arguments: string }> {
  if (!isRecord(payload) || !Array.isArray(payload.output)) return [];
  const out: Array<{ callId: string; name: string; arguments: string }> = [];
  for (const item of payload.output) {
    if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string") continue;
    out.push({
      callId: typeof item.call_id === "string" ? item.call_id : "",
      name: item.name,
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
    });
  }
  return out;
}

/**
 * Most runs of one graph in a loop that may use all their tool rounds without finishing. Live F_SHORTLIST (Dec 1,
 * 2026) asked for one tool per pause and used all 10 pauses on three cars; a new run with the same history can do
 * the same again, and every run is billed. Cost safety, not judgment: after this many, the turn fails honestly.
 */
export const GRAPH_MAX_EXHAUSTED_RUNS = 2;

/**
 * Start a new run once this many tool pauses have been used on the current one.
 * The platform allows 10 pauses and 50 script steps; a late resume can fail as server_error
 * (Resale#1, 2026-12-02: new + 7 resumes, then an 8th resume with no response id).
 */
export const GRAPH_ROTATE_AFTER_PAUSES = 8;

/** @deprecated Search no longer rotates; GRAPH_SEARCH_MAX_RUNS (1) is the bound. Kept so older tests can name the previous cap. */
export const GRAPH_MAX_SEARCH_RUNS = 3;

/** Runs of this graph in the items that reached the pause limit. */
export function exhaustedGraphRuns(items: readonly ResponsesInputItem[], graphId: string): number {
  const runs = new Set<string>();
  for (const item of items) {
    const mark = item.type === "function_call" ? markOf(item) : null;
    if (mark && mark.graph_id === graphId && mark.pauses >= GRAPH_MAX_TOOL_PAUSES) runs.add(mark.response_id);
  }
  return runs.size;
}


/** Shrink search_listings results sent on an R_SEARCH resume so the paused run stays under the 50-step budget. The journal keeps the full list. */
function capRSearchResumeOutputs(
  items: readonly ResponsesInputItem[],
  outputs: Array<{ callId: string; output: string }>,
): Array<{ callId: string; output: string }> {
  const names = new Map<string, string>();
  for (const item of items) {
    if (item.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string") {
      names.set(item.call_id, item.name);
    }
  }
  return outputs.map((row) =>
    names.get(row.callId) === "search_listings" ? { ...row, output: capSearchListingsHandover(row.output) } : row,
  );
}

/** Unique graph runs of this id already started in the items (response id, ignoring a _N suffix). */
export function searchGraphRunCount(items: readonly ResponsesInputItem[], graphId: string): number {
  const runs = new Set<string>();
  for (const item of items) {
    const mark = item.type === "function_call" ? markOf(item) : null;
    if (!mark || mark.graph_id !== graphId || !mark.response_id) continue;
    runs.add(mark.response_id.replace(/_\d+$/, "") || mark.response_id);
  }
  return runs.size;
}

function isPaymentHoldResume(result: GraphCallResult): boolean {
  const status = result.meta.httpStatus;
  const error = !result.ok ? result.error : "";
  return status === 402 || /\b402\b|payment required|cost hold|insufficient (?:credit|funds)|out of credit/i.test(error);
}

/**
 * A resume that cannot continue should yield a new run with the history, not fail the shopper.
 * HTTP 400 (late/unknown pause) already did this. A 5xx or "Graph run failed" server_error is the same
 * class of dead run (often the 50-step cap). 402 cost holds are not rotated.
 */
export function shouldAbandonGraphResume(result: GraphCallResult): boolean {
  if (result.ok) return false;
  if (isPaymentHoldResume(result)) return false;
  const status = result.meta.httpStatus;
  if (status === 400 || (status != null && status >= 500) || status == null) return true;
  return /server_error|Graph run failed|not waiting|expired|too many (?:pauses|steps)|step limit|pause limit|run failed/i.test(
    result.error,
  );
}

/** One loop turn on a graph (new run or resume). Same result shape as postServResponsesTurn. */
function loopGraphNewRunInstructions(input: {
  graph: GraphName;
  product: "find" | "resale";
  instructions: string;
  items: readonly ResponsesInputItem[];
  shortlist?: ShortlistBatchState;
  handover?: LoopGraphHandoverOpts;
}): string {
  const instructions = JSON.stringify(buildLoopGraphRunInput(input));
  console.info(`[serv_graph] request_size graph=${input.graph} call=new chars=${instructions.length}`);
  return instructions;
}

export async function postGraphLoopTurn(input: {
  graph: GraphName;
  graphId: string;
  product: "find" | "resale";
  body: Record<string, unknown>;
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  handover?: LoopGraphHandoverOpts;
}): Promise<LoopTurnResult> {
  const now = input.now ?? Date.now;
  const started = now();
  const items = (Array.isArray(input.body.input) ? input.body.input : []) as ResponsesInputItem[];
  const tools = loopGraphTools(input.graph, input.body.tools);
  const declared = tools.map((tool) => tool.name);
  const deps = {
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    fetch: input.fetch,
    timeoutMs: input.timeoutMs ?? loopGraphHttpDeadlineMs(input.graph),
  };
  const mayBatch = input.graph === "F_SHORTLIST" || input.graph === "R_SEARCH";
  const batchCap = input.graph === "R_SEARCH" ? R_SEARCH_ITEM_CAP.cap : undefined;
  const batchCopy = input.graph === "R_SEARCH" ? R_SEARCH_BATCH_COPY : undefined;
  const instructions = typeof input.body.instructions === "string" ? input.body.instructions : "";
  const rawInventory = mayBatch
    ? inventoryForReviewField(loopEvidenceFromItems(items).inventory, input.handover?.reviewVins)
    : [];
  const handover: GraphHandover | null =
    input.graph === "F_SHORTLIST"
      ? boundGraphHandover(rawInventory, {
          eligibility: input.handover?.eligibility,
          factsByVin: input.handover?.factsByVin,
          perBatch: SHORTLIST_GRAPH_MAX_CARS,
        })
      : input.graph === "R_SEARCH"
        ? boundGraphHandover(rawInventory, {
            eligibility: input.handover?.eligibility,
            factsByVin: input.handover?.factsByVin,
            perBatch: R_SEARCH_ITEM_CAP.cap,
          })
        : null;
  // R_SEARCH reviews cars in batches once the review set fits capacity (after triage, or when
  // the eligible field was already small enough). Until then it stays in search mode.
  const batching =
    input.graph === "F_SHORTLIST" ||
    (input.graph === "R_SEARCH" && handover != null && handover.eligibleCount <= RESALE_REVIEW_CAPACITY_CARS);
  const inventory = handover ? handover.cars : rawInventory;
  const handoverOpts = input.handover;

  let state: ShortlistBatchState | undefined;
  let result: GraphCallResult | null = null;
  let graph: NonNullable<LoopTurnResult["graph"]> | null = null;
  let pauses = 0;

  const plan = planLoopGraphCall({ graphId: input.graphId, items, nowMs: now() });
  const isSearchGraph = input.graph === "F_SEARCH" || input.graph === "R_SEARCH";
  const maxSearchResumes = graphSearchMaxResumes();
  if (isSearchGraph && plan.kind === "resume" && searchPhaseShouldRefuseResume(plan.pauses, maxSearchResumes)) {
    console.info(
      `[serv_graph] search_phase_bound graph=${input.graph} pauses=${plan.pauses} max_resumes=${maxSearchResumes} refusing further resume`,
    );
    return {
      ok: false,
      status: 0,
      payload: null,
      latencyMs: 0,
      error: SEARCH_PHASE_BOUND_ERROR,
      searchPhaseEnded: true,
      graph: { name: input.graph, graphId: input.graphId, runId: null, resumed: false, pauses: plan.pauses, retried: false },
    };
  }
  if (plan.kind === "resume") {
    const toolOutputs =
      input.graph === "R_SEARCH" || input.graph === "F_SEARCH"
        ? capRSearchResumeOutputs(items, plan.outputs)
        : plan.outputs;
    const resumeChars = toolOutputs.reduce((n, row) => n + row.output.length, 0);
    console.info(
      `[serv_graph] request_size graph=${input.graph} call=resume chars=${resumeChars} outputs=${toolOutputs.length} pauses=${plan.pauses}`,
    );
    const resumed = await postServGraph({
      graphId: input.graphId,
      previousResponseId: plan.responseId,
      toolOutputs,
      tools,
      deps,
    });
    if (!shouldAbandonGraphResume(resumed)) {
      result = resumed;
      pauses = plan.pauses + 1;
      graph = { name: input.graph, graphId: input.graphId, runId: resumed.meta.runId, resumed: true, pauses, retried: resumed.meta.retriedUnbilled502 === true };
      if (batching) state = shortlistStateFromItems(items, input.graphId);
    } else {
      console.warn(
        `[serv_graph] resume_abandoned graph=${input.graph} runId=${resumed.meta.runId ?? ""} responseId=${resumed.meta.responseId ?? plan.responseId} pauses=${plan.pauses} httpStatus=${resumed.meta.httpStatus ?? ""} durationMs=${resumed.meta.durationMs ?? ""} error=${resumed.ok ? "" : resumed.error}${isSearchGraph ? " not starting a rotated search run" : " starting new run"}`,
      );
      if (isSearchGraph) {
        const failed = {
          name: input.graph,
          graphId: input.graphId,
          runId: resumed.meta.runId,
          resumed: true,
          pauses: plan.pauses,
          retried: resumed.meta.retriedUnbilled502 === true,
        };
        return toTurn(resumed, failed, null, declared);
      }
    }
  }
  if (!result) {
    const exhausted = exhaustedGraphRuns(items, input.graphId);
    if (exhausted >= GRAPH_MAX_EXHAUSTED_RUNS) {
      return {
        ok: false,
        status: 0,
        payload: null,
        latencyMs: 0,
        error: `SERV graph ${input.graph}: ${exhausted} runs used all ${GRAPH_MAX_TOOL_PAUSES} tool rounds without finishing; not starting another.`,
        graph: { name: input.graph, graphId: input.graphId, runId: null, resumed: false, pauses: 0, retried: false },
      };
    }
    if (isSearchGraph && searchGraphRunCount(items, input.graphId) >= GRAPH_SEARCH_MAX_RUNS) {
      console.info(
        `[serv_graph] search_phase_bound graph=${input.graph} runs=${searchGraphRunCount(items, input.graphId)} max_runs=${GRAPH_SEARCH_MAX_RUNS} refusing a rotated search run`,
      );
      return {
        ok: false,
        status: 0,
        payload: null,
        latencyMs: 0,
        error: SEARCH_PHASE_BOUND_ERROR,
        searchPhaseEnded: true,
        graph: { name: input.graph, graphId: input.graphId, runId: null, resumed: false, pauses: 0, retried: false },
      };
    }
    if (batching) state = shortlistStateFromItems(items, input.graphId);
    result = await postServGraph({
      graphId: input.graphId,
      instructions: loopGraphNewRunInstructions({ graph: input.graph, product: input.product, instructions, items, shortlist: state, handover: handoverOpts }),
      tools,
      deps,
    });
    pauses = result.ok && result.calls.length ? 1 : 0;
    graph = { name: input.graph, graphId: input.graphId, runId: result.meta.runId, resumed: false, pauses, retried: result.meta.retriedUnbilled502 === true };
  }

  // F_SHORTLIST / R_SEARCH batches: a batch that ended with its terminal call hands its picks to the next batch (new run).
  while (batching && state && result.ok) {
    const batch = shortlistBatch(inventory, state, batchCap, batchCopy);
    if (batch.final) break;
    const terminal = batchTerminal(result, declared);
    if (!terminal) break; // a tool pause or a plain reply: the loop handles it, the batch stays stamped
    if (now() - started >= SHORTLIST_BATCH_CHAIN_BUDGET_MS) {
      const nextState: ShortlistBatchState = {
        index: state.index + 1,
        offset: batch.nextOffset,
        carried: terminal.name === "submit_picks" ? pickedVins(terminal.arguments) : state.carried,
      };
      const mark: GraphRunMark = {
        graph_id: input.graphId,
        response_id: result.meta.responseId ?? "",
        pauses,
        paused_at_ms: now(),
        shortlist: nextState,
      };
      return {
        ...toTurn(result, graph!, mark, declared),
        shortlistContinue: nextState,
      };
    }
    state = {
      index: state.index + 1,
      offset: batch.nextOffset,
      carried: terminal.name === "submit_picks" ? pickedVins(terminal.arguments) : state.carried,
    };
    result = await postServGraph({
      graphId: input.graphId,
      instructions: loopGraphNewRunInstructions({ graph: input.graph, product: input.product, instructions, items, shortlist: state, handover: handoverOpts }),
      tools,
      deps,
    });
    pauses = result.ok && result.calls.length ? 1 : 0;
    graph = { name: input.graph, graphId: input.graphId, runId: result.meta.runId, resumed: false, pauses, retried: result.meta.retriedUnbilled502 === true };
  }

  const mark: GraphRunMark | null = result.ok && result.calls.length
    ? {
        graph_id: input.graphId,
        response_id: result.meta.responseId ?? "",
        pauses,
        paused_at_ms: now(),
        ...(batching && state && (state.index > 0 || inventory.length > shortlistBatch(inventory, FIRST_SHORTLIST_BATCH, batchCap, batchCopy).cars.length)
          ? { shortlist: state }
          : {}),
      }
    : null;
  return toTurn(result, graph!, mark, declared);
}

/**
 * One Responses turn of an agent loop: on the step's graph when it is configured, else the plain call (which
 * fails closed under SERV_GRAPH_ONLY=1).
 */
export async function routeLoopTurn(input: {
  product: "find" | "resale";
  servStep: "intake" | "search" | "verdict";
  selectionHop: boolean;
  forceTerminalTool: boolean;
  body: Record<string, unknown>;
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  handover?: LoopGraphHandoverOpts;
}): Promise<LoopTurnResult> {
  const step: LoopGraphStep = loopGraphStep(input);
  const graph = loopGraphName(input.product, step);
  const graphId = configuredGraphId(graph, input.env ?? process.env);
  if (graphId) {
    return postGraphLoopTurn({
      graph,
      graphId,
      product: input.product,
      body: input.body,
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      fetch: input.fetch,
      handover: input.handover,
    });
  }
  return postServResponsesTurn({ apiKey: input.apiKey, baseUrl: input.baseUrl, fetch: input.fetch, body: input.body });
}
