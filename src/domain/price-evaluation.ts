/**
 * The only price evaluation.
 *
 * Fair value is the middle of adjusted similar listings (same make and model,
 * within a few model years, any trim). Mileage, model year, trim, and listing
 * history flags move each asking price toward this car. Find cards, ranking,
 * offers, reports, Compare, Deal Radar, scout, and alerts all call this.
 * When there are not enough similar cars, the result is "Not enough similar cars".
 * Nothing here falls back to a mileage-only or raw-median price.
 */
import { ASSUMPTIONS } from "./assumptions";
import {
  adjustComparableSet,
  comparableCarFromListing,
  GENERATION_YEAR_WINDOW,
  type AdjustedComparableSet,
  type ComparableCar,
} from "./adjusted-comparables";
import { priceGap, rankAgainstAdjusted } from "./comparables";
import { roundDollars } from "./stats";
import type { Listing, Mode, Verdict } from "./types";
import { verdictFromPriceGap } from "./verdict";
import { priceRiskFor, type PriceRisk } from "./price-risk";

export const NOT_ENOUGH_SIMILAR_CARS = "Not enough similar cars" as const;

export type PriceLabel =
  | "Good price"
  | "Fair price"
  | "High price"
  /** Ask far below the comparison: never badged as a good price (possible salvage, down payment or bait). */
  | "Unusually low price"
  /**
   * A fair value exists, but some similar listings' trims could not be lined up with this car's (live Find 22). The
   * wording says where the ask sits against a rough number; the tone is unchanged, and SERV judges how far to trust it.
   */
  | "Below a rough estimate"
  | "Near a rough estimate"
  | "Above a rough estimate"
  /** Ranking held price neutral — card figure must not read as a scored GOOD PRICE. */
  | "Good price (ranking provisional)"
  | "Fair price (ranking provisional)"
  | "High price (ranking provisional)"
  | typeof NOT_ENOUGH_SIMILAR_CARS;

export type PriceTone = "good" | "fair" | "high" | "unknown";

export type PriceEvaluation = {
  /** True only when a fair value and a Good / Fair / High label were published. */
  priced: boolean;
  label: PriceLabel;
  tone: PriceTone;
  /** Gap verdict before safety downgrades. insufficient_data when not priced. */
  priceVerdict: Verdict;
  fairValueUsd: number | null;
  fairLowUsd: number | null;
  fairHighUsd: number | null;
  priceGap: number | null;
  /** Asking minus fair value. Negative means below fair value. */
  deltaUsd: number | null;
  sampleSize: number;
  methodNote: string;
  /** Set when the ask is too far below the comparison to be a normal discount. */
  priceRisk?: PriceRisk | null;
  blockReason: AdjustedComparableSet["blockReason"];
  /** 0–1 rank of the asking price among adjusted similar listings. */
  percentile01: number | null;
  set: AdjustedComparableSet;
};

