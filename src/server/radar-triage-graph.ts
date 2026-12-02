/**
 * Deal Radar triage on its own SERV graph (D_TRIAGE): which of a watch's new matching listings deserve a full
 * review, best first. Replaces the code sort by price gap (rankPasses) when SERV_GRAPH_D_TRIAGE_ID is set.
 *
 * The request uses the same keys as Find/Resale search triage (cars[].id is the VIN, brief, confirmed_brief,
 * capacity, cars_total, available_checks, plus comps/fair-value evidence as data). Code only gathers those
 * facts (hard watch criteria already applied) and validates the answer: every id must be one of the rows
 * sent; an unknown id is dropped and reported, never replaced. The per-search review cap stays in code
 * because it is a cost limit, not a judgment.
 *
 * v3 graphs follow the F_TRIAGE v1 pattern: one pass, no tools, no per-car script loop. Batching uses the
 * same request-size budget as search triage (SEARCH_TRIAGE_CHUNK_ROWS), not a 3-steps-per-listing cap.
 * Swapping SERV_GRAPH_D_TRIAGE_ID to a new graph id needs no code change.
 */
import type { AlertNumbers } from "@/domain/radar-watch";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { postServGraph, type GraphPostDeps } from "@/server/serv/graph-session";
import { unfenceGraphText } from "@/server/serv/graph-profile-route";
import { SEARCH_TRIAGE_CHUNK_ROWS, confirmedBriefText, searchTriageReplyFormat } from "@/server/serv/search-triage-graph";

export const RADAR_TRIAGE_TASK = "radar_triage";
export const RADAR_TRIAGE_TIMEOUT_MS = 60_000;

type Row = {
  listing: {
    vin: string;
    year?: number | null;
    make?: string | null;
    model?: string | null;
    trim?: string | null;
    priceUsd?: number | null;
    miles?: number | null;
    distanceMiles?: number | null;
  };
  numbers: AlertNumbers;
  why: string;
  priceDropFrom: number | null;
};

export type RadarCompsEvidence = {
  similar_listings_in_this_check: number;
  same_model_comps_added: number;
  groups?: Array<{ label: string; compsFound: number; source: string }>;
  note?: string | null;
};


function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function watchZip(watch: unknown): string | null {
  if (!watch || typeof watch !== "object" || Array.isArray(watch)) return null;
  const zip = (watch as { zip?: unknown }).zip;
  return typeof zip === "string" && zip.trim() ? zip.trim() : null;
}

function watchRadiusMiles(watch: unknown): number | null {
  if (!watch || typeof watch !== "object" || Array.isArray(watch)) return null;
  return finiteOrNull((watch as { radiusMiles?: unknown }).radiusMiles);
}

export function radarTriageReplyFormat(maxPicks: number): string {
  return searchTriageReplyFormat(maxPicks);
}

export function buildRadarTriageInput<T extends Row>(input: {
  watch: unknown;
  mode: string;
  rows: readonly T[];
  maxPicks: number;
  carsTotal?: number;
  comps?: RadarCompsEvidence | null;
}) {
  const cars = input.rows.map((row) => {
    const asking_price_usd = row.listing.priceUsd ?? null;
    const fair_value_usd = row.numbers.fairValueUsd;
    const gap_to_fair_value_usd = row.numbers.gapUsd;
    const similar_range_usd = [row.numbers.lowUsd, row.numbers.highUsd];
    const price_drop_from_usd = row.priceDropFrom;
    const facts_note = row.why;
    const similar_count = row.numbers.sampleSize ?? null;
    const id = row.listing.vin;
    return {
      id,
      vin: id,
      year: row.listing.year ?? null,
      make: row.listing.make ?? null,
      model: row.listing.model ?? null,
      trim: row.listing.trim ?? null,
      price_usd: asking_price_usd,
      asking_price_usd,
      miles: row.listing.miles ?? null,
      distance: finiteOrNull(row.listing.distanceMiles),
      distance_mi: finiteOrNull(row.listing.distanceMiles),
      fair_value_usd,
      fair_value_delta_usd:
        fair_value_usd != null && asking_price_usd != null ? fair_value_usd - asking_price_usd : null,
      price_label: row.numbers.priceLabel,
      gap_to_fair_value_usd,
      similar_range_usd,
      similar_count,
      expected_miles: row.numbers.expectedMiles,
      rough_margin_usd: row.numbers.roughMarginUsd ?? null,
      price_drop_from_usd,
      facts_note,
    };
  });
  const radius_miles = watchRadiusMiles(input.watch);
  const zip = watchZip(input.watch);
  const request: Record<string, unknown> = {
    brief: input.watch,
    confirmed_brief: confirmedBriefText(input.watch),
    mode: input.mode,
    watch: input.watch,
    zip,
    radius_miles,
    cars,
    capacity: input.maxPicks,
    cars_total: input.carsTotal ?? cars.length,
    available_checks: [],
  };
  if (input.comps) request.comps = input.comps;
  return buildTaskGraphInput({
    task: RADAR_TRIAGE_TASK,
    request: JSON.stringify(request),
    replyFormat: radarTriageReplyFormat(input.maxPicks),
  });
}

