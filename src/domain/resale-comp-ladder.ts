/**
 * Resale comparison widening ladder.
 *
 * A flip's resale value comes from the same estimator as every other price (evaluateListingPrice). What
 * differs is WHICH listings it is given. Handing it every same-model car in a three-year window mixes trims,
 * mileages and distances, and on real Dallas data that mix made the middle half of the adjusted prices more
 * than 25% wide, so a 10-listing set was refused ("too far apart") while a tight set would have priced.
 *
 * So the match starts tight and widens one constraint at a time, in this order, and stops at the first step
 * that prices the car from at least {@link LADDER_MIN_COMPS} listings:
 *   0 exact    ±1 model year, similar mileage, same trim family, inside the watch radius
 *   1 years    ±2 model years
 *   2 mileage  any mileage (the estimator still adjusts for it)
 *   3 trim     any trim (the estimator still adjusts for the tier)
 *   4 radius   every listing fetched, out to the widened comps radius, ±3 model years
 * The step used is recorded on the row. A wider step lowers confidence (see {@link ladderConfidenceCap}); the
 * radius step can never reach Medium, so it can be shown as a candidate but is never an alert.
 *
 * Never invented: an ask far below the comparison ("bait") is not a comparable, a salvage or flood car is not,
 * and when no step reaches {@link LADDER_MIN_COMPS} the widest priced set (3 or 4 listings, Low confidence, as
 * before) is used; with fewer than 3 the value stays unknown.
 */
import { ASSUMPTIONS } from "./assumptions";
import { milesNearSubject, GENERATION_YEAR_WINDOW } from "./adjusted-comparables";
import { rankFlipCandidates, type FlipEstimate, type FlipRankOptions } from "./flip-rank";
import { knownSalvageOrFlood } from "./resale-sanity";
import { median } from "./stats";
import { normalizeTrimName, trimTier } from "./trim-tiers";
import type { Listing } from "./types";

/** A known profit needs this many similar listings (fewer is a Low-confidence figure that is never an alert). */
export const LADDER_MIN_COMPS = 5;

export type LadderStepId = "exact" | "years" | "mileage" | "trim" | "radius";

export type LadderStep = {
  id: LadderStepId;
  index: number;
  /** Model years either side of the subject. */
  yearSpan: number;
  sameTrimFamily: boolean;
  nearMilesOnly: boolean;
  insideWatchRadius: boolean;
  /** Short buyer-facing phrase for what this step matched on. */
  label: string;
};

export const COMP_LADDER: readonly LadderStep[] = [
  { id: "exact", index: 0, yearSpan: 1, sameTrimFamily: true, nearMilesOnly: true, insideWatchRadius: true, label: "same trim family, within 1 model year, similar mileage, inside your radius" },
  { id: "years", index: 1, yearSpan: 2, sameTrimFamily: true, nearMilesOnly: true, insideWatchRadius: true, label: "same trim family, within 2 model years, similar mileage, inside your radius" },
  { id: "mileage", index: 2, yearSpan: 2, sameTrimFamily: true, nearMilesOnly: false, insideWatchRadius: true, label: "same trim family, within 2 model years, any mileage (adjusted), inside your radius" },
  { id: "trim", index: 3, yearSpan: 2, sameTrimFamily: false, nearMilesOnly: false, insideWatchRadius: true, label: "any trim (adjusted), within 2 model years, any mileage (adjusted), inside your radius" },
  { id: "radius", index: 4, yearSpan: GENERATION_YEAR_WINDOW, sameTrimFamily: false, nearMilesOnly: false, insideWatchRadius: false, label: "any trim, within 3 model years, any mileage, beyond your radius" },
] as const;

export type CompMatch = {
  step: LadderStepId;
  stepIndex: number;
  /** How many similar listings the estimator used. */
  comps: number;
  label: string;
  /** One plain sentence for the card, the journal and the alert. */
  note: string;
  /** Highest confidence this match can support. */
  confidenceCap: "High" | "Medium" | "Low";
  /** Bait asks left out of the comparison. */
  baitExcluded: number;
};

export type LadderEstimate = { estimate: FlipEstimate; match: CompMatch | null };

