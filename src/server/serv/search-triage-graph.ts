/**
 * Find / Resale search triage (F_TRIAGE / R_TRIAGE): after search, which eligible cars deserve a deeper review.
 *
 * Code gathers a compact table of every listing that already passed the brief's hard limits (arrival / first-seen
 * order, never ranked) and validates the graph's ids. It never ranks the table. When the set already fits the
 * review capacity, triage is skipped and every eligible car goes to the review desk.
 *
 * These graphs are one-pass, no tools, no pauses. The compact table is sent once as `cars`. Code splits the table
 * only when it exceeds SEARCH_TRIAGE_CHUNK_ROWS (a request-size budget, not the 50-step visit budget). Live Find
 * F_TRIAGE v1 already handled 120 cars in one call; 212 typical Resale rows fit one 220-row budget (~45k request
 * characters). When a split is required, a triage_batch object states it and a final pass runs over chunk winners.
 */
import type { Listing } from "@/domain/types";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { defaultGraphSleep, postServGraph, type GraphCallResult, type GraphPostDeps } from "@/server/serv/graph-session";
import { unfenceGraphText } from "@/server/serv/graph-profile-route";
import { logGraphCallProvenance, type GraphCallProvenance } from "@/server/serv/graph-call-provenance";
import { configuredGraphId, type GraphName } from "@/server/serv/graph-registry";
import { FIND_REVIEW_CAPACITY_CARS, RESALE_REVIEW_CAPACITY_CARS } from "@/server/serv/graph-loop-evidence";
import { hardLimitScreenLogLine, listingMeetsFindHardConstraints, screenHardLimits, type FindEligibilityContext } from "@/domain/find-hard-eligibility";
import type { SearchStoppedEarly } from "./search-graph-recovery";
import { parseNamedChecks, TRIAGE_CHECK_TOOLS, type TriageCheckToolName } from "@/server/serv/triage-checks";

export const FIND_TRIAGE_TASK = "find_triage";
export const RESALE_TRIAGE_TASK = "resale_triage";
export const SEARCH_TRIAGE_TIMEOUT_MS = 90_000;
/** Wait this long before the extra triage retry when SERV returned a server_error / unbilled 502. */
export const SEARCH_TRIAGE_SERVER_ERROR_RETRY_DELAY_MS = 2_000;

/**
 * Most compact rows in one triage call. Measured with a single `cars` table: 150 typical rows are
 * ~31k characters of request JSON (~8k tokens); 220 typical rows are ~45k characters (~12k tokens),
 * plus the brief already in that request. One-pass Luna graphs have no per-car script steps, so this
 * cap is a token budget, not the 50-step visit budget. 220 fits the live 212-car Resale table in one call.
 */
export const SEARCH_TRIAGE_CHUNK_ROWS = 220;

export type SearchTriageProduct = "find" | "resale";

export type SearchTriageExtras = {
  fairValueUsd?: number | null;
  profitMidUsd?: number | null;
};

export type SearchTriageRow = {
  id: string;
  vin: string;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  price_usd: number | null;
  miles: number | null;
  distance?: number | null;
  distance_mi: number | null;
  accidents?: number | null;
  owners?: number | null;
  title?: string | null;
  days_listed?: number | null;
  fair_value_delta_usd?: number | null;
  profit_mid_usd?: number | null;
};

export type SearchTriagePick = { id: string; reason: string; checks: TriageCheckToolName[] };

export type SearchTriageRead =
  | {
      ok: true;
      picks: SearchTriagePick[];
      note: string | null;
      dropped: string[];
      /** True when SERV's JSON was incomplete and we kept only already-complete pick objects. */
      recoveredFromTruncated?: boolean;
    }
  | { ok: false; error: string };

