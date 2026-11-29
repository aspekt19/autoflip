import type { Listing } from "./types";

/**
 * The title brand someone stated for this car, quoted. It is the model's reading of the seller's page (a
 * title-status claim marked as a risk, tagged seller-stated), set by the dossier step; nothing here matches
 * keywords. Lemonless does not call NMVTIS, so null means "no brand stated", never "clean title".
 */
export function listingTitleBrandHit(listing: Pick<Listing, "titleBrand">): string | null {
  const brand = listing.titleBrand?.trim();
  return brand ? brand : null;
}