export type RadarTriageCallMeta = {
  graphId: string;
  runId: string | null;
  responseId: string | null;
  durationMs: number;
  steps: { id: string | null; kind: string | null; status: string | null }[] | null;
};

export type RadarTriageOutcome<T> =
  | { ok: true; ranked: T[]; reasons: Map<string, string>; note: string | null; dropped: string[]; runId: string | null; meta: RadarTriageCallMeta | null }
  | { ok: false; error: string; runId: string | null; meta: RadarTriageCallMeta | null };

function pickEntries(parsed: unknown): unknown[] | null {
  if (!parsed || typeof parsed !== "object") return null;
  const body = parsed as { picks?: unknown; review?: unknown };
  if (Array.isArray(body.picks)) return body.picks;
  if (Array.isArray(body.review)) return body.review;
  return null;
}

function entryId(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const row = entry as { id?: unknown; key?: unknown };
  if (typeof row.id === "string" && row.id.trim()) return row.id;
  if (typeof row.key === "string" && row.key.trim()) return row.key;
  return null;
}

/** Validate the graph's answer against the rows sent. Order is the graph's; duplicates keep their first place. */
export function readRadarTriage<T extends Row>(text: string, rows: readonly T[], maxPicks: number): RadarTriageOutcome<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenceGraphText(text));
  } catch {
    return { ok: false, error: "the triage graph did not answer in JSON", runId: null, meta: null };
  }
  const review = pickEntries(parsed);
  if (!review) return { ok: false, error: "the triage answer has no review list", runId: null, meta: null };
  const byKey = new Map(rows.map((row) => [row.listing.vin.toUpperCase(), row]));
  const ranked: T[] = [];
  const reasons = new Map<string, string>();
  const dropped: string[] = [];
  for (const entry of review) {
    const key = entryId(entry);
    if (!key) continue;
    const row = byKey.get(key.trim().toUpperCase());
    if (!row) {
      dropped.push(key);
      continue;
    }
    if (ranked.includes(row)) continue;
    ranked.push(row);
    const reason = entry && typeof entry === "object" ? (entry as { reason?: unknown }).reason : null;
    if (typeof reason === "string" && reason.trim()) reasons.set(row.listing.vin, reason.trim());
  }
  const noteRaw = parsed && typeof parsed === "object" ? (parsed as { note?: unknown }).note : null;
  return {
    ok: true,
    ranked: ranked.slice(0, maxPicks),
    reasons,
    note: typeof noteRaw === "string" && noteRaw.trim() ? noteRaw.trim() : null,
    dropped,
    runId: null,
    meta: null,
  };
}

/** Most listings in one D_TRIAGE run: same request-size budget as F_TRIAGE / R_TRIAGE, not a per-car step cap. */
export const TRIAGE_GRAPH_MAX_ROWS = SEARCH_TRIAGE_CHUNK_ROWS;

function triageMetaFromResult(graphId: string, meta: { runId: string | null; responseId: string | null; durationMs: number; steps: RadarTriageCallMeta["steps"] }): RadarTriageCallMeta {
  return {
    graphId,
    runId: meta.runId,
    responseId: meta.responseId,
    durationMs: meta.durationMs,
    steps: meta.steps,
  };
}


/** Counts only — whether distance, fair value and radius were actually present in the request. */
export function radarTriageEvidenceCounts(requestJson: string): {
  cars: number;
  withDistance: number;
  withFairValue: number;
  withSimilarCount: number;
  radiusMiles: number | null;
  zipPresent: boolean;
  compsAdded: number | null;
} {
  try {
    const parsed = JSON.parse(requestJson) as Record<string, unknown>;
    const cars = Array.isArray(parsed.cars) ? parsed.cars : [];
    const present = (row: unknown, ...keys: string[]) => {
      if (!row || typeof row !== "object") return false;
      const rec = row as Record<string, unknown>;
      return keys.some((key) => {
        const value = rec[key];
        return typeof value === "number" && Number.isFinite(value);
      });
    };
    const comps = parsed.comps && typeof parsed.comps === "object" ? (parsed.comps as { same_model_comps_added?: unknown }) : null;
    return {
      cars: cars.length,
      withDistance: cars.filter((row) => present(row, "distance", "distance_mi")).length,
      withFairValue: cars.filter((row) => present(row, "fair_value_usd")).length,
      withSimilarCount: cars.filter((row) => present(row, "similar_count")).length,
      radiusMiles: finiteOrNull(parsed.radius_miles),
      zipPresent: typeof parsed.zip === "string" && Boolean(parsed.zip.trim()),
      compsAdded: typeof comps?.same_model_comps_added === "number" ? comps.same_model_comps_added : null,
    };
  } catch {
    return { cars: 0, withDistance: 0, withFairValue: 0, withSimilarCount: 0, radiusMiles: null, zipPresent: false, compsAdded: null };
  }
}