export type SearchTriageOutcome =
  | {
      ok: true;
      skipped: boolean;
      reviewVins: string[];
      picks: SearchTriagePick[];
      note: string | null;
      dropped: string[];
      provenance: GraphCallProvenance[];
    }
  | { ok: false; error: string; unconfigured?: boolean; provenance: GraphCallProvenance[] };

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Whole days since the listing's createdAt, when that timestamp is already known. Arithmetic only. */
export function daysListedFromCreatedAt(createdAt: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!createdAt) return null;
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return null;
  const days = Math.floor((nowMs - t) / 86_400_000);
  return days >= 0 ? days : null;
}


/** Apply hard limits, log per-rule rejection counts, and return the cars that passed. */
export function listingsPassingHardLimitsLogged(
  product: "find" | "resale",
  listings: Iterable<Listing>,
  eligibility?: FindEligibilityContext | null,
): Listing[] {
  const all = [...listings];
  const screen = screenHardLimits(all, eligibility ?? null);
  console.info(hardLimitScreenLogLine(product, screen));
  return listingsPassingHardLimits(all, eligibility);
}

/** Listings that pass hard limits, in first-seen / Map insertion order. Code does not rank. */
export function listingsPassingHardLimits(
  listings: Iterable<Listing>,
  eligibility?: FindEligibilityContext | null,
): Listing[] {
  const out: Listing[] = [];
  const seen = new Set<string>();
  for (const listing of listings) {
    const vin = typeof listing.vin === "string" ? listing.vin.trim().toUpperCase() : "";
    if (!vin || seen.has(vin)) continue;
    if (eligibility && !listingMeetsFindHardConstraints(listing, eligibility)) continue;
    seen.add(vin);
    out.push(listing);
  }
  return out;
}

function omitNullish<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    out[key] = value;
  }
  return out as T;
}

export function compactSearchTriageRow(
  listing: Listing,
  extras?: SearchTriageExtras | null,
  nowMs: number = Date.now(),
): SearchTriageRow {
  const vin = listing.vin.trim().toUpperCase();
  const price = finiteNumber(listing.priceUsd);
  const fair = finiteNumber(extras?.fairValueUsd);
  const profit = finiteNumber(extras?.profitMidUsd);
  const accidents = finiteNumber(listing.accidentCount);
  const owners = finiteNumber(listing.ownerCount);
  const title = nonEmpty(listing.titleBrand);
  const days = daysListedFromCreatedAt(listing.createdAt, nowMs);
  const delta = price != null && fair != null ? price - fair : null;
  return omitNullish({
    id: vin,
    vin,
    year: finiteNumber(listing.year),
    make: nonEmpty(listing.make),
    model: nonEmpty(listing.model),
    trim: nonEmpty(listing.trim),
    price_usd: price,
    miles: finiteNumber(listing.miles),
    distance: finiteNumber(listing.distanceMiles),
    distance_mi: finiteNumber(listing.distanceMiles),
    accidents,
    owners,
    title,
    days_listed: days,
    fair_value_delta_usd: delta,
    profit_mid_usd: profit,
  });
}

export function compactSearchTriageRows(
  listings: readonly Listing[],
  extrasByVin?: ReadonlyMap<string, SearchTriageExtras>,
  nowMs: number = Date.now(),
): SearchTriageRow[] {
  return listings.map((listing) => {
    const key = listing.vin.trim().toUpperCase();
    return compactSearchTriageRow(listing, extrasByVin?.get(key) ?? null, nowMs);
  });
}

export function chunkRowsForTriage<T>(rows: readonly T[], chunkSize: number = SEARCH_TRIAGE_CHUNK_ROWS): T[][] {
  if (chunkSize < 1) throw new Error("chunkSize must be at least 1");
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += chunkSize) chunks.push([...rows.slice(i, i + chunkSize)]);
  return chunks;
}

export function searchTriageReplyFormat(maxPicks: number): string {
  return `One JSON object with no text around it: {"picks":[{"id":"<an id from the request>","reason":"<one line>","checks":[]}],"note":"<what you prioritised>"}. List at most ${maxPicks} cars; an empty list means none deserves a review now. A pick may also include checks, an array of names from request.available_checks; use [] or omit it when no check is needed for that car. If checks are omitted, no checks are run for that car.`;
}

