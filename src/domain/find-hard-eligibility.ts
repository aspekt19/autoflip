/**
 * One hard-constraint eligibility check for every path that produces cars
 * for the shopper or the Find decide graph (loop shortlist, pool top-up,
 * displayed alternatives, permitted keys).
 *
 * Missing facts never reject: unknown body, miles, price, or distance stays
 * eligible. A known mismatch against a confirmed hard limit does not.
 */
import { bodyStyleVerdict } from "./body-style";
import type { VehicleIdentity } from "./vehicle-identity";
import type { StructuredNeed } from "./need";
import { briefForbidsAccidents } from "./accident-hard-constraint";
import { nameKey, splitConstraintList } from "./constraint-list";
import type { ShopperBrief, ShopperBriefConstraint } from "./shopper-brief";

export type FindEligibilityListing = {
  vin?: string | null;
  year?: number | null;
  make?: string | null;
  model?: string | null;
  bodyStyle?: string | null;
  style?: string | null;
  priceUsd?: number | null;
  /** Comp-based fair value when known; lets the price-sanity rule compare against the market. */
  fairValueUsd?: number | null;
  miles?: number | null;
  distanceMiles?: number | null;
  accidentCount?: number | null;
  titleBrand?: string | null;
  usageType?: string | null;
  dealer?: string | null;
  trim?: string | null;
  /** The VIN decode (undefined = not looked up, null = did not decode). Its body class settles a feed that names none. */
  vehicleIdentity?: VehicleIdentity | null;
};

export type FindEligibilityContext = {
  /** Override the clock for the price-sanity age floor (tests). */
  nowYear?: number;
  bodyStyle?: string | null;
  budgetUsd?: number | null;
  milesMax?: number | null;
  yearMin?: number | null;
  yearMax?: number | null;
  maxRadiusMi?: number | null;
  radiusWidenAgreed?: boolean;
  hardConstraints?: readonly ShopperBriefConstraint[];
  preferredMakes?: readonly string[];
  openToOtherMakes?: boolean;
};

// Keys are compared after normKey, so "bodyStyle", "body_style", "Body style" and "body-style" are one key.
const BODY_KEYS = new Set(["body", "bodystyle", "bodyfamily", "bodytype", "type", "vehicletype", "vehiclebody", "vehiclestyle", "style"]);
const MILES_KEYS = new Set(["miles", "mileage", "milesmax", "maxmiles", "maxmileage", "mileagemax", "odometer"]);
const YEAR_MIN_KEYS = new Set(["yearmin", "minyear", "yearfrom", "fromyear"]);
const YEAR_MAX_KEYS = new Set(["yearmax", "maxyear", "yearto", "toyear"]);
const MAKE_KEYS = new Set(["make", "makes", "brand", "brands"]);

