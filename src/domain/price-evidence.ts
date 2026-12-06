/**
 * The price evidence a Find report sends to its graph (fair value range, confidence, mileage against the comparison,
 * per-mile rate), computed from one evaluation of the pool. Check sends the same fields to C_CHECK.
 */
import { evaluateListingPrice } from "./price-evaluation";
import { expectedMiles } from "./odometer";
import { median } from "./stats";
import type { Listing } from "./types";

export type PriceEvidence = {
  fairRangeLowUsd: number | null;
  fairRangeHighUsd: number | null;
  fairConfidence: string | null;
  expectedMiles: number;
  medianCompMiles: number | null;
  perMileUsd: number | null;
  /** The fair value of this evaluation, so a caller can tell it is the one it publishes. */
  fairValueUsd: number | null;
};

export function priceEvidenceFromPool(
  subject: Listing,
  pool: readonly Listing[],
  options: { decodedTrim?: string | null; asOfYear: number },
): PriceEvidence {
  const evaluation = evaluateListingPrice(subject, pool, { decodedTrim: options.decodedTrim ?? null });
  const set = evaluation.set;
  const enough = evaluation.priced && set.fairMidUsd != null;
  return {
    fairRangeLowUsd: enough ? set.fairLowUsd : null,
    fairRangeHighUsd: enough ? set.fairHighUsd : null,
    fairConfidence: evaluation.priced ? set.confidence : null,
    expectedMiles: expectedMiles(subject.year, options.asOfYear),
    medianCompMiles: subject.miles === null ? null : median(set.cars.map((car) => car.miles)),
    perMileUsd: set.rates?.perMileUsd ?? null,
    fairValueUsd: enough ? set.fairMidUsd : null,
  };
}