export function searchTriageTask(product: SearchTriageProduct): string {
  return product === "resale" ? RESALE_TRIAGE_TASK : FIND_TRIAGE_TASK;
}

export function searchTriageGraphName(product: SearchTriageProduct): GraphName {
  return product === "resale" ? "R_TRIAGE" : "F_TRIAGE";
}

export function reviewCapacityForProduct(product: SearchTriageProduct): number {
  return product === "resale" ? RESALE_REVIEW_CAPACITY_CARS : FIND_REVIEW_CAPACITY_CARS;
}

/**
 * R_TRIAGE's first script (count_table_rows) requires `typeof confirmed_brief === "string"`
 * and `Array.isArray(cars)`. A brief object must be sent as JSON text, not nested as an object.
 * F_TRIAGE still receives the structured brief under `brief`.
 *
 * Live Resale B (run_9543f12b10c742fd9319, Preview f1c7145): the shared builder already sent
 * the same candidate shape as the working F_TRIAGE call (Find#17). R_TRIAGE io log:
 * `cars:array:37[object]`, `confirmed_brief:string:423`, each row a string `id` (the VIN).
 * count_table_rows accepted that table (the run completed 8 steps; a missing table fails
 * that first script in ~6 ms). The reply `picks:[]` with note "No verified shortlist IDs
 * were provided, so no cars are named." comes from later R_TRIAGE nodes
 * (`verify_shortlist_identifiers` then `write_triage_reply`): 8 completed steps is the
 * nonempty path (empty path is 7). That note is the graph's own wording for an empty
 * `verified_shortlist_ids` list, not a missing `cars` field in our request. F_TRIAGE v1
 * has no verify_shortlist_identifiers node and named cars from the same shape. Do not
 * edit the console graph; a payload rename will not reach that later script.
 */
export function confirmedBriefText(brief: unknown): string {
  if (typeof brief === "string") return brief;
  if (brief == null) return "";
  try {
    return JSON.stringify(brief);
  } catch {
    return String(brief);
  }
}

export function buildSearchTriageInput(input: {
  product: SearchTriageProduct;
  brief: unknown;
  rows: readonly SearchTriageRow[];
  maxPicks: number;
  carsTotal?: number;
  batch?: {
    cars_in_batch: number;
    cars_total: number;
    chunk_index: number;
    chunk_count: number;
    final_pass: boolean;
    order_rule: string;
  };
  searchStoppedEarly?: SearchStoppedEarly;
}) {
  const cars = input.rows;
  const request: Record<string, unknown> = {
    brief: input.brief,
    confirmed_brief: confirmedBriefText(input.brief),
    // F_TRIAGE / R_TRIAGE prompts read this table as `cars`. Do not also send listings/inventory copies.
    cars,
    capacity: input.maxPicks,
    cars_total: input.carsTotal ?? cars.length,
    available_checks: TRIAGE_CHECK_TOOLS,
  };
  if (input.batch) request.triage_batch = input.batch;
  // A plain fact about this table: a missing figure means "not computed yet", so it is not read as "no evidence"
  // (live Resale a7e1653f: 76 cars, none priced yet, the graph answered "no adequate supporting evidence" and the
  // search stopped with no car looked at). Counts only; the graph still decides which cars deserve a review.
  const unpriced = cars.filter((row) => row.profit_mid_usd == null && row.fair_value_delta_usd == null).length;
  if (input.product === "resale" && unpriced > 0) {
    request.evidence_status = {
      cars_with_price_comparison: cars.length - unpriced,
      cars_without_price_comparison: unpriced,
      meaning:
        "profit_mid_usd and fair_value_delta_usd appear only where the scan already holds enough same-model listings to price the car. An absent value means not computed yet, not zero profit. The cars you pick get extra same-model listings and the full profit math next.",
    };
  }
  if (input.searchStoppedEarly) request.search_stopped_early = input.searchStoppedEarly;
  return buildTaskGraphInput({
    task: searchTriageTask(input.product),
    request: JSON.stringify(request),
    replyFormat: searchTriageReplyFormat(input.maxPicks),
  });
}