/** Lowercase and drop every separator: SERV writes the same key as bodyStyle, body_style or "body style". */
export function normKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function firstNumber(value: string): number | null {
  const match = value.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function constraintValue(constraints: readonly ShopperBriefConstraint[] | undefined, keys: Set<string>): string | null {
  if (!constraints?.length) return null;
  for (const row of constraints) {
    if (keys.has(normKey(row.key))) {
      const value = row.value?.trim();
      if (value) return value;
    }
  }
  return null;
}

function radiusWidenAgreedFromBrief(brief: ShopperBrief | null | undefined): boolean {
  if (!brief?.agreedRelaxations?.length) return false;
  return brief.agreedRelaxations.some((row) =>
    /radius|distance|nationwide|widen/i.test(`${row.key} ${row.value}`),
  );
}

/** Fill a context from the structured need and/or the confirmed brief. */
export function findEligibilityContextFrom(input: {
  need?: Pick<
    StructuredNeed,
    | "bodyStyle"
    | "budgetUsd"
    | "budgetKnown"
    | "milesMax"
    | "yearMin"
    | "yearMax"
    | "distanceMiles"
    | "preferredMakes"
    | "make"
    | "openToOtherMakes"
  > | null;
  brief?: ShopperBrief | null;
  radiusWidenAgreed?: boolean;
}): FindEligibilityContext {
  const need = input.need ?? null;
  const brief = input.brief ?? null;
  const hard = brief?.hardConstraints ?? [];
  const bodyFromBrief = constraintValue(hard, BODY_KEYS);
  const milesFromBrief = firstNumber(constraintValue(hard, MILES_KEYS) ?? "");
  const yearMinFromBrief = firstNumber(constraintValue(hard, YEAR_MIN_KEYS) ?? "");
  const yearMaxFromBrief = firstNumber(constraintValue(hard, YEAR_MAX_KEYS) ?? "");
  const makeFromBrief = constraintValue(hard, MAKE_KEYS);
  const budget =
    (need?.budgetKnown !== false && need?.budgetUsd != null && need.budgetUsd > 0 ? need.budgetUsd : null) ??
    (brief?.budget.maxUsd != null && brief.budget.maxUsd > 0 ? brief.budget.maxUsd : null);
  // The brief (and sometimes the need) holds a make limit as one sentence: read it as the list it is.
  const preferredMakes = (
    need?.preferredMakes?.length
      ? need.preferredMakes
      : need?.make
        ? [need.make]
        : makeFromBrief
          ? [makeFromBrief]
          : []
  ).flatMap((entry) => splitConstraintList(entry));
  return {
    bodyStyle: need?.bodyStyle ?? bodyFromBrief ?? null,
    budgetUsd: budget,
    milesMax: need?.milesMax ?? milesFromBrief ?? null,
    yearMin: need?.yearMin ?? yearMinFromBrief ?? null,
    yearMax: need?.yearMax ?? yearMaxFromBrief ?? null,
    maxRadiusMi: need?.distanceMiles ?? brief?.radiusMi ?? null,
    radiusWidenAgreed: input.radiusWidenAgreed === true || radiusWidenAgreedFromBrief(brief),
    hardConstraints: hard,
    preferredMakes,
    openToOtherMakes: need?.openToOtherMakes ?? preferredMakes.length === 0,
  };
}

/** Asking prices below this are feed placeholders ($1, $220, "call for price"), never real offers. */
export const PLACEHOLDER_PRICE_BELOW_USD = 1_000;
/** A real ask under this fraction of the comp fair value is a placeholder or a data error. */
export const FAIR_VALUE_PRICE_FLOOR_RATIO = 0.2;

/** Lowest believable dealer ask for a model year. Conservative on purpose: only obvious junk falls below. */
export function plausiblePriceFloorUsd(year: number | null | undefined, nowYear: number): number {
  if (year == null || !Number.isFinite(year)) return PLACEHOLDER_PRICE_BELOW_USD;
  const age = nowYear - year;
  if (age <= 5) return 5_000;
  if (age <= 12) return 2_000;
  return PLACEHOLDER_PRICE_BELOW_USD;
}

/**
 * Price-sanity rule. An unknown price is never rejected (the card is shown as unpriced);
 * a known price that cannot be a real ask for this car is. Never replaces the price.
 */
export function implausiblePriceReason(
  listing: Pick<FindEligibilityListing, "priceUsd" | "year" | "fairValueUsd">,
  nowYear: number = new Date().getFullYear(),
): "placeholder" | "below_floor" | "below_comps" | null {
  const price = listing.priceUsd;
  if (price == null || !Number.isFinite(price)) return null;
  if (price < PLACEHOLDER_PRICE_BELOW_USD) return "placeholder";
  if (price < plausiblePriceFloorUsd(listing.year, nowYear)) return "below_floor";
  const fair = listing.fairValueUsd;
  if (fair != null && Number.isFinite(fair) && fair > 0 && price < fair * FAIR_VALUE_PRICE_FLOOR_RATIO) {
    return "below_comps";
  }
  return null;
}

export function hasImplausiblePrice(
  listing: Pick<FindEligibilityListing, "priceUsd" | "year" | "fairValueUsd">,
  nowYear?: number,
): boolean {
  return implausiblePriceReason(listing, nowYear) != null;
}

/**
 * Data-quality pass for provider rows: listings whose ask cannot be real ($1, $220, "call for price")
 * are left out. A missing price is kept (the card shows "Price unknown"); a price is never replaced.
 */
export function excludeImplausiblyPriced<T extends Pick<FindEligibilityListing, "priceUsd" | "year">>(
  listings: readonly T[],
  nowYear?: number,
): T[] {
  return listings.filter((row) => !hasImplausiblePrice(row, nowYear));
}

/** Why this listing fails a hard constraint, or null when it may be shown / sent. */
export function findHardConstraintRejection(
  listing: FindEligibilityListing,
  ctx: FindEligibilityContext,
): string | null {
  if (implausiblePriceReason(listing, ctx.nowYear) != null) return "price_implausible";
  const body = ctx.bodyStyle?.trim() || null;
  if (body) {
    const verdict = bodyStyleVerdict(body, {
      bodyStyle: listing.bodyStyle ?? null,
      style: listing.style ?? null,
      vehicleIdentity: listing.vehicleIdentity,
    });
    if (verdict === "mismatch") return "body";
    if (verdict === "unknown") return "body_unknown";
  }
  if (
    ctx.budgetUsd != null &&
    ctx.budgetUsd > 0 &&
    listing.priceUsd != null &&
    Number.isFinite(listing.priceUsd) &&
    listing.priceUsd > ctx.budgetUsd
  ) {
    return "price";
  }
  if (
    ctx.milesMax != null &&
    ctx.milesMax > 0 &&
    listing.miles != null &&
    Number.isFinite(listing.miles) &&
    listing.miles > ctx.milesMax
  ) {
    return "miles";
  }
  if (
    ctx.yearMin != null &&
    listing.year != null &&
    Number.isFinite(listing.year) &&
    listing.year < ctx.yearMin
  ) {
    return "year";
  }
  if (
    ctx.yearMax != null &&
    listing.year != null &&
    Number.isFinite(listing.year) &&
    listing.year > ctx.yearMax
  ) {
    return "year";
  }
  if (
    ctx.maxRadiusMi != null &&
    ctx.maxRadiusMi > 0 &&
    ctx.radiusWidenAgreed !== true &&
    listing.distanceMiles != null &&
    Number.isFinite(listing.distanceMiles) &&
    listing.distanceMiles > ctx.maxRadiusMi
  ) {
    return "radius";
  }
  const makes = ctx.preferredMakes ?? [];
  const open = ctx.openToOtherMakes ?? makes.length === 0;
  if (makes.length && !open && listing.make?.trim()) {
    const have = nameKey(listing.make);
    if (!makes.some((make) => nameKey(make) === have)) return "make";
  }
  if (briefForbidsAccidents(ctx.hardConstraints)) {
    if (listing.accidentCount != null && listing.accidentCount > 0) return "history";
    if (listing.titleBrand?.trim()) return "history";
  }
  return null;
}

export function listingMeetsFindHardConstraints(
  listing: FindEligibilityListing,
  ctx: FindEligibilityContext,
): boolean {
  return findHardConstraintRejection(listing, ctx) == null;
}

export function filterByFindHardConstraints<T extends FindEligibilityListing>(
  listings: readonly T[],
  ctx: FindEligibilityContext,
): T[] {
  return listings.filter((row) => listingMeetsFindHardConstraints(row, ctx));
}

/**
 * The context a loop's own submit_picks gate uses, built from what the loop knows after the shopper confirmed:
 * the brief's hard constraints, its budget and its radius. The same context shape the later gates use, so a pick
 * the loop is allowed to submit is one those gates will not remove.
 */
export function eligibilityFromConfirmedFacts(input: {
  hardConstraints?: readonly ShopperBriefConstraint[] | null;
  budgetUsd?: number | null;
  maxRadiusMi?: number | null;
  radiusWidenAgreed?: boolean;
}): FindEligibilityContext {
  const hard = input.hardConstraints ?? [];
  const brief = {
    hardConstraints: hard,
    budget: { maxUsd: input.budgetUsd ?? null },
    radiusMi: input.maxRadiusMi ?? null,
    agreedRelaxations: [],
  } as unknown as ShopperBrief;
  return findEligibilityContextFrom({ brief, radiusWidenAgreed: input.radiusWidenAgreed });
}

/** Hard-limit rejections a pick can be told about right away (price, radius and history have their own messages). */
const PICK_GATE_REASONS = new Set(["body", "body_unknown", "make", "miles", "year", "price_implausible"]);
export function pickGateRejection(
  listing: FindEligibilityListing,
  ctx: FindEligibilityContext | null | undefined,
): string | null {
  if (!ctx) return null;
  const reason = findHardConstraintRejection(listing, ctx);
  return reason && PICK_GATE_REASONS.has(reason) ? reason : null;
}
