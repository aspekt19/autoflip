/**
 * Structured Deal Radar criteria taken from a stored Find run.
 * New runs also store formEdits; older runs only have the clarification lines
 * Find chat already writes ("Budget $30,000 …", "Location 75201 · 50 mi").
 */

export type RunWatchCriteria = {
  priceMax: number;
  zip: string;
  radiusMiles: number | null;
};

export function watchCriteriaFromRunClarifications(lines: readonly string[]): RunWatchCriteria | null {
  let priceMax: number | null = null;
  let zip: string | null = null;
  let radiusMiles: number | null = null;
  for (const line of lines) {
    const budget = line.match(/Budget\s+\$([0-9,]+)/i);
    if (budget) {
      const n = Number(budget[1].replace(/,/g, ""));
      if (Number.isFinite(n) && n > 0) priceMax = Math.round(n);
    }
    const loc = line.match(/Location\s+(\d{5})(?:\s*[·•]\s*(\d+)\s*mi)?/i);
    if (loc) {
      zip = loc[1];
      if (loc[2]) {
        const r = Number(loc[2]);
        if (Number.isFinite(r) && r > 0) radiusMiles = Math.round(r);
      }
    }
  }
  if (priceMax == null || !zip) return null;
  return { priceMax, zip, radiusMiles };
}
