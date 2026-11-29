/**
 * The text of a link to a seller's listing page. A bare "Listing" does not say where it leads, and the page is
 * often on a different site than the dealer named on the card (an aggregator or the group's own site), so the
 * label names the site the link opens.
 */
export function listingLinkLabel(url: string | null | undefined): string {
  try {
    const host = new URL(String(url ?? "")).hostname.replace(/^www\./i, "");
    return host ? `View listing on ${host}` : "View listing";
  } catch {
    return "View listing";
  }
}
