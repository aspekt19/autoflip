/**
 * Honest flip P&amp;L for Resale search candidates.
 * Every dollar comes from code (flip-rank + labeled assumptions + state tax tables).
 * SERV must never invent these numbers.
 */

import { vinIdentityCheck } from "./vin-identity-check";
import { ASSUMPTIONS } from "./assumptions";
import type { FlipEstimate, SaleSpeed } from "./flip-rank";
import {
  resaleRecallRiskLine,
} from "./nhtsa-stop-flags";
import { daysToSellEstimate } from "./resale-days";
import { pricedBelowSimilarLine, sellWindowFlag } from "./resale-sanity";
import { reconUsd } from "./recon";
import {
  assumptionProvenance,
  computedProvenance,
  listingAskProvenance,
  unknownProvenance,
  type ResaleFieldProvenance,
} from "./resale-provenance";
import {
  formatTaxRate,
  RANKING_UNKNOWN_STATE_TAX_MILLI,
  RANKING_UNKNOWN_STATE_TAX_NOTE,
  stateBaseTaxUsd,
  stateSalesTax,
  STATE_SALES_TAX_AS_OF,
  STATE_SALES_TAX_SOURCE_LABEL,
} from "./state-sales-tax";
import { roundDollars } from "./stats";
import { resolveTitleRegistrationFee } from "./title-doc-fees";
import type { RepairAbility } from "./need";
import type { Listing } from "./types";
import { stateFromZip } from "./zip-to-state";
import { listingVdpVerifiability } from "./listing-vdp-verifiability";
import type { CompMatch } from "./resale-comp-ladder";
import { formatUsd } from "./format";

export type ResaleChannel = "private_party" | "dealer_trade";

export type ResaleConfidenceLabel = "High" | "Medium" | "Low";

/**
 * What happened to the extra same-model listing lookup for one car (recorded by the comps top-up, never inferred
 * from the missing figures): it ran (from today's saved lookup or live) and found N listings, it failed, or it was
 * not run for the reason given. Absent when no top-up was configured.
 */
export type CompsLookup =
  | { outcome: "looked_up"; source: "cache" | "live"; found: number }
  | { outcome: "failed"; reason: string }
  | { outcome: "not_looked_up"; reason: string };

export type ResaleCandidatePnl = {
  vin: string;
  listing: Listing;
  /** Asking price from the listing feed. */
  askingUsd: number;
  /** Realistic negotiated offer estimate (labeled assumption). */
  negotiatedOfferUsd: number;
  negotiateBasis: string;
  /** Statewide base sales tax estimate when state is known; null otherwise. */
  salesTaxUsd: number | null;
  salesTaxBasis: string;
  /** True when listing state or ZIP→state resolved a Tax Foundation row. */
  salesTaxKnown: boolean;
  /**
   * When sales tax is unknown, displayed profit is before tax.
   * Empty string when tax was included.
   */
  profitScopeLabel: string;
  /** Title/registration — unknown without a public statewide figure. */
  titleRegistrationUsd: number | null;
  titleRegistrationBasis: string;
  /** Sourced title and registration dollars when a public source states them; otherwise null. */
  titleFeeAssumptionUsd: number | null;
  titleFeeBasis: string;
  /** Reconditioning / repair estimate. */
  reconUsd: number;
  reconBasis: string;
  /** Expected resale band from adjusted similar listings (same evaluateListingPrice path). */
  resaleLowUsd: number | null;
  resaleMidUsd: number | null;
  resaleHighUsd: number | null;
  resaleChannel: ResaleChannel;
  resaleChannelBasis: string;
  /**
   * Net profit mid/low/high for display.
   * When {@link salesTaxKnown} is false these are **before sales tax** (state unknown) —
   * never treat missing tax as $0 in the published figure.
   */
  profitLowUsd: number | null;
  profitMidUsd: number | null;
  profitHighUsd: number | null;
  /**
   * Profit used for ranking / best-pick sort. When tax is known, equals profitMidUsd.
   * When tax is unknown, applies a conservative cited statewide-base haircut so
   * unknown-tax cars do not outrank taxed peers.
   */
  rankingProfitMidUsd: number | null;
  /** ROI on all-in buy cost (negotiate + tax when known + fees + recon). */
  roiPctMid: number | null;
  /** Days-to-sell when listing age is available; otherwise null + unknown note. */
  estimatedDaysToSell: number | null;
  daysToSellBasis: string;
  speed: SaleSpeed;
  confidence: ResaleConfidenceLabel;
  confidenceBasis: string;
  compCount: number;
  /** The extra same-model lookup's recorded outcome for this car (see {@link CompsLookup}). */
  compsLookup?: CompsLookup | null;
  /**
   * How the similar-listing set was matched (see resale-comp-ladder.ts): which constraints were widened
   * before the estimator could price the car. Absent when the row did not come through the ladder.
   */
  compMatch?: CompMatch | null;
  score: number;
  clearsTarget: boolean | null;
  /** User-set profit target. Null or omitted means none was set. */
  targetProfitUsd?: number | null;
  asIs?: boolean;
  sellWithinDays?: number | null;
  sellWindowExceeded?: boolean;
  sellWindowNote?: string | null;
  risks: string[];
  checkBeforeBuying: string[];
  assumption: string | null;
  /** Every displayed dollar/count with an explicit source — never a silent guess. */
  provenance: ResaleFieldProvenance[];
  /**
   * Risk-adjusted ranking formula with numbers plugged in (set after deep-check re-rank).
   * Example: `score=2100×0.85×0.90=1606.5; mid×risk×max(0.5,(low+mid)/(2×mid)); floor 0.5 design choice; comps=6`
   */
  riskAdjustedRankFormula?: string | null;
  /**
   * Stop-level NHTSA flags from deep-check recalls (when checked).
   * parkOutSide alone (parkIt false) is still stop-level for published buy/negotiate.
   */
  openParkIt?: boolean;
  openParkOutside?: boolean;
  /**
   * True only after a usable NHTSA recallsByVehicle response for this MMY.
   * False/undefined means the recall risk line must say "not checked".
   */
  recallsChecked?: boolean;
  /** Campaign count when recallsChecked; null when unchecked or lookup failed. */
  recallCampaignCount?: number | null;
  /** The recall lookup for this model year was made and did not answer (live Flip 16: "unavailable" ≠ not checked). */
  recallsUnavailable?: boolean;
};

