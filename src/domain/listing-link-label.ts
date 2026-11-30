import { isCarfaxHref, listingVdpVerifiability } from "./listing-vdp-verifiability";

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

/**
 * The link a card shows for a car, from its own feed URL only, labelled for what the page is: the car's listing or
 * an aggregator's general search page. A non-http link or a Carfax history page is no listing link. The chat and the
 * run page both use this, so they show the same link for the same car.
 */
export function carListingLink(vdp: string | null | undefined): { href: string; label: string } | null {
  const raw = typeof vdp === "string" ? vdp.trim() : "";
  if (!/^https?:\/\//i.test(raw)) return null;
  const v = listingVdpVerifiability({ vdp: raw });
  if (!v.href) return null;
  let host = "";
  try {
    host = new URL(v.href).hostname.replace(/^www\./i, "");
  } catch {
    return null;
  }
  // A Carfax page is a history report, not the car's listing: no listing link (the run page drops it the same way).
  if (isCarfaxHref(v.href)) return null;
  if (!v.direct) return { href: v.href, label: `Search page on ${host} (not this car's own listing)` };
  return { href: v.href, label: listingLinkLabel(v.href) };
}
