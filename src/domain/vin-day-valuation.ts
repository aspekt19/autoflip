/**
 * One VIN → one published fair value inside a rolling reuse window ({@link VALUATION_REUSE_WINDOW_MS}).
 * Find, VIN Check, and listing-URL Check all read/write this record so shoppers
 * never see two fair values, two counts, or a tone that contradicts the delta.
 * Ask may be reapplied against the stored fair value; ZIP/radius are metadata.
 *
 * The window is measured from the recorded time, not from the UTC calendar date: a calendar-day key
 * made a repeat a few minutes after UTC midnight recompute from a different comps pool and flip the
 * verdict (live Check 3 Dec: 23:57Z and 00:03Z gave $21,445 / Skip and $23,041 / Needs inspection).
 *
 * Numbers come from evaluateListingPrice / priceBadge only — never invent.
 */

import { priceGap } from "./comparables";
import type { Listing } from "./types";
import { formatUsd } from "./format";
import { buyerSampleBasis } from "./market-comps";
import type { PriceLabel, PriceTone } from "./price-evaluation";
import { roundDollars } from "./stats";
import { verdictFromPriceGap } from "./verdict";

export const VIN_DAY_VALUATION_SCHEMA = "lemonless.vin_day_valuation.v2" as const;

export type VinDayValuationSource = "find" | "check_vin" | "check_listing";

export type VinDayValuation = {
  schemaVersion: typeof VIN_DAY_VALUATION_SCHEMA;
  vin: string;
  /** Model noun for comparison / delta sentences. */
  model: string;
  /** UTC calendar day YYYY-MM-DD. */
  utcDate: string;
  /** 5-digit ZIP used for the comps pool, or "none" when nationwide. */
  zip: string;
  /** Radius miles for the comps pool, or null when nationwide / unset. */
  radiusMiles: number | null;
  /** Asking price that produced the stored tone/delta (may be overridden by applyAsk). */
  askUsd: number;
  fairValueUsd: number;
  fairLowUsd: number | null;
  fairHighUsd: number | null;
  sampleSize: number;
  label: Exclude<PriceLabel, "Not enough similar cars">;
  tone: Exclude<PriceTone, "unknown">;
  deltaUsd: number;
  deltaLabel: string;
  /** Stable comparison sentence (same N + ZIP + radius for every reader). */
  comparisonSentence: string;
  methodNote: string;
  source: VinDayValuationSource;
  recordedAt: string;
  /**
   * The similar listings this fair value was computed from (the pool without the car itself, images dropped), so a
   * second reader of the VIN inside the window shows the same comparison it is quoting instead of a fresh search.
   * Absent on records written before this field existed.
   */
  comps?: Listing[];
};

/** Most stored comps per record. */
export const VALUATION_STORED_COMPS_MAX = 30;

/** The pool as stored with a record: other cars only, without photos, capped. */
export function compsForStorage(pool: readonly Listing[], subjectVin: string): Listing[] {
  const own = subjectVin.trim().toUpperCase();
  return pool
    .filter((row) => (row.vin ?? "").trim().toUpperCase() !== own)
    .slice(0, VALUATION_STORED_COMPS_MAX)
    .map((row) => ({ ...row, primaryImage: null }));
}

/**
 * How long a recorded VIN valuation (and a saved Check result) is reused: 24 hours from the time it was recorded.
 * Same reason as the day record it replaces (one fair value per VIN per day), without the midnight cliff.
 * The listing feed's own cache lives 6 hours, so a day is the longest the market comparison is treated as unchanged.
 */
export const VALUATION_REUSE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** True while a record made at `recordedAt` may still be reused at `now`. A future timestamp is never reusable. */
export function withinReuseWindow(recordedAt: string, now: Date = new Date()): boolean {
  const at = Date.parse(recordedAt);
  if (!Number.isFinite(at)) return false;
  const age = now.getTime() - at;
  return age >= 0 && age <= VALUATION_REUSE_WINDOW_MS;
}

/** "2026-12-02 23:57 UTC" for a recorded time, so a label states the real time it was recorded. */
export function recordedAtLabel(recordedAt: string): string {
  return `${recordedAt.slice(0, 16).replace("T", " ")} UTC`;
}

export function utcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function normalizeValuationZip(zip: string | null | undefined): string {
  const digits = (zip ?? "").replace(/\D/g, "").slice(0, 5);
  return digits.length === 5 ? digits : "none";
}