function usdOrUnknown(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "unknown";
  return formatUsd(value);
}

export type BuildResalePnlOptions = {
  repairAbility?: RepairAbility;
  /** Prefer private-party resale (default) vs dealer wholesale. */
  resaleChannel?: ResaleChannel;
  /** Optional shopper state override for tax (else listing.state, else ZIP→state). */
  taxState?: string | null;
  asIs?: boolean;
  sellWithinDays?: number | null;
  /** User-set only. Omitted or null does not apply a dollar target. */
  targetProfitUsd?: number | null;
  /**
   * The widening step that backed this estimate. A wider match lowers the confidence ceiling.
   */
  compMatch?: CompMatch | null;
  /**
   * Build a row for a car the estimator could not price (fewer than 3 similar listings, or an ask far
   * below the comparison). Costs (offer, tax, title, recon) are still computed; resale value is unknown
   * and profit stays null — never a guess. Default false keeps the old "no row" behaviour.
   */
  includeUnpriced?: boolean;
};

function negotiateOffer(askingUsd: number): { usd: number; basis: string } {
  const haircut = ASSUMPTIONS.flipNegotiateHaircut;
  const usd = roundDollars(askingUsd * (1 - haircut));
  return {
    usd,
    basis: `Negotiated offer estimate: $${usd.toLocaleString("en-US")} (${Math.round(haircut * 100)}% under ask). Example assumption, not a dealer quote.`,
  };
}

function taxFor(
  state: string | null | undefined,
  offerUsd: number,
  source: "buyer" | "listing",
): { usd: number | null; basis: string } {
  const row = stateSalesTax(state);
  if (!row) {
    return {
      usd: null,
      basis: "Sales tax: unknown — listing state and ZIP→state were unavailable, so no statewide base rate was applied. Profit is shown before sales tax (state unknown).",
    };
  }
  const usd = stateBaseTaxUsd(offerUsd, row.milliPercent);
  const assumed =
    source === "buyer"
      ? `This assumes you register the car in ${row.name}.`
      : `Your state was not given, so this uses the listing's state (${row.name}) and is not a registration quote.`;
  return {
    usd,
    basis: `Sales tax estimate: $${usd.toLocaleString("en-US")} at ${formatTaxRate(row.milliPercent)} statewide base (${row.name}). ${assumed} ${STATE_SALES_TAX_SOURCE_LABEL} as of ${STATE_SALES_TAX_AS_OF}. Local tax on top of that is not included.`,
  };
}

