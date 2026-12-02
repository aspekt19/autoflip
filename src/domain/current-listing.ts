/**
 * When several current feed rows exist for one VIN, pick one deterministically:
 * the lowest asking price, then a stable VDP/dealer tie-break. Never "first in the array".
 */
export function currentListingForVin<T extends { priceUsd?: number | null; vdp?: string | null; dealer?: string | null }>(
  listings: readonly T[],
): T | null {
  if (!listings.length) return null;
  const priced = listings.filter((row) => row.priceUsd != null && Number.isFinite(row.priceUsd) && row.priceUsd > 0);
  const pool = priced.length ? priced : [...listings];
  return [...pool].sort((a, b) => {
    const pa = a.priceUsd ?? Number.POSITIVE_INFINITY;
    const pb = b.priceUsd ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    const va = (a.vdp ?? "").toLowerCase();
    const vb = (b.vdp ?? "").toLowerCase();
    if (va !== vb) return va < vb ? -1 : 1;
    const da = (a.dealer ?? "").toLowerCase();
    const db = (b.dealer ?? "").toLowerCase();
    if (da !== db) return da < db ? -1 : 1;
    return 0;
  })[0] ?? null;
}
