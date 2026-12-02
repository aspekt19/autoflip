/**
 * Find / Resale search triage (F_TRIAGE / R_TRIAGE): after search, which eligible cars deserve a deeper review.
 *
 * Code gathers a compact table of every listing that already passed the brief's hard limits (arrival / first-seen
 * order, never ranked) and validates the graph's ids. It never ranks the table. When the set already fits the
 * review capacity, triage is skipped and every eligible car goes to the review desk.
 *
 * These graphs are one-pass, no tools, no pauses. Large fields are split into chunks of SEARCH_TRIAGE_CHUNK_ROWS
 * (measured in search-triage-graph.test.ts: the table is sent three times as cars/listings/inventory, so 300
 * typical rows were ~183k characters / ~46k tokens — too large). When needed, a final triage runs over chunk winners.
 */
import type { Listing } from "@/domain/types";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { postServGraph, type GraphCallResult, type GraphPostDeps } from "@/server/serv/graph-session";
import { unfenceGraphText } from "@/server/serv/graph-profile-route";
import { logGraphCallProvenance, type GraphCallProvenance } from "@/server/serv/graph-call-provenance";
import { configuredGraphId, type GraphName } from "@/server/serv/graph-registry";
import { FIND_REVIEW_CAPACITY_CARS, RESALE_REVIEW_CAPACITY_CARS } from "@/server/serv/graph-loop-evidence";
import { listingMeetsFindHardConstraints, type FindEligibilityContext } from "@/domain/find-hard-eligibility";

export const FIND_TRIAGE_TASK = "find_triage";
export const RESALE_TRIAGE_TASK = "resale_triage";
export const SEARCH_TRIAGE_TIMEOUT_MS = 90_000;

/**
 * Most compact rows in one triage call. Measured with cars+listings+inventory copies: 150 typical rows are
 * ~91k characters of request JSON (~23k tokens), plus the brief already in that request. One-pass Luna graphs
 * have no per-car script steps, so this cap is a token budget, not the 50-step visit budget.
 */
export const SEARCH_TRIAGE_CHUNK_ROWS = 150;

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
  distance_mi: number | null;
  accidents?: number | null;
  owners?: number | null;
  title?: string | null;
  days_listed?: number | null;
  fair_value_delta_usd?: number | null;
  profit_mid_usd?: number | null;
};

export type SearchTriagePick = { id: string; reason: string };

export type SearchTriageRead =
  | { ok: true; picks: SearchTriagePick[]; note: string | null; dropped: string[] }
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
  return `One JSON object with no text around it: {"picks":[{"id":"<an id from the request>","reason":"<one line>"}],"note":"<what you prioritised>"}. List at most ${maxPicks} cars; an empty list means none deserves a review now.`;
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
}) {
  const cars = input.rows;
  const request: Record<string, unknown> = {
    brief: input.brief,
    confirmed_brief: input.brief,
    cars,
    listings: cars,
    inventory: cars,
    capacity: input.maxPicks,
    cars_total: input.carsTotal ?? cars.length,
  };
  if (input.batch) request.triage_batch = input.batch;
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
 * The generated graphs declare output { reply: string }. The reply is either the reply_format JSON
 * or, on F_TRIAGE's selection_error path, an internal-failure message. Unwrap that envelope; never
 * invent picks from a failed reply.
 */
export function triageAnswerText(text: string): string {
  const raw = unfenceGraphText(text);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
    const body = parsed as { reply?: unknown; picks?: unknown; review?: unknown };
    if (typeof body.reply === "string" && body.picks == null && body.review == null) {
      return unfenceGraphText(body.reply);
    }
  } catch {
    /* not JSON; use the raw text */
  }
  return raw;
}