function daysToSell(speed: SaleSpeed, speedBasis: string, listingAgeDays: number | null): {
  days: number | null;
  basis: string;
} {
  const estimated = daysToSellEstimate({ speed, listingAgeDays });
  if (listingAgeDays != null && listingAgeDays > 120) return estimated;
  if (estimated.days == null) return estimated;
  return {
    days: estimated.days,
    basis: `${estimated.basis} ${speedBasis}`,
  };
}

function confidenceLabel(
  compCount: number,
  speed: SaleSpeed,
  salesTaxKnown: boolean,
): { label: ResaleConfidenceLabel; basis: string } {
  if (!salesTaxKnown) {
    return {
      label: "Low",
      basis:
        "Confidence Low: sales-tax state is unknown, so published profit is before sales tax and ranking applies the highest tabulated statewide-base tax haircut.",
    };
  }
  if (compCount >= 8 && speed !== "unknown") {
    return { label: "High", basis: `Confidence High: ${compCount} similar listings in this scan and listing age was available.` };
  }
  if (compCount >= 5) {
    return { label: "Medium", basis: `Confidence Medium: ${compCount} similar listings in this scan.` };
  }
  return { label: "Low", basis: `Confidence Low: only ${compCount} similar listings in this scan (need 5+ for Medium).` };
}

/** Buyer registration state when we know it. Otherwise the listing state, labelled as such. */
export function resolveBuyerTaxState(
  listing: Listing,
  buyerState?: string | null,
): { state: string | null; source: "buyer" | "listing" } {
  const fromBuyer = buyerState?.trim().toUpperCase() || null;
  if (fromBuyer && stateSalesTax(fromBuyer)) return { state: fromBuyer, source: "buyer" };
  const fromListing = resolveListingTaxState(listing, null);
  return { state: fromListing, source: "listing" };
}

/** Prefer listing.state; fall back to ZIP→state prefix table (same as OTD). */
export function resolveListingTaxState(listing: Listing, override?: string | null): string | null {
  const fromOverride = override?.trim().toUpperCase() || null;
  if (fromOverride && stateSalesTax(fromOverride)) return fromOverride;
  const fromListing = listing.state?.trim().toUpperCase() || null;
  if (fromListing && stateSalesTax(fromListing)) return fromListing;
  return stateFromZip(listing.zip);
}

function channelBasis(channel: ResaleChannel): string {
  if (channel === "dealer_trade") {
    return "Resale channel assumption: dealer trade / wholesale. Proceeds use the adjusted fair band with the standard sell-friction haircut — not a dealer buy offer.";
  }
  return "Resale channel assumption: private-party resale. Proceeds use adjusted similar listing asks minus sell-friction — not a closed private sale.";
}

/**
 * Enrich a ranked FlipEstimate into a full honest P&amp;L card.
 * Returns null when the estimate was excluded or missing ask.
 */
const RESALE_BAND_DISCLAIMER =
  "Resale band is the adjusted fair value from similar listings in this scan — the same comparison as a report — not closed sales or a resale guarantee.";

