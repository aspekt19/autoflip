/**
 * The evidence stage Find and Flip share (live Find 19): every car a search saw is matched on its VIN-decoded
 * identity, and cars with too few same-model listings get extra same-model listings from the listing provider.
 * Both modes run the same code; they differ only in which cars are candidates (Flip: every eligible car;
 * Find: the cars the shopper may be shown). Extra listings are pricing data only, never candidates.
 */
import { inflatedAskPriceCap } from "@/domain/listing-feed-policy";
import { THIN_COMPARISON_BELOW } from "@/domain/price-risk";
import type { Listing } from "@/domain/types";
import { comparablesIndex, identityKey, isDecodableVin, withIdentity } from "@/domain/vehicle-identity";
import type { VinIdentityResolver } from "@/io/vin-identity";
import {
  RESALE_COMPS_MAX_GROUPS,
  RESALE_COMPS_YEAR_SPAN,
  type ResaleCompsFetcher,
  type ResaleCompsGroup,
} from "@/server/resale-comps";

/**
 * Decode every priced listing the scan holds that is not decoded yet (candidates first), so everything is matched
 * on the decode. A VIN vPIC gave no answer for (failed POST, cap or time spent) keeps what it had: never stamped as
 * "does not decode" (live Flip 16 and Find 19: the pick lost its decode and with it every comp).
 */
export async function decodeScanIdentity(
  listingsByVin: ReadonlyMap<string, Listing>,
  identity: VinIdentityResolver,
  candidateVins?: ReadonlySet<string> | null,
): Promise<Map<string, Listing>> {
  const todo = [...listingsByVin.values()].filter(
    (l) => l.vin && !l.vehicleIdentity && typeof l.priceUsd === "number" && l.priceUsd > 0 && isDecodableVin(l.vin),
  );
  const candidateFirst = (l: Listing) => (!candidateVins || candidateVins.has(l.vin.trim().toUpperCase()) ? 0 : 1);
  const ordered = [...todo].sort((a, b) => candidateFirst(a) - candidateFirst(b));
  const identities = ordered.length ? await identity.resolve(ordered.map((l) => l.vin)) : new Map();
  const stamped = new Map<string, Listing>();
  for (const [vin, listing] of listingsByVin) {
    const key = listing.vin.trim().toUpperCase();
    stamped.set(vin, identities.has(key) ? withIdentity(listing, identities.get(key) ?? null) : listing);
  }
  return stamped;
}

/** One car that may need extra same-model listings; `wide` = the last widening step (already tried once). */
export type CompsGroupRow = { vin: string; listing: Listing; wide?: boolean };

/**
 * Same-model comps groups for cars in the order given (the caller's priority). One group per decoded identity and
 * year window; at most {@link RESALE_COMPS_MAX_GROUPS}. In identity mode a car whose VIN did not decode gets none.
 */
export function buildSameModelCompsGroups(
  rows: readonly CompsGroupRow[],
  opts?: { requireIdentity?: boolean; maxGroups?: number },
): ResaleCompsGroup[] {
  const maxGroups = opts?.maxGroups ?? RESALE_COMPS_MAX_GROUPS;
  const groups: ResaleCompsGroup[] = [];
  const sameWords = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  for (const row of rows) {
    const { year } = row.listing;
    const identity = row.listing.vehicleIdentity ?? null;
    if (opts?.requireIdentity && !identity) continue;
    // The provider query uses the decode's make/model (listing spelling only where it is the same words in other case).
    const make = identity ? (sameWords(identity.make, row.listing.make) ? row.listing.make : identity.make) : row.listing.make;
    const model = identity ? (sameWords(identity.model, row.listing.model) ? row.listing.model : identity.model) : row.listing.model;
    if (!make || !model || !Number.isFinite(year)) continue;
    const vin = row.vin.toUpperCase();
    const groupKey = identity ? identityKey(identity) : `${make.trim().toLowerCase()}|${model.trim().toLowerCase()}`;
    const wide = row.wide === true;
    const shared = groups.find(
      (g) => g.identityKey === groupKey && year >= g.yearMin && year <= g.yearMax && (g.wideRadius === true) === wide,
    );
    if (shared) {
      if (!shared.vins.includes(vin)) shared.vins.push(vin);
      continue;
    }
    if (groups.length >= maxGroups) continue;
    groups.push({
      make,
      model,
      identityKey: groupKey,
      yearMin: year - RESALE_COMPS_YEAR_SPAN,
      yearMax: year + RESALE_COMPS_YEAR_SPAN,
      vins: [vin],
      ...(wide ? { wideRadius: true } : {}),
    });
  }
  return groups;
}