function looksLikeInternalTriageFailure(text: string): boolean {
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
  const snippet = (input.text ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
  console.warn(
    `[serv_graph] triage_failed graph=${input.graphName} runId=${input.runId ?? ""} error=${input.error}${snippet ? ` reply=${snippet}` : ""}`,
  );
}

export function readSearchTriage(text: string, rows: readonly SearchTriageRow[], maxPicks: number): SearchTriageRead {
  const answer = triageAnswerText(text);
  if (looksLikeInternalTriageFailure(answer)) {
    return { ok: false, error: "the triage graph returned an internal failure instead of a review list" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return { ok: false, error: "the triage graph did not answer in JSON" };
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
    const rec = entry as { id?: unknown; key?: unknown; reason?: unknown };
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
    picks.push({ id, reason });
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
  };
}

async function callTriageOnce(input: {
  product: SearchTriageProduct;
  graphId: string;
  brief: unknown;
  rows: readonly SearchTriageRow[];
  maxPicks: number;
  carsTotal: number;
  batch?: Parameters<typeof buildSearchTriageInput>[0]["batch"];
  deps: GraphPostDeps;
  post: PostGraph;
}): Promise<{ read: SearchTriageRead; provenance: GraphCallProvenance }> {
  const graphName = searchTriageGraphName(input.product);
  const runInput = buildSearchTriageInput({
    product: input.product,
    brief: input.brief,
    rows: input.rows,
    maxPicks: input.maxPicks,
    carsTotal: input.carsTotal,
    batch: input.batch,
  });
  const result = await input.post({
    graphId: input.graphId,
    instructions: JSON.stringify(runInput),
    deps: input.deps,
  });
  const provenance = provenanceFromResult(graphName, input.graphId, result);
  logGraphCallProvenance({ ...provenance, product: input.product });
  if (!result.ok) {
    const read = { ok: false as const, error: `SERV graph ${graphName}: ${result.error}` };
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error, text: result.error });
    return { read, provenance };
  }
  if (result.calls.length) {
    const read = { ok: false as const, error: `SERV graph ${graphName} asked for a tool, but triage offers none` };
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error });
    return { read, provenance };
  }
  const read = readSearchTriage(result.text, input.rows, input.maxPicks);
  if (!read.ok) {
    logSearchTriageFailure({ graphName, runId: result.meta.runId, error: read.error, text: result.text });
  }
  return { read, provenance };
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
  deps: Omit<GraphPostDeps, "timeoutMs"> & { timeoutMs?: number };
  post?: PostGraph;
}): Promise<SearchTriageOutcome> {
  const capacity = input.capacity ?? reviewCapacityForProduct(input.product);
  const nowMs = input.nowMs ?? Date.now();
  const rows = compactSearchTriageRows(input.listings, input.extrasByVin, nowMs);
  if (rows.length <= capacity) {
    return {
      ok: true,
      skipped: true,
      reviewVins: rows.map((row) => row.id),
      picks: rows.map((row) => ({ id: row.id, reason: "" })),
      note: null,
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
  const winners: SearchTriageRow[] = [];
  const dropped: string[] = [];
  const pickReasons = new Map<string, string>();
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
      deps,
      post,
    });
    provenance.push(called.provenance);
    if (!called.read.ok) return { ok: false, error: called.read.error, provenance };
    lastNote = called.read.note;
    for (const key of called.read.dropped) dropped.push(key);
    const byId = new Map(chunk.map((row) => [row.id, row]));
    for (const pick of called.read.picks) {
      const row = byId.get(pick.id);
      if (!row) continue;
      winners.push(row);
      if (pick.reason) pickReasons.set(pick.id, pick.reason);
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
      deps,
      post,
    });
    provenance.push(called.provenance);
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
    }
    finalRows = narrowed;
  }

  const picks: SearchTriagePick[] = finalRows.slice(0, capacity).map((row) => ({
    id: row.id,
    reason: pickReasons.get(row.id) ?? "",
  }));
  return {
    ok: true,
    skipped: false,
    reviewVins: picks.map((pick) => pick.id),
    picks,
    note: lastNote,
    dropped,
    provenance,
  };
}