/** Character length of the request JSON for a given table (used to keep the chunk under a token budget). */
export function measureSearchTriageRequestChars(input: {
  product: SearchTriageProduct;
  brief: unknown;
  rows: readonly SearchTriageRow[];
  maxPicks: number;
}): number {
  const built = buildSearchTriageInput(input);
  return built.request.length;
}

/**
 * Slice a complete JSON object or array starting at `start`, or null when the value never closes
 * (truncated output). Strings and escapes are respected; this does not invent missing closers.
 */
export function sliceBalancedJson(src: string, start: number): string | null {
  const open = src[start];
  if (open !== "{" && open !== "[") return null;
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch !== "}" && ch !== "]") continue;
    const last = stack[stack.length - 1];
    if ((ch === "}" && last !== "{") || (ch === "]" && last !== "[")) return null;
    stack.pop();
    if (stack.length === 0) return src.slice(start, i + 1);
  }
  return null;
}

/** First complete JSON value in `text` (after unfencing), or null when none closes. */
export function extractFirstJsonValue(text: string): { raw: string; value: unknown } | null {
  const src = unfenceGraphText(text);
  try {
    return { raw: src, value: JSON.parse(src) as unknown };
  } catch {
    /* leading or trailing prose, or a truncated value */
  }
  const start = src.search(/[{\[]/);
  if (start < 0) return null;
  const sliced = sliceBalancedJson(src, start);
  if (!sliced) return null;
  try {
    return { raw: sliced, value: JSON.parse(sliced) as unknown };
  } catch {
    return null;
  }
}

/**
 * When SERV cuts a picks/review array mid-object, keep only complete objects that already parsed.
 * Never invent a pick or close a truncated object ourselves.
 */
export function recoverCompleteTriagePicks(text: string): unknown[] | null {
  const src = unfenceGraphText(text);
  const key = /"(?:picks|review)"\s*:\s*\[/.exec(src);
  if (!key) return null;
  let i = key.index + key[0].length;
  const picks: unknown[] = [];
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i += 1;
    if (i >= src.length) break;
    const ch = src[i]!;
    if (ch === "]") break;
    if (ch === ",") {
      i += 1;
      continue;
    }
    if (ch !== "{") break;
    const sliced = sliceBalancedJson(src, i);
    if (!sliced) break;
    try {
      picks.push(JSON.parse(sliced) as unknown);
    } catch {
      break;
    }
    i += sliced.length;
  }
  return picks.length > 0 ? picks : null;
}

/**
 * The generated graphs declare output { reply: string }. The reply is either the reply_format JSON
 * or, on F_TRIAGE's selection_error path, an internal-failure message. Unwrap that envelope, including
 * a reply object, a code fence, or prose around a complete JSON value. Never invent picks from a failed reply.
 */
export function triageAnswerText(text: string): string {
  const extracted = extractFirstJsonValue(text);
  if (extracted && extracted.value && typeof extracted.value === "object" && !Array.isArray(extracted.value)) {
    const body = extracted.value as { reply?: unknown; picks?: unknown; review?: unknown };
    if (typeof body.reply === "string" && body.picks == null && body.review == null) {
      const inner = extractFirstJsonValue(body.reply);
      return inner ? inner.raw : unfenceGraphText(body.reply);
    }
    if (body.reply && typeof body.reply === "object" && !Array.isArray(body.reply) && body.picks == null && body.review == null) {
      const reply = body.reply as { picks?: unknown; review?: unknown };
      if (reply.picks != null || reply.review != null) return JSON.stringify(body.reply);
    }
    return extracted.raw;
  }
  if (extracted) return extracted.raw;
  return unfenceGraphText(text);
}

/** Graph-script envelope when a later step rejected the model's answer. */
export function graphReplyValidationErrors(text: string): string[] | null {
  const extracted = extractFirstJsonValue(text);
  if (!extracted || !extracted.value || typeof extracted.value !== "object" || Array.isArray(extracted.value)) {
    return null;
  }
  const body = extracted.value as { reply?: unknown; validation_errors?: unknown; picks?: unknown; review?: unknown };
  if (body.picks != null || body.review != null) return null;
  if (!Array.isArray(body.validation_errors)) return null;
  const errors = body.validation_errors.filter((row): row is string => typeof row === "string" && row.trim().length > 0);
  return errors.length ? errors : [""];
}

function looksLikeInternalTriageFailure(text: string): boolean {
  if (graphReplyValidationErrors(text)) return true;
  const compact = text.replace(/\s+/g, " ").trim();
  if (/"picks"\s*:/.test(compact) || /"review"\s*:/.test(compact)) return false;
  return /selection_error|internal failure|internal-failure|could not (?:select|produce|repair|write)|failed to (?:select|produce|repair|write) a (?:triage|review)/i.test(
    compact,
  );
}

/** Safe one-line log when triage cannot be read as a review list. Never a key or a full payload. */
export function logSearchTriageFailure(input: {
  graphName: string;
  runId?: string | null;
  error: string;
  text?: string | null;
}): void {
  const raw = (input.text ?? "").replace(/\s+/g, " ").trim();
  const snippet = raw.slice(0, 240);
  const looksTruncated = raw.length > 0 && !extractFirstJsonValue(raw) && /"picks"|"review"/.test(raw);
  const tail = raw.length > 240 ? ` end=${raw.slice(-80)}` : "";
  console.warn(
    `[serv_graph] triage_failed graph=${input.graphName} runId=${input.runId ?? ""} error=${input.error} chars=${raw.length}${looksTruncated ? " truncated=true" : ""}${snippet ? ` reply=${snippet}` : ""}${tail}`,
  );
}

export function readSearchTriage(text: string, rows: readonly SearchTriageRow[], maxPicks: number): SearchTriageRead {
  const answer = triageAnswerText(text);
  const validationErrors = graphReplyValidationErrors(text) ?? graphReplyValidationErrors(answer);
  if (validationErrors) {
    const detail = validationErrors.filter(Boolean).join("; ");
    return {
      ok: false,
      error: detail
        ? `the triage graph rejected its answer (${detail})`
        : "the triage graph rejected its answer",
    };
  }
  if (looksLikeInternalTriageFailure(answer)) {
    return { ok: false, error: "the triage graph returned an internal failure instead of a review list" };
  }
  let parsed: unknown;
  let recoveredFromTruncated = false;
  const extracted = extractFirstJsonValue(answer);
  if (extracted) {
    parsed = extracted.value;
  } else {
    const recovered = recoverCompleteTriagePicks(answer);
    if (!recovered) return { ok: false, error: "the triage graph did not answer in JSON" };
    parsed = { picks: recovered };
    recoveredFromTruncated = true;
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "the triage answer is not an object" };
  const body = parsed as { picks?: unknown; review?: unknown; note?: unknown };
  const list = Array.isArray(body.picks) ? body.picks : Array.isArray(body.review) ? body.review : null;
  if (!list) return { ok: false, error: "the triage answer has no picks list" };
  const byId = new Map<string, SearchTriageRow>();
  for (const row of rows) byId.set(row.id.toUpperCase(), row);
  const picks: SearchTriagePick[] = [];
  const seen = new Set<string>();
  const dropped: string[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { id?: unknown; key?: unknown; reason?: unknown; checks?: unknown };
    const raw = typeof rec.id === "string" ? rec.id : typeof rec.key === "string" ? rec.key : "";
    const id = raw.trim().toUpperCase();
    if (!id) continue;
    if (!byId.has(id)) {
      dropped.push(raw);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
    picks.push({ id, reason, checks: parseNamedChecks(rec.checks) });
    if (picks.length >= maxPicks) break;
  }
  if (picks.length === 0 && list.length > 0) {
    return { ok: false, error: "the triage graph named no cars from the table" };
  }
  const noteRaw = body.note;
  return {
    ok: true,
    picks,
    note: typeof noteRaw === "string" && noteRaw.trim() ? noteRaw.trim() : null,
    dropped,
    ...(recoveredFromTruncated ? { recoveredFromTruncated: true } : {}),
  };
}

type PostGraph = (input: {
  graphId: string;
  instructions: string;
  deps: GraphPostDeps;
}) => Promise<GraphCallResult>;

function provenanceFromResult(
  graphName: GraphName,
  graphId: string,
  result: GraphCallResult,
): GraphCallProvenance {
  return {
    graphName,
    graphId,
    runId: result.meta.runId,
    responseId: result.meta.responseId,
    model: graphId,
    callKind: "new",
    retried: result.meta.retriedUnbilled502 === true,
    httpStatus: result.meta.httpStatus,
    durationMs: result.meta.durationMs,
  };
}

function isPaymentHoldError(error: string): boolean {
  return /\b402\b|payment required|cost hold|insufficient (?:credit|funds)|out of credit/i.test(error);
}

/**
 * One new-run retry is allowed when SERV returned an unusable answer to a valid table (truncated or
 * invalid JSON, a {reply} internal-failure, or a transport error that was not a 402 cost hold).
 * postServGraph already retries an unbilled new-run 502; this retry is a fresh judgment, not a resume.
 * Tool-call replies are not retried (the graph is no-tool). Recovered truncated picks are retried
 * once so a cut-off list of 1–2 cars is not kept when a complete reply is cheaply available.
 */
function shouldRetryTriageCall(input: { result: GraphCallResult; read: SearchTriageRead; graphName: string }): boolean {
  if (input.result.ok === false) {
    return !isPaymentHoldError(input.result.error);
  }
  if (input.result.calls.length) return false;
  if (input.read.ok) return input.read.recoveredFromTruncated === true;
  return /did not answer in JSON|is not an object|has no picks list|internal failure|rejected its answer/i.test(input.read.error);
}

function preferTriageAttempt(
  first: { read: SearchTriageRead; provenance: GraphCallProvenance },
  second: { read: SearchTriageRead; provenance: GraphCallProvenance },
): { read: SearchTriageRead; provenance: GraphCallProvenance } {
  const score = (read: SearchTriageRead): number => {
    if (!read.ok) return -1;
    if (!read.recoveredFromTruncated) return 10_000 + read.picks.length;
    return read.picks.length;
  };
  return score(second.read) >= score(first.read) ? second : first;
}

async function postTriageAttempt(input: {
  product: SearchTriageProduct;
  graphId: string;
  brief: unknown;
  rows: readonly SearchTriageRow[];
  maxPicks: number;
  carsTotal: number;
  batch?: Parameters<typeof buildSearchTriageInput>[0]["batch"];
  searchStoppedEarly?: SearchStoppedEarly;
  deps: GraphPostDeps;
  post: PostGraph;
}): Promise<{ result: GraphCallResult; read: SearchTriageRead; provenance: GraphCallProvenance }> {
  const graphName = searchTriageGraphName(input.product);
  const runInput = buildSearchTriageInput({
    product: input.product,
    brief: input.brief,
    rows: input.rows,
    maxPicks: input.maxPicks,
    carsTotal: input.carsTotal,
    batch: input.batch,
    searchStoppedEarly: input.searchStoppedEarly,
  });
  const instructions = JSON.stringify(runInput);
  console.info(
    `[serv_graph] request_size graph=${graphName} call=new chars=${instructions.length} cars=${input.rows.length}`,
  );
  const result = await input.post({
    graphId: input.graphId,
    instructions,
    deps: input.deps,
  });
  const provenance = provenanceFromResult(graphName, input.graphId, result);
  logGraphCallProvenance({ ...provenance, product: input.product });
  if (!result.ok) {
    const read = { ok: false as const, error: `SERV graph ${graphName}: ${result.error}` };
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error, text: result.error });
    return { result, read, provenance };
  }
  if (result.calls.length) {
    const read = { ok: false as const, error: `SERV graph ${graphName} asked for a tool, but triage offers none` };
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error });
    return { result, read, provenance };
  }
  const read = readSearchTriage(result.text, input.rows, input.maxPicks);
  if (!read.ok) {
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error, text: result.text });
  }
  return { result, read, provenance };
}

