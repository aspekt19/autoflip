/**
 * Red flags from listing description / extracted claims for /check.
 */
import type { CheckRedFlag, ExtractedListingFields } from "./types";
import { resolveMarketComps } from "@/domain/market-comps";
import type { Listing } from "@/domain/types";
import type { SellerClaim } from "@/domain/seller-claims";
import { isSoldAvailability } from "./schema-org";

export function listingRedFlags(input: {
  fields: ExtractedListingFields;
  /** What the seller's text says, read by the model and grounded in the text (see seller-claims.ts). */
  claims?: readonly SellerClaim[];
  subject?: Listing | null;
  compsPool?: Listing[];
}): CheckRedFlag[] {
  const flags: CheckRedFlag[] = [];
  // What the seller says is read by the model (SERV `listing_claims`), quoted, and tagged seller-stated.
  // A claim becomes a flag only when the model marked it a risk; nothing here matches keywords.
  const claims = input.claims ?? [];
  const risky = (kind: SellerClaim["kind"]) => claims.filter((claim) => claim.kind === kind && claim.concern);
  const said = (claim: SellerClaim) => `“${claim.quote}”`;

  const sold = isSoldAvailability(input.fields.titleStatus.value) || risky("availability").length > 0;
  if (sold) {
    const claim = risky("availability")[0];
    flags.push({
      id: "sold",
      level: "stop",
      text: `The listing says this car is sold or no longer available${claim ? ` (${said(claim)})` : ""}. Do not treat it as an available car — confirm with the seller before planning a visit or wiring money.`,
      source: "listing-availability",
    });
  }

  const titleClaim = risky("title_status")[0];
  if (titleClaim) {
    flags.push({
      id: "title_brand",
      level: "stop",
      text: `The seller's text says ${said(titleClaim)} (seller-stated, not verified). Treat this as a title-brand risk until an NMVTIS-approved report and the physical title prove otherwise.`,
      source: "listing-description",
    });
  }

  const termsClaim = risky("sale_terms")[0];
  if (termsClaim) {
    flags.push({
      id: "as_is",
      level: "caution",
      text: `The seller states ${said(termsClaim)} (seller-stated). Ask what that covers and get an independent inspection before you pay.`,
      source: "listing-description",
    });
  }

  const accidentClaim = risky("accident_history")[0];
  if (accidentClaim) {
    flags.push({
      id: "accident",
      level: "caution",
      text: `The seller states ${said(accidentClaim)} (seller-stated, not verified). Ask for repair invoices and whether any airbags deployed.`,
      source: "listing-description",
    });
  }

  const odometerClaim = risky("odometer")[0];
  if (odometerClaim) {
    flags.push({
      id: "odometer",
      level: "stop",
      text: `The seller states ${said(odometerClaim)} about the odometer (seller-stated). Verify the title brands before trusting the mileage.`,
      source: "listing-description",
    });
  }

  for (const claim of claims) {
    if (!claim.conflictsWith) continue;
    flags.push({
      id: `claim_conflict_${claim.conflictsWith}`,
      level: "caution",
      text: `The seller says ${said(claim)}, which does not match our data for ${claim.conflictsWith.replace(/_/g, " ")}. Ask the seller to explain before relying on either.`,
      source: "listing-description",
    });
  }

  if (!input.fields.vin.value) {
    flags.push({
      id: "missing_vin",
      level: "caution",
      text: "No VIN was found on the listing page. Ask the seller for the VIN plate photo; free government checks that need a VIN could not run.",
      source: "listing-extraction",
    });
  }

  const subject = input.subject;
  const pool = input.compsPool ?? [];
  if (subject && subject.priceUsd != null && pool.length > 0) {
    const market = resolveMarketComps(subject, pool);
    if (market.ok && market.fairValueUsd > 0) {
      const gap = (subject.priceUsd - market.fairValueUsd) / market.fairValueUsd;
      if (gap <= -0.18) {
        flags.push({
          id: "too_good_price",
          level: "caution",
          text: "The asking price looks far below similar listings. Confirm the VIN, title brand, and condition before treating the discount as real.",
          source: "price-comps",
        });
      }
    }
  }

  return flags;
}
