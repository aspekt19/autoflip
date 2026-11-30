/**
 * Confirmed-brief hard constraint: no accident / no salvage.
 * Code rejects a violating pick the same way it rejects a budget miss.
 * SERV repairs the pick or calls submit_nothing_fits. Missing history does not block.
 */
import type { ShopperBriefLimits } from "./brief-limits";

export const NO_ACCIDENT_ALTERNATIVE_TEXT = "does not meet your no-accident rule";
export const NO_TITLE_BRAND_ALTERNATIVE_TEXT = "does not meet your no-branded-title rule";

/** The two history limits, read only from the confirmed brief's structured limits (never from its words). */
export type HistoryLimits = Pick<ShopperBriefLimits, "excludeAccidents" | "excludeTitleBrands">;

export function historyLimitsFrom(limits: Partial<HistoryLimits> | null | undefined): HistoryLimits {
  return { excludeAccidents: limits?.excludeAccidents === true, excludeTitleBrands: limits?.excludeTitleBrands === true };
}

export type HistoryReading =
  | { kind: "violation"; detail: string }
  | { kind: "unverified" }
  | { kind: "clear" };

/**
 * Any source with accidentCount >= 1 or a stated title brand is a violation. All-unknown stays unverified.
 * A title brand here is already a model-tagged, quoted claim (see seller-claims.ts); this code reads no text.
 */
export function readAccidentHistory(input: {
  accidentCounts?: ReadonlyArray<number | null | undefined>;
  titleBrands?: ReadonlyArray<string | null | undefined>;
}): HistoryReading {
  const counts = input.accidentCounts ?? [];
  for (const count of counts) {
    if (typeof count === "number" && Number.isFinite(count) && count >= 1) {
      const n = Math.floor(count);
      return {
        kind: "violation",
        detail: n === 1 ? "accidentCount 1" : `accidentCount ${n}`,
      };
    }
  }
  for (const brand of input.titleBrands ?? []) {
    if (typeof brand !== "string" || !brand.trim()) continue;
    return { kind: "violation", detail: `title brand “${brand.trim()}”` };
  }
  const statedZero = counts.some((count) => count === 0);
  if (statedZero) return { kind: "clear" };
  return { kind: "unverified" };
}

/** Which confirmed history limit this car breaks, or null. A missing fact never breaks a limit. */
export function historyLimitBreach(input: {
  limits: HistoryLimits;
  accidentCounts?: ReadonlyArray<number | null | undefined>;
  titleBrands?: ReadonlyArray<string | null | undefined>;
}): { limit: "accident"; detail: string } | { limit: "title_brand"; detail: string } | null {
  if (input.limits.excludeAccidents) {
    const reading = readAccidentHistory({ accidentCounts: input.accidentCounts });
    if (reading.kind === "violation") return { limit: "accident", detail: reading.detail };
  }
  if (input.limits.excludeTitleBrands) {
    const reading = readAccidentHistory({ titleBrands: input.titleBrands });
    if (reading.kind === "violation") return { limit: "title_brand", detail: reading.detail };
  }
  return null;
}

export function accidentHardConstraintIssue(input: {
  limits: HistoryLimits;
  vin: string;
  field: string;
  accidentCounts?: ReadonlyArray<number | null | undefined>;
  titleBrands?: ReadonlyArray<string | null | undefined>;
}): { field: string; message: string } | null {
  const breach = historyLimitBreach(input);
  if (!breach) return null;
  const rule = breach.limit === "accident" ? "accidents" : "branded titles";
  const alt = breach.limit === "accident" ? NO_ACCIDENT_ALTERNATIVE_TEXT : NO_TITLE_BRAND_ALTERNATIVE_TEXT;
  const instead = breach.limit === "accident" ? "no reported accident" : "no title brand";
  return {
    field: input.field,
    message: `VIN ${input.vin} ${breach.detail} and the confirmed brief rules out ${rule}. This car ${alt}. Do not make it the primary pick. Choose a car with ${instead}, or call submit_nothing_fits and name ${input.vin} among the near misses.`,
  };
}

export function accidentHistoryBuyerLine(accidentCount: number | null | undefined): string | null {
  if (accidentCount == null) return "Accident history unverified";
  return null;
}

/** True when this car cannot be the primary pick under the run's confirmed history limits. */
export function carBreaksHistoryLimits(input: {
  limits: Partial<HistoryLimits> | null | undefined;
  accidentCount: number | null | undefined;
  titleBrand?: string | null;
}): boolean {
  return (
    historyLimitBreach({
      limits: historyLimitsFrom(input.limits),
      accidentCounts: [input.accidentCount],
      titleBrands: [input.titleBrand],
    }) != null
  );
}
