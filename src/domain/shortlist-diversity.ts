/**
 * Keep a capped list varied. A feed sorted by newest and highest ask returns many listings of whatever model a
 * dealer group has just stocked, and a cap that keeps the first N then shows one model and hides every other.
 * Rows are grouped by the VIN-decoded make and model (never a model-name list), each group is held to
 * `perGroup` rows on the first pass, and any room left is filled in the original order. The order of the
 * returned rows is the order they came in.
 */
export function pickDiverse<T>(
  rows: readonly T[],
  options: { limit: number; perGroup: number; groupOf: (row: T) => string },
): T[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (rows.length <= limit) return [...rows];
  const perGroup = Math.max(1, Math.floor(options.perGroup));
  const taken = new Set<number>();
  const counts = new Map<string, number>();
  rows.forEach((row, index) => {
    if (taken.size >= limit) return;
    const group = options.groupOf(row);
    const used = counts.get(group) ?? 0;
    if (used >= perGroup) return;
    counts.set(group, used + 1);
    taken.add(index);
  });
  rows.forEach((_, index) => {
    if (taken.size < limit) taken.add(index);
  });
  return rows.filter((_, index) => taken.has(index));
}