/**
 * Stamp each comps group with a provider price cap from already-held same-model asking prices
 * (VIN-decoded identity only). A tight cluster of in-scan asks, not the unbounded top-up sample,
 * is the anchor so a price.desc fetch cannot fill the pool with typo-high (~10×) listings.
 */
export function withCompsPriceCaps(
  groups: readonly ResaleCompsGroup[],
  listings: readonly Listing[],
): ResaleCompsGroup[] {
  return groups.map((group) => {
    const prices = listings
      .filter((row) => {
        if (!(typeof row.priceUsd === "number" && row.priceUsd > 0)) return false;
        if (!row.vehicleIdentity) return false;
        return identityKey(row.vehicleIdentity) === group.identityKey;
      })
      .map((row) => row.priceUsd as number);
    const priceMaxUsd = inflatedAskPriceCap(prices);
    return priceMaxUsd != null ? { ...group, priceMaxUsd } : group;
  });
}

export type SameModelCompsReport = {
  skipped: string | null;
  /** `failure`: why a lookup returned nothing (the fetcher's own message, e.g. "no search ZIP"). */
  groups: Array<{ label: string; compsFound: number; source: "cache" | "live" | "failed"; failure?: string }>;
  autodevCalls: number;
};

/**
 * Extra same-model listings for candidates the scan compares against fewer than {@link THIN_COMPARISON_BELOW}
 * similar cars (the same bar Flip uses). Returns only listings the scan did not already hold.
 */
export async function topUpSameModelComps(input: {
  candidates: readonly Listing[];
  pool: readonly Listing[];
  fetchComps: ResaleCompsFetcher;
  budgetMs: number;
}): Promise<{ comps: Listing[]; report: SameModelCompsReport }> {
  const comparables = comparablesIndex([...input.pool]);
  const thin = input.candidates.filter((car) => {
    const vin = car.vin?.trim().toUpperCase();
    if (!vin || !car.vehicleIdentity) return false;
    const similar = comparables(car).filter((row) => row.vin?.trim().toUpperCase() !== vin && row.priceUsd != null);
    return similar.length < THIN_COMPARISON_BELOW;
  });
  const groups = withCompsPriceCaps(
    buildSameModelCompsGroups(
      thin.map((listing) => ({ vin: listing.vin, listing })),
      { requireIdentity: true },
    ),
    [...input.candidates, ...input.pool],
  );
  if (groups.length === 0) {
    return {
      comps: [],
      report: { skipped: thin.length ? "no candidate had a decoded VIN to match on" : "every candidate already has enough similar listings", groups: [], autodevCalls: 0 },
    };
  }
  const fetched = await input.fetchComps(groups, { budgetMs: input.budgetMs });
  const known = new Set(input.pool.map((l) => l.vin?.trim().toUpperCase()).filter(Boolean));
  const comps: Listing[] = [];
  for (const r of fetched.results) {
    for (const l of r.listings) {
      const vin = l.vin?.trim().toUpperCase();
      if (!vin || known.has(vin)) continue;
      known.add(vin);
      comps.push(l);
    }
  }
  return {
    comps,
    report: {
      skipped: null,
      groups: fetched.results.map((r) => ({
        label: `${r.group.yearMin}-${r.group.yearMax} ${r.group.make} ${r.group.model}`,
        compsFound: r.listings.length,
        source: r.source,
        ...(r.source === "failed" && r.message ? { failure: r.message } : {}),
      })),
      autodevCalls: fetched.calls,
    },
  };
}
