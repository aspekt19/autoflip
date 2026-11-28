/**
 * Shared feed-read policy for every Flip and market listing search.
 *
 * Never cheapest-first. The cheap end of a used-car feed is placeholder, down-payment and bait
 * prices: a live Dallas flip watch (budget $15,000) read `sort=price.asc` and got 20 cars asking
 * $1,098–$2,900, each worth three to five times that, so no honest profit could exist.
 *
 * Inventory scans (Find, Scout flip, Radar flip) read both representative sorts: newest model years,
 * then the highest asks still inside the budget. A call-capped comps lookup uses a single non-bait
 * sort (highest ask) so it still costs one call. Bait asks (under 60% of the same-model median, when
 * that model has at least five priced rows) are never comparables and are dropped from flip inventory.
 */
import { ASSUMPTIONS } from "./assumptions";
import { median } from "./stats";
import type { Listing } from "./types";
import { compGroupKey, type VehicleIdentity } from "./vehicle-identity";

/** Newest model years, then the highest asks still inside the budget. The only inventory sorts. */
export const MARKET_FEED_SORTS = ["vehicle.year.desc", "retailListing.price.desc"] as const;
export type MarketFeedSort = (typeof MARKET_FEED_SORTS)[number];

/** Single-call read that still avoids the bait end (comps and other cap-bound lookups). */
export const MARKET_FEED_SORT_ONE: MarketFeedSort = "retailListing.price.desc";

/** A group needs this many priced rows before an ask can be called bait (same floor as a known profit). */
export const BAIT_ASK_MIN_GROUP = 5;

export function isCheapestFirstSort(sort: string | null | undefined): boolean {
  const key = (sort ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!key) return false;
  return (
    key === "priceasc" ||
    key === "pricedasc" ||
    key === "cheapest" ||
    key === "lowestprice" ||
    key === "priceascending" ||
    key === "cheapestfirst"
  );
}

/**
 * Asks that must not be comparables, and must not fill a flip inventory: under
 * {@link ASSUMPTIONS.suspiciousPriceRatio} of the same-model group's median, when that group has
 * at least {@link BAIT_ASK_MIN_GROUP} priced rows. A thinner group cannot say what is normal.
 */
type BaitRow = { make: string; model: string; priceUsd: number | null; vin?: string | null; vehicleIdentity?: VehicleIdentity | null };
export function baitVins(rows: readonly BaitRow[]): Set<string> {
  const groups = new Map<string, BaitRow[]>();
  for (const row of rows) {
    if (!(typeof row.priceUsd === "number" && row.priceUsd > 0)) continue;
    const key = compGroupKey(row);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const bait = new Set<string>();
  for (const list of groups.values()) {
    if (list.length < BAIT_ASK_MIN_GROUP) continue;
    const mid = median(list.map((row) => row.priceUsd as number));
    if (mid == null) continue;
    for (const row of list) {
      if ((row.priceUsd as number) < mid * ASSUMPTIONS.suspiciousPriceRatio && row.vin) {
        bait.add(row.vin.trim().toUpperCase());
      }
    }
  }
  return bait;
}

/** Drop bait asks from a flip inventory or a comparable pool. The subject VIN, if given, is kept. */
export function excludeBaitAsks<T extends BaitRow>(rows: readonly T[], keepVin?: string | null): T[] {
  const bait = baitVins(rows);
  const keep = keepVin?.trim().toUpperCase() ?? "";
  if (keep) bait.delete(keep);
  if (bait.size === 0) return [...rows];
  return rows.filter((row) => {
    const vin = row.vin?.trim().toUpperCase();
    return !vin || !bait.has(vin);
  });
}