export function normalizeValuationRadius(radiusMiles: number | null | undefined): number | null {
  if (radiusMiles == null || !Number.isFinite(radiusMiles) || radiusMiles <= 0) return null;
  return Math.round(radiusMiles);
}

/** Canonical key: one fair value per VIN inside the reuse window, regardless of ZIP or radius. v5: v4 records were written beside the by-VIN-only ask (live Check 3 Dec). */
export function vinValuationKey(vin: string): string {
  return `valuation:v5:${vin.trim().toUpperCase()}`;
}

export function isVinDayValuation(value: unknown): value is VinDayValuation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    row.schemaVersion === VIN_DAY_VALUATION_SCHEMA &&
    typeof row.vin === "string" &&
    row.vin.length === 17 &&
    typeof row.model === "string" &&
    typeof row.utcDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.utcDate) &&
    typeof row.zip === "string" &&
    (row.radiusMiles === null || typeof row.radiusMiles === "number") &&
    typeof row.askUsd === "number" &&
    typeof row.fairValueUsd === "number" &&
    Number.isFinite(row.fairValueUsd) &&
    row.fairValueUsd > 0 &&
    (row.fairLowUsd === null || typeof row.fairLowUsd === "number") &&
    (row.fairHighUsd === null || typeof row.fairHighUsd === "number") &&
    typeof row.sampleSize === "number" &&
    Number.isFinite(row.sampleSize) &&
    row.sampleSize >= 3 &&
    (row.label === "Good price" ||
      row.label === "Fair price" ||
      row.label === "High price" ||
      row.label === "Good price (ranking provisional)" ||
      row.label === "Fair price (ranking provisional)" ||
      row.label === "High price (ranking provisional)" ||
      row.label === "Below a rough estimate" ||
      row.label === "Near a rough estimate" ||
      row.label === "Above a rough estimate") &&
    (row.tone === "good" || row.tone === "fair" || row.tone === "high") &&
    typeof row.deltaUsd === "number" &&
    typeof row.deltaLabel === "string" &&
    typeof row.comparisonSentence === "string" &&
    typeof row.methodNote === "string" &&
    (row.source === "find" || row.source === "check_vin" || row.source === "check_listing") &&
    typeof row.recordedAt === "string" &&
    (row.comps === undefined || (Array.isArray(row.comps) && row.comps.every((c) => c && typeof c === "object" && typeof (c as { vin?: unknown }).vin === "string")))
  );
}

export function poolScopePhrase(zip: string, radiusMiles: number | null): string {
  // Radius unset = nationwide pool. Never say "near {zip}" for a dealer-only ZIP
  // that leaked in when the buyer searched without a radius.
  if (zip !== "none" && radiusMiles != null) {
    return `within ${radiusMiles} mi of ${zip}`;
  }
  return "nationwide";
}

export function buildComparisonSentence(input: {
  sampleSize: number;
  model: string;
  zip: string;
  radiusMiles: number | null;
}): string {
  const model = input.model.trim() || "car";
  const scope = poolScopePhrase(input.zip, input.radiusMiles);
  return `Compared with ${input.sampleSize} similar ${model} listings ${scope}.`;
}

export function toneAndLabelFromAsk(
  askUsd: number,
  fairValueUsd: number,
): { label: "Good price" | "Fair price" | "High price"; tone: "good" | "fair" | "high"; deltaUsd: number } {
  const gap = priceGap(askUsd, fairValueUsd);
  const verdict = gap == null ? "fair" : verdictFromPriceGap(gap);
  const label: "Good price" | "Fair price" | "High price" =
    verdict === "good_deal" ? "Good price" : verdict === "fair" ? "Fair price" : "High price";
  const tone: "good" | "fair" | "high" =
    verdict === "good_deal" ? "good" : verdict === "fair" ? "fair" : "high";
  return { label, tone, deltaUsd: roundDollars(askUsd - fairValueUsd) };
}

export function deltaLabelFromAsk(input: {
  askUsd: number;
  fairValueUsd: number;
  sampleSize: number;
  model: string;
  zip: string;
  radiusMiles: number | null;
}): string {
  const { deltaUsd } = toneAndLabelFromAsk(input.askUsd, input.fairValueUsd);
  const peers = `similar ${input.model.trim() || "car"} listings ${poolScopePhrase(input.zip, input.radiusMiles)}`;
  const basis = buyerSampleBasis(input.sampleSize, peers);
  const fair = formatUsd(input.fairValueUsd);
  if (deltaUsd === 0) return `At the fair value of ${fair}, ${basis}`;
  if (deltaUsd < 0) return `${formatUsd(Math.abs(deltaUsd))} below the fair value of ${fair}, ${basis}`;
  return `${formatUsd(deltaUsd)} above the fair value of ${fair}, ${basis}`;
}