function isTriageServerError(read: SearchTriageRead, result: GraphCallResult): boolean {
  if (result.meta.httpStatus === 502) return true;
  const error = !read.ok ? read.error : result.ok ? "" : result.error;
  return /server_error|Graph run failed/i.test(error);
}

async function callTriageOnce(input: {
  product: SearchTriageProduct;
  graphId: string;
  brief: unknown;
  rows: readonly SearchTriageRow[];
  maxPicks: number;
  carsTotal: number;
  batch?: Parameters<typeof buildSearchTriageInput>[0]["batch"];
  searchStoppedEarly?: SearchStoppedEarly;
  deps: GraphPostDeps;
  post: PostGraph;
}): Promise<{ read: SearchTriageRead; provenance: GraphCallProvenance[] }> {
  const graphName = searchTriageGraphName(input.product);
  const first = await postTriageAttempt(input);
  if (!shouldRetryTriageCall({ result: first.result, read: first.read, graphName })) {
    return { read: first.read, provenance: [first.provenance] };
  }
  const reason = first.read.ok
    ? "truncated triage JSON; retrying once for a complete list"
    : first.read.error;
  console.warn(`[serv_graph] triage_retry graph=${graphName} runId=${first.provenance.runId ?? ""} reason=${reason}`);
  if (isTriageServerError(first.read, first.result)) {
    const sleep = input.deps.sleepMs ?? defaultGraphSleep;
    await sleep(SEARCH_TRIAGE_SERVER_ERROR_RETRY_DELAY_MS);
  }
  const second = await postTriageAttempt(input);
  const chosen = preferTriageAttempt(first, second);
  return { read: chosen.read, provenance: [first.provenance, second.provenance] };
}

