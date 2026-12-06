import { formatUsd } from "./format";
import { buyerSampleBasis, buyerScopePhrase, listingFeedHistoryNotes } from "./market-comps";
import { evaluateListingPrice, NOT_ENOUGH_SIMILAR_CARS, type PriceLabel, type PriceTone } from "./price-evaluation";
import { comparisonIsRough } from "./price-risk";
import type { Listing, Mode } from "./types";

export type PriceBadge = {
  label: PriceLabel;
  tone: PriceTone;
  /** Asking minus the shared fair value. Negative means below fair value. */
  deltaUsd: number | null;
  deltaLabel: string | null;
  fairValueUsd: number | null;
  /** Adjusted similar listings used. */
  sampleSize: number | null;
  /** How peers were scoped — plain buyer language. */
  sampleNote: string | null;
  /**
   * The similar listings the fair value was computed from, compact, kept for audit (live Find 22: the comps behind
   * a $21,800 Civic value were not saved, so the value could not be rechecked later).
   */
  compsUsed?: Array<{ vin: string | null; year: number; trim: string | null; miles: number; askingUsd: number; adjustedUsd: number }>;
  /** Same-model listings left out as a different configuration, by what differed. */
  compsLeftOut?: Record<string, number>;
};

export const PRICE_RATING_HOW =
  "We compare the asking price with other listings of the same model already in this search, a few years apart. Each asking price is lined up for miles, year, and listing history. The middle of those prices is the comparison. Find cards, ranking, the offer, the report, Compare, Deal Radar, and alerts use that same comparison. Fewer than 3 similar cars, or prices that are too far apart, is labeled “Not enough similar cars.” These are asking prices, not prices cars actually sold for.";

function withFeedHistoryNote(base: string | null, subject: Listing): string | null {
  const flags = listingFeedHistoryNotes(subject);
  if (flags.length === 0) return base;
  const flagBit = flags.join(" · ");
  return base && base.trim() ? `${base} · ${flagBit}` : flagBit;
}

/**
 * When ranking held price neutral for fairness, do not leave a plain GOOD PRICE
 * card next to “Not scored for fairness”. Qualify or drop the rating label.
 */
export function qualifyPriceBadgeForProvisionalRanking(badge: PriceBadge): PriceBadge {
  if (badge.tone === "unknown" || badge.fairValueUsd == null) return badge;
  const qualifiedLabel: PriceLabel =
    badge.label === "Good price"
      ? "Good price (ranking provisional)"
      : badge.label === "Fair price"
        ? "Fair price (ranking provisional)"
        : badge.label === "High price"
          ? "High price (ranking provisional)"
          : badge.label;
  const noteBit =
    "Ranking held asking-price comparison neutral across the shortlist — this card figure is informational only.";
  return {
    ...badge,
    label: qualifiedLabel,
    sampleNote: badge.sampleNote ? `${badge.sampleNote} ${noteBit}` : noteBit,
  };
}

