/**
 * Shared feed-read policy for every Flip and market listing search.
 *
 * Never cheapest-first. The cheap end of a used-car feed is placeholder, down-payment and bait
 * prices: a live Dallas flip watch (budget $15,000) read `sort=price.asc` and got 20 cars asking
 * $1,098–$2,900, each worth three to five times that, so no honest profit could exist.
 *
 * Inventory scans (Find, Scout flip, Radar flip) read both representative sorts: newest model years,
 * then the highest asks still inside the budget. A call-capped same-model comps lookup uses one
 * non-price sort ({@link MARKET_COMPS_SORT}): price.desc systematically samples the expensive tail
 * (Find#16: typo ~$212k–$227k Taos asks became the comparison). Auto.dev cannot sort by distance.
 * Bait asks (under 60% of the same-model median, when that model has at least five priced rows) are
 * never comparables and are dropped from flip inventory.
 */
import { ASSUMPTIONS } from "./assumptions";
import { median } from "./stats";
import type { Listing } from "./types";
import { compGroupKey, type VehicleIdentity } from "./vehicle-identity";

/** Newest model years, then the highest asks still inside the budget. The only inventory sorts. */
export const MARKET_FEED_SORTS = ["vehicle.year.desc", "retailListing.price.desc"] as const;
export type MarketFeedSort = (typeof MARKET_FEED_SORTS)[number];

/** Single-call inventory read that still avoids the bait end (not for same-model comps). */
export const MARKET_FEED_SORT_ONE: MarketFeedSort = "retailListing.price.desc";

/**
 * Single-call sort for same-model comps lookups (Find top-up, Flip, Check, report).
 * Auto.dev cannot sort by distance. `vehicle.year.desc` is a provider field this app already
 * uses; the query already applies the year window and radius, so this is not a price ranking.
 */
export const MARKET_COMPS_SORT = "vehicle.year.desc";

/** True when a requested sort would rank listings by asking price (asc or desc). */
export function isPriceSort(sort: string | null | undefined): boolean {
  const key = (sort ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!key) return false;
  if (isCheapestFirstSort(sort)) return true;
  return key.includes("pricedesc") || key.includes("pricehigh") || key === "price" || key.endsWith("price");
}

/** Sort sent on a comps lookup: never a price sort; omitted or price ranks become {@link MARKET_COMPS_SORT}. */
export function compsFeedSort(requested?: string | null): string {
  const trim = requested?.trim() ?? "";
  if (!trim || isPriceSort(trim)) return MARKET_COMPS_SORT;
  return trim;
}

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

/**
 * A same-model ask this many times a tight in-scan cluster is treated as typo-high and is not a comparable.
 * Leaves room for a real spread (low-mile vs high-mile) without accepting a stray extra zero (~10×).
 */
export const INFLATED_ASK_RATIO = 4;

/** Two asks can sit in the same cluster when each is within this ratio of the cluster mid. */
export const ANCHOR_SIBLING_RATIO = 2;

/**
 * Typo-ask guard (kept after comps fetches stopped using price.desc). A representative sample can
 * still include a listing with a stray extra zero. An ask this close to 10× or 100× another
 * same-model ask is treated as that typo; 8.5–12 covers a 10× typo with ordinary listing spread,
 * and 8× is left alone so a cheap damaged car is not dropped against a clean peer. This is not a
 * sampling fix: the comps fetch itself must not sort by price.
 */
export const EXTRA_ZERO_RATIO_MIN = 8.5;
export const EXTRA_ZERO_RATIO_MAX = 12;

function isExtraZeroRatio(high: number, low: number): boolean {
  if (!(high > 0 && low > 0) || high <= low) return false;
  const ratio = high / low;
  return (
    (ratio >= EXTRA_ZERO_RATIO_MIN && ratio <= EXTRA_ZERO_RATIO_MAX) ||
    (ratio >= EXTRA_ZERO_RATIO_MIN * 10 && ratio <= EXTRA_ZERO_RATIO_MAX * 10)
  );
}

/**
 * A provider price cap for a comps lookup, from already-held same-model asking prices (the scan
 * inventory, not the unbounded top-up sample). Set only when at least two of those asks form a
 * tight cluster, so a single cheap bait subject does not cap out real market comps.
 */