/** Highest confidence a match can support: widening never raises it. */
export function ladderConfidenceCap(step: LadderStepId): "High" | "Medium" | "Low" {
  if (step === "exact" || step === "years") return "High";
  if (step === "mileage" || step === "trim") return "Medium";
  return "Low";
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Trim family: the tier when the name maps to one, else the normalized name; blank trims share one family. */
export function trimFamilyKey(listing: Pick<Listing, "make" | "model" | "trim">): string {
  const hit = trimTier(listing.make, listing.model, listing.trim);
  if (hit) return `tier:${hit.tier}`;
  const name = normalizeTrimName(listing.trim);
  return name ? `name:${name}` : "blank";
}

/**
 * Listings that may NOT be a comparable: another make/model is out of scope elsewhere; here, an ask below
 * the shared suspicious-price share of the group's own median is bait, a down-payment figure or salvage.
 * A group of fewer than {@link LADDER_MIN_COMPS} cannot say what is normal, so nothing is dropped from it.
 */
export function baitVins(rows: readonly Listing[]): Set<string> {
  const groups = new Map<string, Listing[]>();
  for (const row of rows) {
    if (!(typeof row.priceUsd === "number" && row.priceUsd > 0)) continue;
    const key = `${row.make.trim().toLowerCase()}|${row.model.trim().toLowerCase()}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const bait = new Set<string>();
  for (const list of groups.values()) {
    if (list.length < LADDER_MIN_COMPS) continue;
    const mid = median(list.map((row) => row.priceUsd as number));
    if (mid == null) continue;
    for (const row of list) {
      if ((row.priceUsd as number) < mid * ASSUMPTIONS.suspiciousPriceRatio && row.vin) bait.add(row.vin.trim().toUpperCase());
    }
  }
  return bait;
}

function stepComps(
  subject: Listing,
  step: LadderStep,
  pool: readonly Listing[],
  bait: ReadonlySet<string>,
  watchRadiusMi: number | null,
): Listing[] {
  const subjectVin = subject.vin?.trim().toUpperCase();
  const subjectFamily = trimFamilyKey(subject);
  return pool.filter((item) => {
    const vin = item.vin?.trim().toUpperCase();
    if (vin && vin === subjectVin) return false;
    if (vin && bait.has(vin)) return false;
    if (!sameName(item.make, subject.make) || !sameName(item.model, subject.model)) return false;
    if (!Number.isFinite(item.year) || Math.abs(item.year - subject.year) > step.yearSpan) return false;
    if (item.miles == null || !Number.isFinite(item.miles) || item.miles < 0) return false;
    if (!(typeof item.priceUsd === "number" && item.priceUsd > 0)) return false;
    if (knownSalvageOrFlood(item)) return false;
    if (step.nearMilesOnly && subject.miles != null && !milesNearSubject(subject.miles, item.miles)) return false;
    if (step.sameTrimFamily && trimFamilyKey(item) !== subjectFamily) return false;
    if (step.insideWatchRadius && watchRadiusMi != null && typeof item.distanceMiles === "number" && item.distanceMiles > watchRadiusMi) return false;
    return true;
  });
}

function matchNote(step: LadderStep, comps: number, baitExcluded: number): string {
  const bait = baitExcluded > 0 ? ` ${baitExcluded} listing${baitExcluded === 1 ? "" : "s"} priced far below the rest (bait or down-payment figures) ${baitExcluded === 1 ? "was" : "were"} left out.` : "";
  const wider = step.index === 0 ? "" : " The first, tighter matches did not give a usable price, so the comparison was widened.";
  return `Resale is the middle of ${comps} similar listings: ${step.label}.${wider}${bait}`;
}

/**
 * Price one subject against `pool` with the tightest step that works. `pool` is the scan plus fetched comps;
 * the subject may or may not be in it. Returns the estimator's own row for the subject (never a hand-made
 * number) and the match that backed it, or the unpriced row and `match: null`.
 */
export function estimateWithLadder(
  subject: Listing,
  pool: readonly Listing[],
  now: Date,
  options: FlipRankOptions & { watchRadiusMi?: number | null },
): LadderEstimate {
  const { watchRadiusMi = null, ...rank } = options;
  const bait = baitVins(pool.filter((row) => sameName(row.make, subject.make) && sameName(row.model, subject.model)));
  // The subject itself is judged against the comparison; it is never removed from it as bait.
  const subjectVin = subject.vin?.trim().toUpperCase();
  if (subjectVin) bait.delete(subjectVin);
  let fallback: LadderEstimate | null = null;
  let last: FlipEstimate | null = null;
  for (const step of COMP_LADDER) {
    const comps = stepComps(subject, step, pool, bait, watchRadiusMi);
    if (comps.length < ASSUMPTIONS.minComps) continue;
    const estimates = rankFlipCandidates([subject, ...comps], now, { ...rank, enforceSanity: false });
    const mine = estimates.find((row) => row.vin.toUpperCase() === subjectVin) ?? null;
    if (!mine) continue;
    last = mine;
    const priced = mine.resaleMidUsd != null && !mine.excluded;
    const baitExcluded = [...bait].filter((vin) => pool.some((row) => row.vin?.trim().toUpperCase() === vin)).length;
    const match: CompMatch = {
      step: step.id,
      stepIndex: step.index,
      comps: mine.compCount,
      label: step.label,
      note: matchNote(step, mine.compCount, baitExcluded),
      confidenceCap: ladderConfidenceCap(step.id),
      baitExcluded,
    };
    // A step that values the car (even when the ask is implausibly low) is the answer if it has enough listings.
    if (mine.resaleMidUsd != null && mine.compCount >= LADDER_MIN_COMPS) return { estimate: mine, match };
    if (priced || mine.resaleMidUsd != null) fallback = { estimate: mine, match };
  }
  if (fallback) return fallback;
  // Nothing priced: report the estimator's own "not enough similar cars" row from the widest pool.
  const widest = estimateUnpriced(subject, pool, now, rank, last);
  return { estimate: widest, match: null };
}

function estimateUnpriced(
  subject: Listing,
  pool: readonly Listing[],
  now: Date,
  rank: FlipRankOptions,
  last: FlipEstimate | null,
): FlipEstimate {
  if (last) return last;
  const subjectVin = subject.vin?.trim().toUpperCase();
  const all = rankFlipCandidates([subject, ...pool.filter((row) => row.vin?.trim().toUpperCase() !== subjectVin)], now, { ...rank, enforceSanity: false });
  return all.find((row) => row.vin.toUpperCase() === subjectVin) ?? all[0]!;
}
