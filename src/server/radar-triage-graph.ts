/**
 * Deal Radar triage on its own SERV graph (D_TRIAGE): which of a watch's new matching listings deserve a full
 * review, best first. Replaces the code sort by price gap (rankPasses) when SERV_GRAPH_D_TRIAGE_ID is set.
 *
 * Code only gathers the facts (hard watch criteria already applied, prices and comps computed) and validates the
 * answer: every key must be one of the rows sent; an unknown key is dropped and reported, never replaced.
 * The per-search review cap stays in code because it is a cost limit, not a judgment.
 */
import type { AlertNumbers } from "@/domain/radar-watch";
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";
import { postServGraph, type GraphPostDeps } from "@/server/serv/graph-session";
import { unfenceGraphText } from "@/server/serv/graph-profile-route";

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

export function radarTriageReplyFormat(maxPicks: number): string {
  return `One JSON object with no text around it: {"review":[{"key":"<a key from the request>","reason":"<one sentence>"}],"note":"<one sentence on the rest>"}. List at most ${maxPicks} cars, best first; an empty list means none is worth a review now.`;
}

export function buildRadarTriageInput<T extends Row>(input: { watch: unknown; mode: string; rows: readonly T[]; maxPicks: number }) {
  const request = {
    watch_mode: input.mode,
    watch: input.watch,
    cars: input.rows.map((row) => ({
      key: row.listing.vin,
      year: row.listing.year ?? null,
      make: row.listing.make ?? null,
      model: row.listing.model ?? null,
      trim: row.listing.trim ?? null,
      asking_price_usd: row.listing.priceUsd ?? null,
      miles: row.listing.miles ?? null,
      distance_mi: row.listing.distanceMiles ?? null,
      fair_value_usd: row.numbers.fairValueUsd,
      price_label: row.numbers.priceLabel,
      gap_to_fair_value_usd: row.numbers.gapUsd,
      similar_range_usd: [row.numbers.lowUsd, row.numbers.highUsd],
      expected_miles: row.numbers.expectedMiles,
      price_drop_from_usd: row.priceDropFrom,
      facts_note: row.why,
    })),
  };
  return buildTaskGraphInput({
    task: RADAR_TRIAGE_TASK,
    request: JSON.stringify(request),
    replyFormat: radarTriageReplyFormat(input.maxPicks),
  });
}

export type RadarTriageOutcome<T> =
  | { ok: true; ranked: T[]; reasons: Map<string, string>; note: string | null; dropped: string[]; runId: string | null }
  | { ok: false; error: string; runId: string | null };

/** Validate the graph's answer against the rows sent. Order is the graph's; duplicates keep their first place. */
export function readRadarTriage<T extends Row>(text: string, rows: readonly T[], maxPicks: number): RadarTriageOutcome<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenceGraphText(text));
  } catch {
    return { ok: false, error: "the triage graph did not answer in JSON", runId: null };
  }
  const review = parsed && typeof parsed === "object" ? (parsed as { review?: unknown }).review : null;
  if (!Array.isArray(review)) return { ok: false, error: "the triage answer has no review list", runId: null };
  const byKey = new Map(rows.map((row) => [row.listing.vin.toUpperCase(), row]));
  const ranked: T[] = [];
  const reasons = new Map<string, string>();
  const dropped: string[] = [];
  for (const entry of review) {
    const key = entry && typeof entry === "object" ? (entry as { key?: unknown }).key : null;
    if (typeof key !== "string") continue;
    const row = byKey.get(key.trim().toUpperCase());
    if (!row) {
      dropped.push(key);
      continue;
    }
    if (ranked.includes(row)) continue;
    ranked.push(row);
    const reason = (entry as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.trim()) reasons.set(row.listing.vin, reason.trim());
  }
  const noteRaw = (parsed as { note?: unknown }).note;
  return {
    ok: true,
    ranked: ranked.slice(0, maxPicks),
    reasons,
    note: typeof noteRaw === "string" && noteRaw.trim() ? noteRaw.trim() : null,
    dropped,
    runId: null,
  };
}

export async function triageRadarRows<T extends Row>(input: {
  graphId: string;
  watch: unknown;
  mode: string;
  rows: readonly T[];
  maxPicks: number;
  deps: Omit<GraphPostDeps, "timeoutMs"> & { timeoutMs?: number };
}): Promise<RadarTriageOutcome<T>> {
  if (input.rows.length === 0) return { ok: true, ranked: [], reasons: new Map(), note: null, dropped: [], runId: null };
  const runInput = buildRadarTriageInput(input);
  const result = await postServGraph({
    graphId: input.graphId,
    instructions: JSON.stringify(runInput),
    deps: { ...input.deps, timeoutMs: input.deps.timeoutMs ?? RADAR_TRIAGE_TIMEOUT_MS },
  });
  if (!result.ok) return { ok: false, error: `SERV graph D_TRIAGE: ${result.error}`, runId: result.meta.runId };
  if (result.calls.length) return { ok: false, error: "SERV graph D_TRIAGE asked for a tool, but triage offers none", runId: result.meta.runId };
  const read = readRadarTriage(result.text, input.rows, input.maxPicks);
  return read.ok ? { ...read, runId: result.meta.runId } : { ...read, runId: result.meta.runId };
}