export function inflatedAskPriceCap(anchorPrices: readonly number[]): number | undefined {
  const prices = anchorPrices.filter((p) => typeof p === "number" && Number.isFinite(p) && p > 0);
  if (prices.length < 2) return undefined;
  const mid = median(prices);
  if (mid == null || mid <= 0) return undefined;
  const cluster = prices.filter((p) => p <= mid * ANCHOR_SIBLING_RATIO && p * ANCHOR_SIBLING_RATIO >= mid);
  if (cluster.length < 2) return undefined;
  const clusterMid = median(cluster);
  if (clusterMid == null || clusterMid <= 0) return undefined;
  return Math.round(clusterMid * INFLATED_ASK_RATIO);
}

type PricedVin = { vin: string; priceUsd: number };

function pricedGroups(rows: readonly BaitRow[]): Map<string, PricedVin[]> {
  const groups = new Map<string, PricedVin[]>();
  for (const row of rows) {
    if (!(typeof row.priceUsd === "number" && row.priceUsd > 0) || !row.vin?.trim()) continue;
    const key = compGroupKey(row);
    const list = groups.get(key) ?? [];
    list.push({ vin: row.vin.trim().toUpperCase(), priceUsd: row.priceUsd });
    groups.set(key, list);
  }
  return groups;
}

/**
 * Same-model asks that look like a typo extra zero (~10× or ~100× another ask in the group).
 * The higher ask is dropped; the lower one is kept.
 */
export function extraZeroAskVins(rows: readonly BaitRow[]): Set<string> {
  const inflated = new Set<string>();
  for (const list of pricedGroups(rows).values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        const high = a.priceUsd >= b.priceUsd ? a : b;
        const low = a.priceUsd >= b.priceUsd ? b : a;
        if (isExtraZeroRatio(high.priceUsd, low.priceUsd)) inflated.add(high.vin);
      }
    }
  }
  return inflated;
}

/**
 * Same-model asks that must not be comparables because they are typo-high: an extra-zero ratio
 * against another ask in the group, or at or above {@link INFLATED_ASK_RATIO} times a tight
 * cluster around the subject (when the subject has at least one sibling in that band).
 */
export function inflatedAskVins(
  rows: readonly BaitRow[],
  subjectPriceUsd?: number | null,
  subjectVin?: string | null,
): Set<string> {
  const inflated = extraZeroAskVins(rows);
  const subject = typeof subjectPriceUsd === "number" && Number.isFinite(subjectPriceUsd) && subjectPriceUsd > 0
    ? subjectPriceUsd
    : null;
  if (subject == null) return inflated;
  const keep = subjectVin?.trim().toUpperCase() ?? "";
  for (const list of pricedGroups(rows).values()) {
    // The subject itself is not a sibling: a lone cheap ask must not cap out real market comps
    // (a $2,495 Corolla vs $11,500 peers is unusually low, not a typo in the peers).
    const siblings = list.filter(
      (row) =>
        row.vin !== keep &&
        row.priceUsd <= subject * ANCHOR_SIBLING_RATIO &&
        row.priceUsd * ANCHOR_SIBLING_RATIO >= subject,
    );
    const cap = inflatedAskPriceCap([subject, ...siblings.map((row) => row.priceUsd)]);
    if (cap == null) continue;
    for (const row of list) {
      if (row.vin !== keep && row.priceUsd >= cap) inflated.add(row.vin);
    }
  }
  return inflated;
}

/** Drop typo-high asks from a comparable pool. The subject VIN, if given, is kept. */
export function excludeInflatedAsks<T extends BaitRow>(
  rows: readonly T[],
  opts?: { keepVin?: string | null; subjectPriceUsd?: number | null },
): T[] {
  const inflated = inflatedAskVins(rows, opts?.subjectPriceUsd, opts?.keepVin);
  const keep = opts?.keepVin?.trim().toUpperCase() ?? "";
  if (keep) inflated.delete(keep);
  if (inflated.size === 0) return [...rows];
  return rows.filter((row) => {
    const vin = row.vin?.trim().toUpperCase();
    return !vin || !inflated.has(vin);
  });
}