export function priceBadge(
  subject: Listing,
  pool: Listing[],
  options?: {
    mode?: Mode;
    decodedTrim?: string | null;
    /** When true, qualify Good/Fair/High so it cannot contradict ranking neutrality. */
    rankingPriceProvisional?: boolean;
  },
): PriceBadge {
  const evaluation = evaluateListingPrice(subject, pool, options);
  if (!evaluation.priced || evaluation.fairValueUsd == null || evaluation.deltaUsd == null) {
    const prefix = `${NOT_ENOUGH_SIMILAR_CARS}. `;
    const detail = evaluation.methodNote.startsWith(prefix)
      ? evaluation.methodNote.slice(prefix.length)
      : evaluation.methodNote;
    return {
      label: NOT_ENOUGH_SIMILAR_CARS,
      tone: "unknown",
      deltaUsd: null,
      deltaLabel: null,
      fairValueUsd: null,
      sampleSize: evaluation.sampleSize > 0 ? evaluation.sampleSize : null,
      sampleNote: withFeedHistoryNote(detail, subject),
    };
  }
  // deltaLabel already states the sample size ("based on N similar … listings").
  const lead = null;
  const rough =
    comparisonIsRough(evaluation.sampleSize) && evaluation.fairLowUsd != null && evaluation.fairHighUsd != null
      ? `Only ${evaluation.sampleSize} similar cars, so treat this as a rough range of ${formatUsd(evaluation.fairLowUsd)} to ${formatUsd(evaluation.fairHighUsd)}.`
      : null;
  const sampleNote = withFeedHistoryNote(
    [lead, evaluation.methodNote, rough, evaluation.priceRisk?.text]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join(" "),
    subject,
  );
  const peers = buyerScopePhrase("adjusted-similar", subject);
  const basis = buyerSampleBasis(evaluation.sampleSize, peers);
  const fair = evaluation.set.trimUncertain ? `${formatUsd(evaluation.fairValueUsd)} (rough)` : formatUsd(evaluation.fairValueUsd);
  const deltaUsd = evaluation.deltaUsd;
  const deltaLabel =
    deltaUsd === 0
      ? `At the fair value of ${fair}, ${basis}`
      : deltaUsd < 0
        ? `${formatUsd(Math.abs(deltaUsd))} below the fair value of ${fair}, ${basis}`
        : `${formatUsd(deltaUsd)} above the fair value of ${fair}, ${basis}`;
  const badge: PriceBadge = {
    label: evaluation.label,
    tone: evaluation.tone,
    deltaUsd,
    deltaLabel,
    fairValueUsd: evaluation.fairValueUsd,
    sampleSize: evaluation.sampleSize,
    sampleNote,
    compsUsed: evaluation.set.cars.slice(0, 12).map((c) => ({
      vin: c.vin,
      year: c.year,
      trim: c.trim,
      miles: c.miles,
      askingUsd: c.askingUsd,
      adjustedUsd: c.adjustedUsd,
    })),
    ...(evaluation.set.leftOut && Object.keys(evaluation.set.leftOut).length ? { compsLeftOut: evaluation.set.leftOut } : {}),
  };
  return options?.rankingPriceProvisional ? qualifyPriceBadgeForProvisionalRanking(badge) : badge;
}

/**
 * The price line as plain arithmetic: how far the ask is from the computed fair value, in dollars and percent.
 * "Good / Fair / High price" is a judgment drawn by fixed code thresholds, so the card states the numbers and leaves the
 * judging to the review graph (live Resale/Find: "Fair price" printed beside "$833 above fair value"). Badges with no
 * fair value, and the data-error flag for a suspiciously low ask, keep their own label.
 */
export function priceBadgeHeadline(badge: Pick<PriceBadge, "label" | "tone" | "deltaUsd" | "fairValueUsd" | "sampleSize">): {
  strong: string;
  detail: string | null;
} {
  const { deltaUsd, fairValueUsd } = badge;
  if (badge.tone === "unknown" || deltaUsd == null || fairValueUsd == null || !(fairValueUsd > 0)) {
    return { strong: badge.label, detail: null };
  }
  const pct = Math.round((deltaUsd / fairValueUsd) * 100);
  const sign = pct > 0 ? `+${pct}%` : `${pct}%`;
  const strong =
    deltaUsd === 0
      ? "At fair value"
      : `${formatUsd(Math.abs(deltaUsd))} ${deltaUsd < 0 ? "below" : "above"} fair value (${sign})`;
  const n = badge.sampleSize;
  // A comparison whose trim could not be lined up says so (the label was "... a rough estimate").
  const rough = /rough estimate/i.test(badge.label) ? " (rough: a similar car's trim could not be lined up)" : "";
  return { strong, detail: `Fair value ${formatUsd(fairValueUsd)}${rough}${n != null ? `, from ${n} similar ${n === 1 ? "listing" : "listings"}` : ""}.` };
}