export async function triageRadarRows<T extends Row>(input: {
  graphId: string;
  watch: unknown;
  mode: string;
  rows: readonly T[];
  maxPicks: number;
  comps?: RadarCompsEvidence | null;
  deps: Omit<GraphPostDeps, "timeoutMs"> & { timeoutMs?: number };
}): Promise<RadarTriageOutcome<T>> {
  if (input.rows.length === 0) return { ok: true, ranked: [], reasons: new Map(), note: null, dropped: [], runId: null, meta: null };
  const cap = TRIAGE_GRAPH_MAX_ROWS;
  // Arrival order (the caller's order). Carry the graph's review picks into the next batch only when the
  // field is larger than the request-size budget. Timing/size safety, not a ranking by code.
  let offset = 0;
  let carried: T[] = [];
  let lastRunId: string | null = null;
  let lastNote: string | null = null;
  const allDropped: string[] = [];
  const allReasons = new Map<string, string>();
  const mustSplit = input.rows.length > cap;
  while (offset < input.rows.length || carried.length) {
    const room = Math.max(1, cap - carried.length);
    const fresh = input.rows.slice(offset, offset + room);
    offset += fresh.length;
    const batch = [...carried, ...fresh];
    const remaining = input.rows.length - offset;
    const runInput = buildRadarTriageInput({
      ...input,
      rows: batch,
      maxPicks: input.maxPicks,
      carsTotal: input.rows.length,
    });
    const evidence = radarTriageEvidenceCounts(runInput.request);
    console.info(
      `[radar_triage] cars=${evidence.cars} with_distance=${evidence.withDistance} with_fair_value=${evidence.withFairValue} with_similar_count=${evidence.withSimilarCount} radius_miles=${evidence.radiusMiles ?? "null"} zip=${evidence.zipPresent ? "set" : "missing"} comps_added=${evidence.compsAdded ?? "none"}`,
    );
    if (mustSplit) {
      const parsed = JSON.parse(runInput.request) as Record<string, unknown>;
      parsed.triage_batch = {
        cars_total: input.rows.length,
        cars_in_batch: batch.length,
        cars_not_yet_shown_after_this_batch: remaining,
        carried_from_earlier_batches: carried.map((row) => row.listing.vin),
        final_batch: remaining === 0,
        order_rule: "Listings are batched in the order they were given (the watch's arrival order). Code does not rank them.",
        reason: `The table is larger than the ${cap}-row request-size budget, so it is split and stated. ${remaining === 0 ? "This is the last batch: your review list here is the result." : "Your review list is carried into the next batch, where you choose again."}`,
      };
      runInput.request = JSON.stringify(parsed);
    }
    const result = await postServGraph({
      graphId: input.graphId,
      instructions: JSON.stringify(runInput),
      deps: { ...input.deps, timeoutMs: input.deps.timeoutMs ?? RADAR_TRIAGE_TIMEOUT_MS },
    });
    lastRunId = result.meta.runId;
    const lastMeta = triageMetaFromResult(input.graphId, result.meta);
    if (!result.ok) return { ok: false, error: `SERV graph D_TRIAGE: ${result.error}`, runId: lastRunId, meta: lastMeta };
    if (result.calls.length) return { ok: false, error: "SERV graph D_TRIAGE asked for a tool, but triage offers none", runId: lastRunId, meta: lastMeta };
    const read = readRadarTriage(result.text, batch, input.maxPicks);
    if (!read.ok) return { ...read, runId: lastRunId, meta: lastMeta };
    lastNote = read.note;
    for (const key of read.dropped) allDropped.push(key);
    for (const [key, reason] of read.reasons) allReasons.set(key, reason);
    carried = read.ranked;
    if (remaining === 0) {
      return { ok: true, ranked: carried, reasons: allReasons, note: lastNote, dropped: allDropped, runId: lastRunId, meta: lastMeta };
    }
  }
  return { ok: true, ranked: carried, reasons: allReasons, note: lastNote, dropped: allDropped, runId: lastRunId, meta: null };
}
