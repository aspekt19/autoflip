/**
 * One computed outcome per car for the price comparison and (in Resale) the profit target.
 *
 * Every line the shopper sees about comps, fair value or the target is built from these objects: the card, the
 * per-car "Sources" status, the decision trail's "Market comps" line and the text the review graph is given. A
 * separate template that counts something else (the old trail line counted only the cars a top-up re-priced)
 * can no longer disagree with the card, because there is only one place that reads the numbers.
 *
 * Pure: no I/O, no model, no per-make or per-model rules.
 */
import { formatUsd } from "./format";

/** Similar listings needed before a value is published (same floor as the estimator). */
export const MIN_SIMILAR_FOR_VALUE = 3;

export type ComparisonState =
  /** A value was computed from at least MIN_SIMILAR_FOR_VALUE similar listings. */
  | "valued"
  /** Some similar listings, but fewer than needed. */
  | "too_few"
  /** Enough listings, but their adjusted prices were too far apart to give one value. */
  | "too_spread"
  /** No similar listing at all. */
  | "none"
  /** No comparison was run for this car. */
  | "not_run";

export type ComparisonOutcome = { state: ComparisonState; compCount: number | null; sentence: string };

export function comparisonOutcome(input: { compCount: number | null | undefined; valued: boolean } | null | undefined): ComparisonOutcome {
  if (!input) return { state: "not_run", compCount: null, sentence: "No price comparison was run for this car." };
  const n = input.compCount != null && Number.isFinite(input.compCount) ? Math.max(0, Math.round(input.compCount)) : null;
  if (input.valued) return { state: "valued", compCount: n, sentence: `Compared with ${n ?? "some"} similar listing${n === 1 ? "" : "s"}.` };
  if (!n) return { state: "none", compCount: 0, sentence: "No similar listings were found, so there is no value." };
  if (n < MIN_SIMILAR_FOR_VALUE) {
    return {
      state: "too_few",
      compCount: n,
      sentence: `Only ${n} similar listing${n === 1 ? "" : "s"} (${MIN_SIMILAR_FOR_VALUE} are needed), so there is no value.`,
    };
  }
  return { state: "too_spread", compCount: n, sentence: `${n} similar listings, but their adjusted prices are too far apart to give one value.` };
}

/** "3 of 5 cars …" for the trail, counted over exactly the cars given (the cars shown). */
export function comparisonSummary(outcomes: readonly ComparisonOutcome[], noun = "car"): string {
  const total = outcomes.length;
  if (total === 0) return `No ${noun}s to compare.`;
  const count = (s: ComparisonState) => outcomes.filter((o) => o.state === s).length;
  const valued = count("valued");
  const parts = [`${valued} of ${total} ${noun}${total === 1 ? "" : "s"} shown ${valued === 1 ? "has" : "have"} a value from similar listings`];
  const tooFew = count("too_few");
  const spread = count("too_spread");
  const none = count("none") + count("not_run");
  const rest = [
    tooFew ? `${tooFew} with too few similar listings` : null,
    spread ? `${spread} with prices too far apart` : null,
    none ? `${none} with no similar listings` : null,
  ].filter(Boolean);
  return `${parts[0]}${rest.length ? `; ${rest.join(", ")}` : ""}.`;
}

export type TargetState =
  /** Even the low profit estimate reaches the target. */
  | "clears"
  /** The middle estimate reaches it, the low one does not. */
  | "clears_mid_only"
  /** The middle estimate is under the target. */
  | "misses"
  /** No profit could be calculated. */
  | "unknown"
  /** No target was set; break-even is the bar. */
  | "no_target";

export type TargetOutcome = { state: TargetState; targetUsd: number | null; sentence: string };

/**
 * Whether a flip reaches the shopper's profit target, from the published profit range only. Plain words, no
 * hedging: the low end and the middle are both named when they disagree.
 */
export function targetOutcome(input: {
  profitLowUsd: number | null | undefined;
  profitMidUsd: number | null | undefined;
  targetProfitUsd: number | null | undefined;
}): TargetOutcome {
  const target = input.targetProfitUsd != null && Number.isFinite(input.targetProfitUsd) && input.targetProfitUsd > 0 ? input.targetProfitUsd : null;
  const mid = input.profitMidUsd != null && Number.isFinite(input.profitMidUsd) ? input.profitMidUsd : null;
  const low = input.profitLowUsd != null && Number.isFinite(input.profitLowUsd) ? input.profitLowUsd : null;
  const bar = target ?? 0;
  const goal = target != null ? `your ${formatUsd(target)} profit target` : "break-even";
  if (mid == null) return { state: "unknown", targetUsd: target, sentence: `Unknown whether this reaches ${goal}: the profit could not be calculated.` };
  if (target == null) {
    return mid > 0
      ? { state: "no_target", targetUsd: null, sentence: `No profit target set; the middle estimate is ${formatUsd(mid)} after costs.` }
      : { state: "misses", targetUsd: null, sentence: `Does not break even: the middle estimate is ${formatUsd(mid)} after costs.` };
  }
  if (mid < bar) return { state: "misses", targetUsd: target, sentence: `Misses ${goal}: the middle estimate is ${formatUsd(mid)}.` };
  if (low != null && low >= bar) return { state: "clears", targetUsd: target, sentence: `Clears ${goal} even at the low estimate (${formatUsd(low)}).` };
  return {
    state: "clears_mid_only",
    targetUsd: target,
    sentence: `Clears ${goal} at the middle estimate (${formatUsd(mid)}) but not at the low estimate (${low != null ? formatUsd(low) : "unknown"}).`,
  };
}