function batchMeta(input: {
  total: number;
  inBatch: number;
  chunkIndex: number;
  chunkCount: number;
  finalPass: boolean;
}) {
  return {
    cars_in_batch: input.inBatch,
    cars_total: input.total,
    chunk_index: input.chunkIndex,
    chunk_count: input.chunkCount,
    final_pass: input.finalPass,
    order_rule:
      "Rows are sent in the order they were first seen in search (arrival order). Code does not rank them.",
  };
}

/**
 * Run F_TRIAGE or R_TRIAGE over the eligible table, or skip when it already fits the review capacity.
 * When the graph env id is unset and the set is larger than capacity, this fails closed (code never ranks).
 */
export async function resolveSearchReviewSet(input: {
  product: SearchTriageProduct;
  listings: readonly Listing[];
  brief: unknown;
  env?: Record<string, string | undefined>;
  extrasByVin?: ReadonlyMap<string, SearchTriageExtras>;
  nowMs?: number;
  capacity?: number;
  searchStoppedEarly?: SearchStoppedEarly;
  deps: Omit<GraphPostDeps, "timeoutMs"> & { timeoutMs?: number };
  post?: PostGraph;
}): Promise<SearchTriageOutcome> {
  const capacity = input.capacity ?? reviewCapacityForProduct(input.product);
  const nowMs = input.nowMs ?? Date.now();
  const rows = compactSearchTriageRows(input.listings, input.extrasByVin, nowMs);
  if (rows.length === 0) {
    return {
      ok: true,
      skipped: true,
      reviewVins: [],
      picks: [],
      note: "No cars passed the hard limits, so the picking graph was not called.",
      dropped: [],
      provenance: [],
    };
  }
  if (rows.length <= capacity) {
    return {
      ok: true,
      skipped: true,
      reviewVins: rows.map((row) => row.id),
      picks: rows.map((row) => ({ id: row.id, reason: "", checks: [] })),
      note: input.searchStoppedEarly?.message ?? null,
      dropped: [],
      provenance: [],
    };
  }
  const graphName = searchTriageGraphName(input.product);
  const graphId = configuredGraphId(graphName, input.env ?? process.env);
  if (!graphId) {
    return {
      ok: false,
      error: "triage_graph_unconfigured",
      unconfigured: true,
      provenance: [],
    };
  }
  const post = input.post ?? postServGraph;
  const deps: GraphPostDeps = { ...input.deps, timeoutMs: input.deps.timeoutMs ?? SEARCH_TRIAGE_TIMEOUT_MS };
  const provenance: GraphCallProvenance[] = [];
  const chunks = chunkRowsForTriage(rows);
  const needChunks = chunks.length > 1;
  console.info(
    `[serv_graph] triage_plan graph=${graphName} cars=${rows.length} chunks=${chunks.length} capacity=${capacity} final_pass=${needChunks ? "if_needed" : "no"}`,
  );
  const winners: SearchTriageRow[] = [];
  const dropped: string[] = [];
  const pickReasons = new Map<string, string>();
  const pickChecks = new Map<string, TriageCheckToolName[]>();
  let lastNote: string | null = null;

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const called = await callTriageOnce({
      product: input.product,
      graphId,
      brief: input.brief,
      rows: chunk,
      maxPicks: capacity,
      carsTotal: rows.length,
      batch: needChunks
        ? batchMeta({
            total: rows.length,
            inBatch: chunk.length,
            chunkIndex: i + 1,
            chunkCount: chunks.length,
            finalPass: false,
          })
        : undefined,
      searchStoppedEarly: input.searchStoppedEarly,
      deps,
      post,
    });
    provenance.push(...called.provenance);
    if (!called.read.ok) return { ok: false, error: called.read.error, provenance };
    lastNote = called.read.note;
    for (const key of called.read.dropped) dropped.push(key);
    const byId = new Map(chunk.map((row) => [row.id, row]));
    for (const pick of called.read.picks) {
      const row = byId.get(pick.id);
      if (!row) continue;
      winners.push(row);
      if (pick.reason) pickReasons.set(pick.id, pick.reason);
      if (pick.checks.length) pickChecks.set(pick.id, pick.checks);
    }
  }

  let finalRows = winners;
  if (needChunks && winners.length > capacity) {
    const called = await callTriageOnce({
      product: input.product,
      graphId,
      brief: input.brief,
      rows: winners,
      maxPicks: capacity,
      carsTotal: rows.length,
      batch: batchMeta({
        total: rows.length,
        inBatch: winners.length,
        chunkIndex: chunks.length + 1,
        chunkCount: chunks.length,
        finalPass: true,
      }),
      searchStoppedEarly: input.searchStoppedEarly,
      deps,
      post,
    });
    provenance.push(...called.provenance);
    if (!called.read.ok) return { ok: false, error: called.read.error, provenance };
    lastNote = called.read.note;
    for (const key of called.read.dropped) dropped.push(key);
    const byId = new Map(winners.map((row) => [row.id, row]));
    const narrowed: SearchTriageRow[] = [];
    for (const pick of called.read.picks) {
      const row = byId.get(pick.id);
      if (!row) continue;
      narrowed.push(row);
      if (pick.reason) pickReasons.set(pick.id, pick.reason);
      if (pick.checks.length) pickChecks.set(pick.id, pick.checks);
    }
    finalRows = narrowed;
  }

  const picks: SearchTriagePick[] = finalRows.slice(0, capacity).map((row) => ({
    id: row.id,
    reason: pickReasons.get(row.id) ?? "",
    checks: pickChecks.get(row.id) ?? [],
  }));
  return {
    ok: true,
    skipped: false,
    reviewVins: picks.map((pick) => pick.id),
    picks,
    note: [input.searchStoppedEarly?.message, lastNote].filter(Boolean).join(" ") || null,
    dropped,
    provenance,
  };
}
