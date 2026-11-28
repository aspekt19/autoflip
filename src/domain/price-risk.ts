/**
 * Too-good-to-be-true pricing and unreliable price comparisons.
 *
 * One rule for Find chat, /api/find/decide, MCP, Radar and the cards.
 * Code never replaces a price; it names the risk, caps the action and lowers trust in the comparison.
 *
 * Why 60%: dealers negotiate 5–15% off asking prices and real market spread among similar cars is
 * roughly ±25%. An ask 40% or more below the comparison is almost never a normal discount. The
 * recorded Dallas feed shows what it is: a 2015 Corolla at $2,495 and a 2015 Accord at $2,495 from
 * a buy-here-pay-here lot (the figure is the down payment), 22% of the $11,556 comparison. The same
 * rule is the shared `ASSUMPTIONS.suspiciousPriceRatio`.
 */
import { ASSUMPTIONS } from "./assumptions";

/** Ask below this fraction of the comparison value is a named risk. */
export const TOO_GOOD_PRICE_RATIO = ASSUMPTIONS.suspiciousPriceRatio;
/** A comparison from fewer similar cars than this is rough: show a range, do not lean on it. */
export const THIN_COMPARISON_BELOW = 5;

export type PriceRisk = {
  /**
   * too_good: far below the comparison. too_good_for_year: no comparison, implausibly low for a near-new car.
   * resale_gap: a flip's expected resale is far above the ask while the evidence is asking prices only.
   */
  kind: "too_good" | "too_good_for_year" | "resale_gap";
  /** Ask as a fraction of the comparison value (0.22 = 22%). */
  fractionOfFair: number;
  /** Plain-language risk for the card and the evidence sent to the graph. */
  text: string;
};