export function buildResaleCandidatePnl(
  estimate: FlipEstimate,
  options?: BuildResalePnlOptions,
): ResaleCandidatePnl | null {
  const asking = estimate.listing.priceUsd;
  if (asking == null || asking <= 0) return null;
  if (estimate.excluded && options?.includeUnpriced !== true) return null;
  /** The estimator withheld a profit for this car: keep the costs, leave every profit figure unknown. */
  const unpriced = estimate.excluded === true;

  const repairAbility = options?.repairAbility ?? "unknown";
  const channel = options?.resaleChannel ?? "private_party";
  const negotiate = negotiateOffer(asking);
  const taxResolved = resolveBuyerTaxState(estimate.listing, options?.taxState);
  // Every published profit figure is at the asking price: the price on the listing, the base of the review graph's
  // offer steps, and the price the card's headline uses unless the graph offers less. The assumed discount
  // (`negotiatedOfferUsd`) is kept only for the labelled secondary line (live Flip 12: the confidence cap read the
  // discounted low while the card showed the low at the ask).
  const tax = taxFor(taxResolved.state, asking, taxResolved.source);
  const salesTaxKnown = tax.usd != null;
  const asIs = options?.asIs === true;
  const sellWithinDays = options?.sellWithinDays ?? null;
  const targetProfitUsd = options?.targetProfitUsd ?? null;
  const recon = reconUsd({
    miles: estimate.listing.miles,
    accidentCount: estimate.listing.accidentCount,
    repairAbility,
    asIs,
  });
  const title = resolveTitleRegistrationFee(taxResolved.state);
  const titleFee = title.usd;
  const titleFeeBasis = title.basis;
  const titleKnown = titleFee != null;

  const friction = ASSUMPTIONS.flipSellFriction;
  // Never treat unknown sales tax as $0 in the published all-in / profit.
  const costBeforeTax = asking + (titleFee ?? 0) + recon.usd;
  const costAllInDisplay = costBeforeTax + (tax.usd ?? 0);

  const profitFrom = (resale: number | null, cost: number): number | null => {
    if (resale == null || unpriced) return null;
    return roundDollars(resale * (1 - friction) - cost);
  };

  const profitLowUsd = profitFrom(estimate.resaleLowUsd, costAllInDisplay);
  const profitMidUsd = profitFrom(estimate.resaleMidUsd, costAllInDisplay);
  const profitHighUsd = profitFrom(estimate.resaleHighUsd, costAllInDisplay);
  const profitScopeParts = [
    salesTaxKnown ? null : "before sales tax (state unknown)",
    titleKnown ? null : "before title and registration fees (amount unknown)",
  ].filter((part): part is string => Boolean(part));
  const profitScopeLabel = profitScopeParts.join("; ");

  // Ranking: when tax is unknown, apply the max tabulated statewide-base haircut
  // so missing tax cannot make a car look more profitable than any taxed peer.
  const rankingTaxUsd = salesTaxKnown
    ? 0
    : stateBaseTaxUsd(asking, RANKING_UNKNOWN_STATE_TAX_MILLI);
  const rankingProfitMidUsd = profitFrom(estimate.resaleMidUsd, costBeforeTax + rankingTaxUsd + (tax.usd ?? 0));

  const roiPctMid =
    profitMidUsd != null && costAllInDisplay > 0
      ? Math.round((profitMidUsd / costAllInDisplay) * 1000) / 10
      : null;

  const ageMatch = estimate.speedBasis.match(/about (\d+) days/);
  const listingAgeDays = ageMatch ? Number(ageMatch[1]) : null;
  const days = daysToSell(estimate.speed, estimate.speedBasis, listingAgeDays);
  const link = listingVdpVerifiability({
    vdp: estimate.listing.vdp,
    dealerUrl: estimate.listing.dealerUrl,
    dealer: estimate.listing.dealer,
    vin: estimate.vin,
    year: estimate.listing.year,
    trim: estimate.listing.trim,
  });
  let confidence = confidenceLabel(estimate.compCount, estimate.speed, salesTaxKnown);
  // Identity from the VIN decode (standing rule; live Flip 13). With a decode, only a decode-vs-feed conflict lowers
  // confidence; the page address is shown as one more source. Without a decode, the old page-address check remains.
  const idCheck = vinIdentityCheck({
    identity: estimate.listing.vehicleIdentity ?? null,
    feedYear: estimate.listing.year,
    feedTrim: estimate.listing.trim,
    pageUrl: estimate.listing.vdp,
  });
  const decoded = Boolean(estimate.listing.vehicleIdentity);
  if (decoded && idCheck.conflict && confidence.label !== "Low") {
    confidence = {
      label: "Low",
      basis: `${confidence.basis} Lowered: ${idCheck.conflict} — comps may be off.`,
    };
  } else if (!decoded && link.pageMismatchNote && confidence.label !== "Low") {
    confidence = {
      label: "Low",
      basis: `${confidence.basis} Lowered: the listing page address may describe a different trim or year than the listing feed (no VIN decode to settle it) — comps may be off.`,
    };
  }
  if (unpriced) {
    confidence = { label: "Low", basis: "Confidence Low: the resale value could not be estimated, so profit is unknown." };
  }
  // The profit target is the reseller's decision, weighed by SERV after the profit math (live Flip 17): it never
  // lowers this label, which says only how dependable the estimate's data is. The card's target line states the miss.

  const compMatch = unpriced ? null : options?.compMatch ?? null;
  if (compMatch) {
    const rank = { High: 3, Medium: 2, Low: 1 } as const;
    if (rank[compMatch.confidenceCap] < rank[confidence.label]) {
      confidence = {
        label: compMatch.confidenceCap,
        basis: `${confidence.basis} Lowered to ${compMatch.confidenceCap}: the comparison had to be widened (${compMatch.label}).`,
      };
    }
  }

  const windowNote =
    estimate.sellWindowNote ??
    sellWindowFlag({ daysToSell: days.days, sellWithinDays });
  // Grounded in the listing's own accident field: never "unknown" when the feed reports a count.
  const accidents = estimate.listing.accidentCount;
  const historyRisk =
    accidents != null && accidents > 0
      ? `The listing reports ${accidents} accident${accidents === 1 ? "" : "s"}. The title brand (clean, rebuilt or salvage) is unknown until you pull a report and inspect the car.`
      : accidents === 0
        ? "The listing reports no accidents. The title brand (clean, rebuilt or salvage) is still unknown until you pull a report and inspect the car."
        : "Title brand and full accident history are unknown until you pull a report and inspect the car.";
  const risks: string[] = [
    historyRisk,
    resaleRecallRiskLine({ recallsChecked: false }),
    "Demand and days-to-sell are inferred from this scan, not a national DOM feed.",
  ];
  if (!salesTaxKnown) {
    risks.push(
      "Sales-tax state is unknown — published profit is before sales tax; ranking applies the highest tabulated statewide-base tax haircut so this car is not favored over taxed peers.",
    );
  }
  if (estimate.listing.accidentCount == null) {
    risks.push("Accident count was missing on the listing — missing is not the same as clean.");
  }
  if (estimate.confidence === "low") {
    risks.push("Thin similar-listing set — resale band is less reliable.");
  }
  if (compMatch && compMatch.stepIndex > 0) risks.push(compMatch.note);
  if (unpriced) {
    risks.unshift(
      estimate.resaleMidUsd == null
        ? estimate.compCount >= 3
          ? `Expected resale value is unknown: the ${estimate.compCount} similar listings are priced too far apart after adjusting for mileage and year, so profit is not calculated. Check recent sold prices before buying.`
          : `Expected resale value is unknown: only ${estimate.compCount} similar listing${estimate.compCount === 1 ? "" : "s"} found (3 are needed), so profit is not calculated. Check recent sold prices before buying.`
        : "The ask is far below the comparison, so profit is not trusted: possible salvage or rebuilt title, a down-payment figure instead of the full price, or a bait listing.",
    );
  }
  if (asIs) {
    risks.unshift("As-is: reconditioning is $0 and risk is higher because condition is not repaired before resale.");
    if (confidence.label === "High") {
      confidence = { label: "Medium", basis: `${confidence.basis} Lowered: as-is purchase raises condition risk.` };
    } else if (confidence.label === "Medium") {
      confidence = { label: "Low", basis: `${confidence.basis} Lowered: as-is purchase raises condition risk.` };
    }
  }
  if (windowNote) risks.unshift(windowNote);

  const checkBeforeBuying: string[] = [
    "Confirm title status (clean / rebuilt / salvage) and lien payoff.",
    "Get a pre-purchase inspection; walk if the seller blocks it.",
    "Match VIN, odometer, and options to the listing before depositing money.",
    "Budget for registration, local tax add-ons, and unexpected repairs beyond the estimate.",
  ];
  if (link.flag) {
    risks.push(link.flag);
    checkBeforeBuying.unshift(link.flag);
  }
  if (link.sellerMismatchNote) {
    risks.push(link.sellerMismatchNote);
  }
  if (decoded) {
    if (idCheck.sources) {
      risks.push(`Trim/year sources: ${idCheck.sources}.${idCheck.conflict ? " Similar-listing comps may be for a different trim." : ""}`);
      if (idCheck.conflict) checkBeforeBuying.unshift(`Confirm the trim and year on the car: ${idCheck.conflict}.`);
    }
  } else if (link.pageMismatchNote) {
    risks.push(
      `${link.pageMismatchNote} Similar-listing comps may be for a different trim.`,
    );
    checkBeforeBuying.unshift(link.pageMismatchNote);
  }

  const provenance: ResaleFieldProvenance[] = [
    listingAskProvenance(estimate.vin, usdOrUnknown(asking)),
    assumptionProvenance("Negotiated offer", usdOrUnknown(negotiate.usd), negotiate.basis),
    tax.usd == null
      ? unknownProvenance("Sales tax", tax.basis)
      : assumptionProvenance("Sales tax", usdOrUnknown(tax.usd), tax.basis),
    titleKnown
      ? assumptionProvenance("Title and registration", usdOrUnknown(titleFee), titleFeeBasis)
      : unknownProvenance("Title and registration", titleFeeBasis),
    assumptionProvenance("Reconditioning", usdOrUnknown(recon.usd), recon.because),
    estimate.resaleMidUsd == null
      ? unknownProvenance("Expected resale mid", "Similar-listing fair band unavailable in this scan (fewer than 3 similar cars).")
      : computedProvenance(
          "Expected resale mid",
          usdOrUnknown(estimate.resaleMidUsd),
          "Adjusted asking prices of similar cars in this scan.",
        ),
    computedProvenance(
      "Similar listing count",
      String(estimate.compCount),
      "How many similar cars for sale were in this scan.",
    ),
    profitMidUsd == null
      ? unknownProvenance("Expected net profit mid", unpriced ? "Not calculated: resale value unknown or not trusted." : "Resale band or all-in cost incomplete.")
      : computedProvenance(
          salesTaxKnown ? "Expected net profit mid" : "Expected net profit mid (before sales tax)",
          usdOrUnknown(profitMidUsd),
          salesTaxKnown
            ? "Expected sale price minus selling costs, taxes, title fee and reconditioning."
            : `Before sales tax (state unknown). Expected sale price minus selling costs, title fee and reconditioning. ${RANKING_UNKNOWN_STATE_TAX_NOTE}`,
        ),
    roiPctMid == null
      ? unknownProvenance("ROI mid", "Profit or all-in cost incomplete.")
      : computedProvenance(
          salesTaxKnown ? "ROI mid" : "ROI mid (before sales tax)",
          `${roiPctMid}%`,
          salesTaxKnown
            ? "Expected profit divided by the all-in cost."
            : "Expected profit before sales tax, divided by the cost before tax.",
        ),
    days.days == null
      ? unknownProvenance("Estimated days to sell", days.basis)
      : assumptionProvenance("Estimated days to sell", String(days.days), days.basis),
  ];

  return {
    vin: estimate.vin,
    listing: estimate.listing,
    askingUsd: asking,
    negotiatedOfferUsd: negotiate.usd,
    negotiateBasis: negotiate.basis,
    salesTaxUsd: tax.usd,
    salesTaxBasis: tax.basis,
    salesTaxKnown,
    profitScopeLabel,
    titleRegistrationUsd: titleFee,
    titleRegistrationBasis: titleFeeBasis,
    titleFeeAssumptionUsd: titleFee,
    titleFeeBasis,
    reconUsd: recon.usd,
    reconBasis: recon.because,
    resaleLowUsd: estimate.resaleLowUsd,
    resaleMidUsd: estimate.resaleMidUsd,
    resaleHighUsd: estimate.resaleHighUsd,
    resaleChannel: channel,
    resaleChannelBasis: channelBasis(channel),
    profitLowUsd,
    profitMidUsd,
    profitHighUsd,
    rankingProfitMidUsd,
    roiPctMid,
    estimatedDaysToSell: days.days,
    daysToSellBasis: days.basis,
    speed: estimate.speed,
    confidence: confidence.label,
    confidenceBasis: confidence.basis,
    compCount: estimate.compCount,
    compMatch,
    score: estimate.score,
    clearsTarget: unpriced ? null : estimate.clearsTarget,
    targetProfitUsd,
    asIs,
    sellWithinDays,
    sellWindowExceeded: windowNote != null,
    sellWindowNote: windowNote,
    risks,
    checkBeforeBuying,
    // The ranking estimate prices repairs before the accident count is known; the card states the
    // repair figure it actually uses.
    assumption: `${titleKnown && titleFee != null ? `Title and registration assumption: $${titleFee.toLocaleString("en-US")}. ${titleFeeBasis}` : titleFeeBasis} ${recon.because} ${RESALE_BAND_DISCLAIMER}`,
    provenance,
    recallsChecked: false,
    recallCampaignCount: null,
  };
}

export function buildResaleCandidatePnls(
  estimates: FlipEstimate[],
  options?: BuildResalePnlOptions,
): ResaleCandidatePnl[] {
  return estimates
    .map((item) => buildResaleCandidatePnl(item, options))
    .filter((item): item is ResaleCandidatePnl => item != null);
}