/**
 * Same stored fair value / sample / pool — recompute only tone + delta for a new ask.
 * Never recomputes the comps pool.
 */
export function applyAskToValuation(stored: VinDayValuation, askUsd: number): VinDayValuation {
  if (!(askUsd > 0) || !Number.isFinite(askUsd)) return stored;
  if (Math.round(askUsd) === Math.round(stored.askUsd)) return stored;
  const { label: plain, tone, deltaUsd } = toneAndLabelFromAsk(askUsd, stored.fairValueUsd);
  // A rough value stays worded as rough for a new ask (live Find 22).
  const rough = / rough estimate$/.test(stored.label);
  const label: VinDayValuation["label"] = rough
    ? tone === "good"
      ? "Below a rough estimate"
      : tone === "fair"
        ? "Near a rough estimate"
        : "Above a rough estimate"
    : plain;
  return {
    ...stored,
    askUsd: Math.round(askUsd),
    label,
    tone,
    deltaUsd,
    deltaLabel: deltaLabelFromAsk({
      askUsd,
      fairValueUsd: stored.fairValueUsd,
      sampleSize: stored.sampleSize,
      model: stored.model,
      zip: stored.zip,
      radiusMiles: stored.radiusMiles,
    }),
  };
}

export function valuationReuseNote(snap: VinDayValuation): string {
  const who =
    snap.source === "find" ? "an earlier search" : snap.source === "check_vin" ? "a VIN check" : "a listing check";
  const scope = poolScopePhrase(snap.zip, snap.radiusMiles);
  const where =
    snap.radiusMiles != null && snap.zip !== "none" ? `${snap.radiusMiles} miles of ${snap.zip}` : scope;
  return `This price comparison uses the fair value already saved from ${who} at ${recordedAtLabel(snap.recordedAt)} ($${snap.fairValueUsd.toLocaleString("en-US")} from ${snap.sampleSize} similar cars within ${where}).`;
}

export function buildVinDayValuation(input: {
  vin: string;
  model?: string | null;
  zip: string | null | undefined;
  radiusMiles: number | null | undefined;
  askUsd: number;
  fairValueUsd: number;
  fairLowUsd?: number | null;
  fairHighUsd?: number | null;
  sampleSize: number;
  label: Exclude<PriceLabel, "Not enough similar cars">;
  tone: Exclude<PriceTone, "unknown">;
  deltaUsd: number;
  deltaLabel: string;
  comparisonSentence: string;
  methodNote: string;
  source: VinDayValuationSource;
  now?: Date;
  comps?: Listing[];
}): VinDayValuation | null {
  const vin = input.vin.trim().toUpperCase();
  if (vin.length !== 17) return null;
  if (!(input.fairValueUsd > 0) || !(input.sampleSize >= 3) || !(input.askUsd > 0)) return null;
  if (input.tone === "unknown" as PriceTone) return null;
  const now = input.now ?? new Date();
  const zip = normalizeValuationZip(input.zip);
  const radiusMiles = normalizeValuationRadius(input.radiusMiles);
  return {
    schemaVersion: VIN_DAY_VALUATION_SCHEMA,
    vin,
    model: (input.model ?? "car").trim() || "car",
    utcDate: utcDateKey(now),
    zip,
    radiusMiles,
    askUsd: Math.round(input.askUsd),
    fairValueUsd: Math.round(input.fairValueUsd),
    fairLowUsd: input.fairLowUsd != null ? Math.round(input.fairLowUsd) : null,
    fairHighUsd: input.fairHighUsd != null ? Math.round(input.fairHighUsd) : null,
    sampleSize: Math.round(input.sampleSize),
    label: input.label,
    tone: input.tone,
    deltaUsd: Math.round(input.deltaUsd),
    deltaLabel: input.deltaLabel.trim(),
    comparisonSentence: input.comparisonSentence.trim(),
    methodNote: input.methodNote.trim() || "Adjusted similar listing asks",
    source: input.source,
    recordedAt: now.toISOString(),
    ...(input.comps && input.comps.length > 0 ? { comps: input.comps } : {}),
  };
}