function usd(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

/**
 * Lowest believable ask for a near-new car when there is nothing to compare it with.
 * Conservative: a one-year-old car under $11,000 or a two-to-three-year-old car under $7,000
 * is almost never a real full price (the check-8 Dallas feed had a 2026 Silverado 1500 with
 * 1,705 miles at $9,672; real 2025–2026 compact sedans in the same feed asked $13,995–$14,750).
 */
export function nearNewPriceFloorUsd(year: number | null | undefined, nowYear: number): number | null {
  if (year == null || !Number.isFinite(year)) return null;
  const age = nowYear - year;
  if (age <= 1) return 11_000;
  if (age <= 3) return 7_000;
  return null;
}

function yearBasedRisk(input: {
  priceUsd: number;
  year?: number | null;
  miles?: number | null;
  nowYear?: number;
}): PriceRisk | null {
  const nowYear = input.nowYear ?? new Date().getFullYear();
  const floor = nearNewPriceFloorUsd(input.year, nowYear);
  if (floor == null || input.priceUsd >= floor) return null;
  const miles =
    input.miles != null && Number.isFinite(input.miles)
      ? ` with ${Math.round(input.miles).toLocaleString("en-US")} miles`
      : "";
  return {
    kind: "too_good_for_year",
    fractionOfFair: input.priceUsd / floor,
    text:
      `The ask of ${usd(input.priceUsd)} is unusually low for a ${input.year} car${miles}, and there were no similar cars to compare it with. ` +
      `Possible reasons: a salvage or rebuilt title, a down-payment figure instead of the full price, or a bait listing. Confirm the title, the VIN and the total price first.`,
  };
}

export function priceRiskFor(input: {
  priceUsd?: number | null;
  fairValueUsd?: number | null;
  compCount?: number | null;
  /** Used only when there is no comparison value: a near-new car with an implausibly low ask. */
  year?: number | null;
  miles?: number | null;
  nowYear?: number;
}): PriceRisk | null {
  const { priceUsd: price, fairValueUsd: fair } = input;
  if (price == null || !Number.isFinite(price) || price <= 0) return null;
  if (fair == null || !Number.isFinite(fair) || fair <= 0) {
    return yearBasedRisk({ priceUsd: price, year: input.year, miles: input.miles, nowYear: input.nowYear });
  }
  if (price >= fair * TOO_GOOD_PRICE_RATIO) return null;
  const pct = Math.round((price / fair) * 100);
  const comps =
    input.compCount != null && input.compCount > 0 && input.compCount < THIN_COMPARISON_BELOW
      ? ` The comparison uses only ${input.compCount} similar car${input.compCount === 1 ? "" : "s"}, so it is rough.`
      : "";
  return {
    kind: "too_good",
    fractionOfFair: price / fair,
    text:
      `The ask of ${usd(price)} is only ${pct}% of the ${usd(fair)} comparison. Possible reasons: a salvage or rebuilt title, ` +
      `a down-payment figure instead of the full price, or a bait listing. Confirm the title, the VIN and the total price first.${comps}`,
  };
}

/** True when a published price comparison is too weak to badge as a good price. */
export function comparisonIsRough(compCount: number | null | undefined): boolean {
  return compCount != null && compCount < THIN_COMPARISON_BELOW;
}

/**
 * A flip whose expected resale is this far above the ask (ask below 75% of resale, i.e. resale 33%+ above
 * the ask) is not a normal dealer margin. Real lot-to-lot spread for the same car is roughly ±25%.
 */
export const RESALE_GAP_RATIO = 0.75;
/** Model years this new count as near-new for the resale-gap guard. */
export const RESALE_NEAR_NEW_MAX_AGE_YEARS = 3;

/**
 * Plausibility guard for a published resale value (Resale flips only).
 *
 * The resale value comes from asking prices of similar listings, never from this car's history.
 * When a near-new car (or any car compared with fewer than 5 similar listings) asks far less than
 * that value, the gap is the risk: other same-year cars do not sell this cheap without a reason
 * (a reported accident, a branded title, a price that is not the full price). The check-9 Dallas
 * run published a 2026 Elantra with 6,302 miles and 1 reported accident at a $14,100 ask against a
 * $22,476 resale from 20 same-year listings: $6,220 "profit" that the asking prices cannot support.
 */
export function resaleGapRisk(input: {
  askingUsd?: number | null;
  resaleMidUsd?: number | null;
  compCount?: number | null;
  year?: number | null;
  miles?: number | null;
  accidentCount?: number | null;
  askingPriceKind?: string | null;
  nowYear?: number;
}): PriceRisk | null {
  const ask = input.askingUsd;
  const resale = input.resaleMidUsd;
  if (ask == null || !Number.isFinite(ask) || ask <= 0) return null;
  if (resale == null || !Number.isFinite(resale) || resale <= 0) return null;
  if (ask >= resale * RESALE_GAP_RATIO) return null;
  const nowYear = input.nowYear ?? new Date().getFullYear();
  const age = input.year != null && Number.isFinite(input.year) ? nowYear - input.year : null;
  const nearNew = age != null && age <= RESALE_NEAR_NEW_MAX_AGE_YEARS;
  const comps = input.compCount != null && Number.isFinite(input.compCount) ? input.compCount : 0;
  const thin = comps < THIN_COMPARISON_BELOW;
  if (!nearNew && !thin) return null;
  const abovePct = Math.round((resale / ask - 1) * 100);
  const miles =
    input.miles != null && Number.isFinite(input.miles)
      ? ` with ${Math.round(input.miles).toLocaleString("en-US")} miles`
      : "";
  const car = input.year != null ? `a ${input.year} car${miles}` : `this car${miles}`;
  const evidence =
    comps > 0
      ? `the only evidence is the asking prices of ${comps} similar listing${comps === 1 ? "" : "s"}`
      : "there is no sold-price evidence";
  const reasons: string[] = [];
  if (input.accidentCount != null && input.accidentCount > 0) {
    reasons.push(`the listing reports ${input.accidentCount} accident${input.accidentCount === 1 ? "" : "s"}`);
  }
  if (input.askingPriceKind && input.askingPriceKind !== "purchase_ask") {
    reasons.push("the listing does not confirm the ask is the full price");
  }
  reasons.push("the title may be branded (rebuilt or salvage)");
  return {
    kind: "resale_gap",
    fractionOfFair: ask / resale,
    text:
      `The expected resale of ${usd(resale)} is ${abovePct}% above the ${usd(ask)} ask for ${car}, and ${evidence}. ` +
      `Similar cars rarely sell this far below the others without a reason: ${reasons.join("; ")}. ` +
      `Treat the profit as unverified until the title, the accident history and the full price are confirmed.`,
  };
}
