/**
 * One hard-constraint eligibility check for every path that produces cars
 * for the shopper or the Find decide graph (loop shortlist, pool top-up,
 * displayed alternatives, permitted keys).
 *
 * Missing facts never reject: unknown body, miles, price, or distance stays
 * eligible. A known mismatch against a confirmed hard limit does not.
 */
import type { VehicleIdentity } from "./vehicle-identity";
import type { StructuredNeed } from "./need";
import { nameKey, splitConstraintList } from "./constraint-list";
import { objectiveLimits, type ObjectiveLimits, type ShopperBriefLimits } from "./brief-limits";
import type { ShopperBrief } from "./shopper-brief";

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
  budgetUsd?: number | null;
  milesMax?: number | null;
  yearMin?: number | null;
  yearMax?: number | null;
  maxRadiusMi?: number | null;
  radiusWidenAgreed?: boolean;
  /** Confirmed brief limit: leave out cars with a reported accident. Never inferred from the brief's words. */
  excludeAccidents?: boolean;
  /** Confirmed brief limit: leave out cars with a stated title brand. Separate from accidents. */
  excludeTitleBrands?: boolean;
  preferredMakes?: readonly string[];
  openToOtherMakes?: boolean;
};

/** Lowercase and drop every separator: SERV writes the same key as bodyStyle, body_style or "body style". */
export function normKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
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
  // Only the brief's objective limits are enforced (typed: judged wishes and the profit target cannot reach here);
  // its free-text rows and judged words are for the screening model and the graph.
  const limits: ObjectiveLimits = objectiveLimits(brief?.limits);
  const budget =
    (need?.budgetKnown !== false && need?.budgetUsd != null && need.budgetUsd > 0 ? need.budgetUsd : null) ??
    (brief?.budget.maxUsd != null && brief.budget.maxUsd > 0 ? brief.budget.maxUsd : null);
  // The brief (and sometimes the need) holds a make limit as one sentence: read it as the list it is.
  const preferredMakes = (
    need?.preferredMakes?.length
      ? need.preferredMakes
      : need?.make
        ? [need.make]
        : limits.makes
  ).flatMap((entry) => splitConstraintList(entry));
  return {
    budgetUsd: budget,
    milesMax: need?.milesMax ?? limits.milesMax ?? null,
    yearMin: need?.yearMin ?? limits.yearMin ?? null,
    yearMax: need?.yearMax ?? limits.yearMax ?? null,
    maxRadiusMi: need?.distanceMiles ?? brief?.radiusMi ?? null,
    radiusWidenAgreed: input.radiusWidenAgreed === true || limits.radiusWidened === true,
    excludeAccidents: limits.excludeAccidents === true,
    excludeTitleBrands: limits.excludeTitleBrands === true,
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
  // No body check: body fit (sedan, SUV, "compact") is judged by the screening model and the graph, with reasons
  // (Yura, Flip 15). Code checks only explicit limits it can read from the data.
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
  // Two separate confirmed limits: ruling out title brands never rules out accidents, and the other way round.
  if (ctx.excludeAccidents === true && listing.accidentCount != null && listing.accidentCount > 0) return "accident";
  if (ctx.excludeTitleBrands === true && listing.titleBrand?.trim()) return "title_brand";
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
  limits?: ShopperBriefLimits | null;
  budgetUsd?: number | null;
  maxRadiusMi?: number | null;
  radiusWidenAgreed?: boolean;
}): FindEligibilityContext {
  const brief = {
    limits: input.limits ?? undefined,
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

export type HardLimitDrop = { vin: string; reason: string };

export type HardLimitScreen = {
  found: number;
  inventory: number;
  comps: number;
  passed: number;
  dropped: HardLimitDrop[];
  droppedByLimit: Array<{ limit: string; count: number }>;
};

/**
 * Count every unique listing against the hard limits. Comparison-band rows are counted separately
 * so they are not reported as the search's in-budget finds.
 */
export function screenHardLimits(
  listings: Iterable<FindEligibilityListing & { marketBand?: "inventory" | "comps" }>,
  eligibility?: FindEligibilityContext | null,
): HardLimitScreen {
  const seen = new Set<string>();
  const dropped: HardLimitDrop[] = [];
  const counts = new Map<string, number>();
  let inventory = 0;
  let comps = 0;
  let passed = 0;
  let found = 0;
  for (const listing of listings) {
    const vin = typeof listing.vin === "string" ? listing.vin.trim().toUpperCase() : "";
    if (!vin || seen.has(vin)) continue;
    seen.add(vin);
    found += 1;
    if (listing.marketBand === "comps") comps += 1;
    else inventory += 1;
    if (!eligibility) {
      passed += 1;
      continue;
    }
    const reason = findHardConstraintRejection(listing, eligibility);
    if (reason) {
      dropped.push({ vin, reason });
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    } else {
      passed += 1;
    }
  }
  return {
    found,
    inventory,
    comps,
    passed,
    dropped,
    droppedByLimit: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([limit, count]) => ({ limit, count })),
  };
}

/** Safe one-line log of a hard-limit screen: counts only, never a key or payload. */
export function hardLimitScreenLogLine(product: string, screen: HardLimitScreen): string {
  const drops = screen.droppedByLimit.map((d) => `dropped_${d.limit}=${d.count}`).join(" ");
  return (
    `[serv_graph] hard_limits product=${product} found=${screen.found} inventory=${screen.inventory} comps=${screen.comps} passed=${screen.passed}` +
    (drops ? ` ${drops}` : " dropped=0")
  );
}
