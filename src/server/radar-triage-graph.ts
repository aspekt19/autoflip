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
import { D_TRIAGE_ITEM_CAP } from "@/server/serv/graph-batch-caps";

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
  const cars = input.rows.map((row) => {
      const asking_price_usd = row.listing.priceUsd ?? null;
      const fair_value_usd = row.numbers.fairValueUsd;
      const gap_to_fair_value_usd = row.numbers.gapUsd;
      const similar_range_usd = [row.numbers.lowUsd, row.numbers.highUsd];
      const price_drop_from_usd = row.priceDropFrom;
      const facts_note = row.why;
      return {
        key: row.listing.vin,
        vin: row.listing.vin,
        year: row.listing.year ?? null,
        make: row.listing.make ?? null,
        model: row.listing.model ?? null,
        trim: row.listing.trim ?? null,
        asking_price_usd,
        // Prompt-named copies of the same numbers (do not drop the _usd names).
        asking_price: asking_price_usd,
        miles: row.listing.miles ?? null,
        distance_mi: row.listing.distanceMiles ?? null,
        fair_value_usd,
        fair_value: fair_value_usd,
        price_label: row.numbers.priceLabel,
        gap_to_fair_value_usd,
        gap_to_fair_value: gap_to_fair_value_usd,
        similar_range_usd,
        similar_range: similar_range_usd,
        expected_miles: row.numbers.expectedMiles,
        price_drop_from_usd,
        price_drop_from: price_drop_from_usd,
        facts_note,
        note: facts_note,
      };
    });
  // The generated graph's first run (Dec 1, 2026) answered "No cars were supplied to review" when only `cars`
  // was present. The same rows are also sent as `listings` and `inventory` (identical copies, no ranking) so a
  // script that reads any of those names still sees the field.
  // The prompt asks for "the watch, its mode (personal car or flip)". Production already sends the watch as
  // `watch` (the saved search's criteria). Also copy it under `mode`, `preferences` and `criteria` — the names
  // the prompt uses — without inventing review rules.
  const request = {
    mode: input.mode,
    watch_mode: input.mode,
    watch: input.watch,
    preferences: input.watch,
    criteria: input.watch,
    cars,
    listings: cars,
    inventory: cars,
    check_evidence: cars
      .filter((car) => typeof car.facts_note === "string" && car.facts_note)
      .map((car) => ({ id: `facts:${car.key}`, content: car.facts_note })),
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

/** Most listings in one D_TRIAGE run (3 steps each; 20 listings exceed the 50-step budget during classification). */
export const TRIAGE_GRAPH_MAX_ROWS = D_TRIAGE_ITEM_CAP.cap;

export async function triageRadarRows<T extends Row>(input: {
  graphId: string;
  watch: unknown;
  mode: string;
  rows: readonly T[];
  maxPicks: number;
  deps: Omit<GraphPostDeps, "timeoutMs"> & { timeoutMs?: number };
}): Promise<RadarTriageOutcome<T>> {
  if (input.rows.length === 0) return { ok: true, ranked: [], reasons: new Map(), note: null, dropped: [], runId: null };
  const cap = TRIAGE_GRAPH_MAX_ROWS;
  // Arrival order (the caller's order). Carry the graph's review picks into the next batch when the field is larger
  // than one run can classify. Timing safety, not a ranking by code.
  let offset = 0;
  let carried: T[] = [];
  let lastRunId: string | null = null;
  let lastNote: string | null = null;
  const allDropped: string[] = [];
  const allReasons = new Map<string, string>();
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
    });
    if (input.rows.length > cap) {
      const parsed = JSON.parse(runInput.request) as Record<string, unknown>;
      parsed.triage_batch = {
        cars_total: input.rows.length,
        cars_in_batch: batch.length,
        cars_not_yet_shown_after_this_batch: remaining,
        carried_from_earlier_batches: carried.map((row) => row.listing.vin),
        final_batch: remaining === 0,
        order_rule: "Listings are batched in the order they were given (the watch's arrival order). Code does not rank them.",
        reason: `D_TRIAGE spends three steps per listing and a run stops at 50 steps, so at most ${cap} listings go into one run. ${remaining === 0 ? "This is the last batch: your review list here is the result." : "Your review list is carried into the next batch, where you choose again."}`,
      };
      runInput.request = JSON.stringify(parsed);
    }
    const result = await postServGraph({
      graphId: input.graphId,
      instructions: JSON.stringify(runInput),
      deps: { ...input.deps, timeoutMs: input.deps.timeoutMs ?? RADAR_TRIAGE_TIMEOUT_MS },
    });
    lastRunId = result.meta.runId;
    if (!result.ok) return { ok: false, error: `SERV graph D_TRIAGE: ${result.error}`, runId: lastRunId };
    if (result.calls.length) return { ok: false, error: "SERV graph D_TRIAGE asked for a tool, but triage offers none", runId: lastRunId };
    const read = readRadarTriage(result.text, batch, input.maxPicks);
    if (!read.ok) return { ...read, runId: lastRunId };
    lastNote = read.note;
    for (const key of read.dropped) allDropped.push(key);
    for (const [key, reason] of read.reasons) allReasons.set(key, reason);
    carried = read.ranked;
    if (remaining === 0) {
      return { ok: true, ranked: carried, reasons: allReasons, note: lastNote, dropped: allDropped, runId: lastRunId };
    }
  }
  return { ok: true, ranked: carried, reasons: allReasons, note: lastNote, dropped: allDropped, runId: lastRunId };
}
