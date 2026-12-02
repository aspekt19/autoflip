/**
 * Honest coverage text for a search_listings result. One call covers only the filters that
 * were actually read; it does not mean the whole market was searched.
 */
import { MARKET_FEED_SORTS } from "./listing-feed-policy";

export function searchCoverageNote(input: {
  pageLimitHit: boolean;
  providerCalls: number;
  pageRows: number;
  lastPage: number;
  sorts: readonly string[];
  makes: readonly string[];
  defaultSorts?: readonly string[];
}): string {
  const defaultSorts = input.defaultSorts ?? [...MARKET_FEED_SORTS];
  const sorts = [...new Set(input.sorts)];
  const missing = defaultSorts.filter((s) => !sorts.includes(s));
  const sortList = sorts.join(", ") || "none";
  const makeList = input.makes.length ? input.makes.join(", ") : "any";
  if (input.pageLimitHit) {
    const more =
      `Page limit hit: the provider returns at most ${input.pageRows} rows per call and the search stopped after ${input.providerCalls} calls, so more cars may exist. Search again with page=${input.lastPage + 1}, or narrow by model or year, to see more.`;
    if (missing.length) {
      return `${more} These market sorts were not read: ${missing.join(", ")}. Emit another search_listings for those sorts, or for other makes, body types, or price bands, if that part of the brief is still uncovered.`;
    }
    return `${more} Other makes, body types, or price bands were not searched. Emit every distinct search_listings still needed in this pause.`;
  }
  const complete =
    `Complete for these exact filters (${input.providerCalls} calls; sorts: ${sortList}; makes: ${makeList}).`;
  if (missing.length) {
    return `${complete} These market sorts were not read: ${missing.join(", ")}. Emit another search_listings for those sorts if that part of the brief is still uncovered.`;
  }
  return `${complete} Other makes, body types, or price bands were not searched. Emit every distinct search_listings still needed in this pause.`;
}

export function searchStrategyNote(sorts: readonly string[], defaultSorts: readonly string[] = [...MARKET_FEED_SORTS]): string {
  const missing = defaultSorts.filter((s) => !sorts.includes(s));
  if (missing.length) {
    return `This call read only: ${sorts.join(", ") || "none"}. It did not read: ${missing.join(", ")}. Cheapest-first is not used because the cheap end is placeholder, down-payment and bait asks. Emit another search_listings for the unread sort if that part of the brief is still uncovered.`;
  }
  return "Rows come from two views of the market inside the budget: newest model years and highest asks still within budget. Cheapest-first is not used because the cheap end is placeholder, down-payment and bait asks. Other makes, body types, or price bands need their own search_listings in this pause.";
}