export function evaluateAdjustedPrice(input: {
  subject: ComparableCar;
  pool: readonly ComparableCar[];
  mode?: Mode;
  askingUsd?: number | null;
}): PriceEvaluation {
  const mode = input.mode ?? "personal";
  const set = adjustComparableSet({
    subject: input.subject,
    pool: input.pool,
    mode,
  });
  const asking =
    input.askingUsd !== undefined
      ? input.askingUsd
      : input.subject.priceUsd;
  const sampleSize = set.cars.length;
  const withheld = (methodNote: string, blockReason: AdjustedComparableSet["blockReason"]): PriceEvaluation => ({
    priced: false,
    label: NOT_ENOUGH_SIMILAR_CARS,
    tone: "unknown",
    priceVerdict: "insufficient_data",
    fairValueUsd: null,
    fairLowUsd: null,
    fairHighUsd: null,
    priceGap: null,
    deltaUsd: null,
    sampleSize,
    methodNote,
    blockReason,
    percentile01: null,
    set,
  });

  if (set.confidence === "not_available" || set.fairMidUsd == null || set.fairMidUsd <= 0) {
    return withheld(
      unpricedNote({
        model: input.subject.model,
        count: sampleSize,
        blockReason: set.blockReason ?? "count",
        milesNote: set.methodNote,
      }),
      set.blockReason ?? "count",
    );
  }
  if (asking == null || !Number.isFinite(asking) || asking <= 0) {
    return withheld("Asking price is missing, so this car is not price-rated.", set.blockReason);
  }
  const gap = priceGap(asking, set.fairMidUsd);
  if (gap === null) return withheld(NOT_ENOUGH_SIMILAR_CARS, set.blockReason ?? "count");
  const verdict = verdictFromPriceGap(gap);
  const priceRisk = priceRiskFor({ priceUsd: asking, fairValueUsd: set.fairMidUsd, compCount: sampleSize });
  // Comparability not established (a comparable's trim could not be lined up): the label says the number is rough
  // instead of claiming a good, fair or high price. A fact, not a decision: tone, ranking and Radar are unchanged, and
  // the review graph is told the value is rough and judges how far to trust it.
  const roughTrim = set.trimUncertain;
  const label: PriceLabel = priceRisk
    ? "Unusually low price"
    : roughTrim
      ? verdict === "good_deal"
        ? "Below a rough estimate"
        : verdict === "fair"
          ? "Near a rough estimate"
          : "Above a rough estimate"
      : verdict === "good_deal"
      ? "Good price"
      : verdict === "fair"
        ? "Fair price"
        : "High price";
  const tone: PriceTone = priceRisk
    ? "unknown"
    : verdict === "good_deal"
      ? "good"
      : verdict === "fair"
        ? "fair"
        : "high";
  const pct = rankAgainstAdjusted(
    asking,
    set.cars.map((car) => car.adjustedUsd),
  );
  return {
    priced: true,
    label,
    tone,
    priceVerdict: verdict,
    fairValueUsd: set.fairMidUsd,
    fairLowUsd: set.fairLowUsd,
    fairHighUsd: set.fairHighUsd,
    priceGap: gap,
    deltaUsd: roundDollars(asking - set.fairMidUsd),
    sampleSize,
    methodNote: set.methodNote,
    priceRisk,
    blockReason: null,
    percentile01: pct == null ? null : pct / 100,
    set,
  };
}

/** Buyer explanation when no fair value is published. No dollar figure. */
function unpricedNote(input: {
  model: string;
  count: number;
  blockReason: AdjustedComparableSet["blockReason"];
  milesNote: string;
}): string {
  const model = input.model.trim() || "car";
  if (input.blockReason === "miles") return input.milesNote;
  if (input.blockReason === "spread") {
    const noun = input.count === 1 ? "listing was" : "listings were";
    return `${input.count} similar ${model} ${noun} adjusted, but the adjusted prices are too far apart to estimate a fair value. No fair value is shown. These are asking prices, not sold prices.`;
  }
  if (input.count <= 0) {
    return `${NOT_ENOUGH_SIMILAR_CARS}. No similar ${model} listings with a price and mileage were within ${GENERATION_YEAR_WINDOW} model years. A price needs at least ${ASSUMPTIONS.minComps}.`;
  }
  const noun = input.count === 1 ? "listing" : "listings";
  return `${NOT_ENOUGH_SIMILAR_CARS}. Only ${input.count} similar ${model} ${noun} with a price and mileage within ${GENERATION_YEAR_WINDOW} model years. A price needs at least ${ASSUMPTIONS.minComps}.`;
}

export function evaluateListingPrice(
  subject: Listing,
  pool: readonly Listing[],
  options?: { mode?: Mode; decodedTrim?: string | null },
): PriceEvaluation {
  return evaluateAdjustedPrice({
    subject: comparableCarFromListing(subject, { decodedTrim: options?.decodedTrim ?? null }),
    pool: pool.map((item) =>
      comparableCarFromListing(item, {
        sourceLabel: item.source === "sample" ? "Labeled sample fixture" : "Auto.dev listing",
      }),
    ),
    mode: options?.mode,
    askingUsd: subject.priceUsd,
  });
}
