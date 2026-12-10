/**
 * What the search actually produced, counted from the loop's journal and the hard-limit check (live Flip 15).
 *
 * Three outcomes must never be told apart by guesswork: the listing provider refused every search (no market was
 * seen at all), the searches ran and returned no cars, and cars were found but every one broke a hard limit. Each
 * gets its own sentence with its own counts, and a provider refusal is never shown as an empty market.
 */

/** A hard-limit reason (find-hard-eligibility) in the words the shopper reads. */
export const HARD_LIMIT_PHRASE: Record<string, string> = {
  price: "priced over the budget",
  body: "not the body style asked for",
  body_unknown: "with no body style listed",
  miles: "over the mileage limit",
  year: "outside the model years",
  radius: "outside the search radius",
  make: "not one of the makes asked for",
  accident: "with a reported accident, which you ruled out",
  title_brand: "with a branded title, which you ruled out",
  price_implausible: "with an asking price that is not believable",
};

/** The journal fields this reads (Find and Resale search_listings entries share them). */
export type SearchJournalRow = {
  kind: string;
  name?: string;
  ok?: boolean;
  resultCount?: number;
  providerStatus?: number;
  providerCause?: string;
  providerError?: string;
};

export type SearchCounts = {
  /** search_listings calls the loop made. */
  searches: number;
  /** Of those, the ones the listing provider refused or could not answer (HTTP error, timeout, network). */
  providerFailures: number;
  /** Cars that came back and were checked against the hard limits. */
  found: number;
  /** Cars that passed every hard limit. */
  passedLimits: number;
  /** Similar listings just over the budget, kept for comparison, not review candidates. */
  comparisonBand?: number;
  /** Cars left out, per hard limit, largest first. Comparison-band cars are not listed here. */
  droppedByLimit: Array<{ limit: string; count: number }>;
  /** Set only when every search failed at the provider and no car came back: why, in plain words. */
  providerFailure: string | null;
  /** False when the search stopped before its cars were checked against the hard limits (passedLimits unknown). */
  limitsChecked?: boolean;
};

const EMAIL = /[^\s@"']+@[^\s@"']+\.[^\s@"']+/g;

/**
 * The provider's own short error text, from its response body's `error` field only (never any other field: the
 * body can carry account details). Emails are removed and the text is cut short.
 */
export function providerErrorText(raw: unknown): string | null {
  let body: unknown = raw;
  if (typeof raw === "string") {
    try {
      body = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const error = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).error : null;
  if (typeof error !== "string") return null;
  const text = error.replace(EMAIL, "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 160) : null;
}

function isProviderFailure(row: SearchJournalRow): boolean {
  return row.ok === false && (row.providerStatus != null || Boolean(row.providerCause));
}

/**
 * Shopper-facing: the listing source is unavailable. The provider's own text (status, quota, upgrade offers, links)
 * stays in the run journal for the technical record and never reaches consumer copy (live Resale run_4d2bd675809c45ecb960).
 */
function refusalSentence(rows: readonly SearchJournalRow[]): string {
  const n = rows.filter((r) => r.kind === "tool" && r.name === "search_listings").length;
  return `the listing source is unavailable right now (it refused ${n === 1 ? "the search" : `all ${n} searches`})`;
}

/** Counts from the journal and the hard-limit check. */
export function searchCountsFrom(input: {
  journal: readonly SearchJournalRow[];
  passedLimits: number;
  dropped: ReadonlyArray<{ reason: string }>;
  /** In-budget inventory the search returned, when that is known independently of the hard-limit lists. */
  found?: number;
  /** Similar listings just over the budget, kept for comparison. */
  comparisonBand?: number;
}): SearchCounts {
  const searches = input.journal.filter((r) => r.kind === "tool" && r.name === "search_listings");
  const providerFailures = searches.filter(isProviderFailure).length;
  const fromJournal = searches.reduce((n, r) => n + (typeof r.resultCount === "number" && Number.isFinite(r.resultCount) ? r.resultCount : 0), 0);
  const band = input.comparisonBand ?? 0;
  // When the caller already counted in-budget finds, do not inflate with journal totals
  // that may include comparison-band rows or repeat search_listings calls.
  const found =
    input.found != null
      ? input.found
      : Math.max(input.passedLimits + input.dropped.length, Math.max(0, fromJournal - band));
  const counts = new Map<string, number>();
  for (const d of input.dropped) counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
  return {
    searches: searches.length,
    providerFailures,
    found,
    passedLimits: input.passedLimits,
    comparisonBand: band > 0 ? band : undefined,
    droppedByLimit: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([limit, count]) => ({ limit, count })),
    providerFailure: searches.length > 0 && providerFailures === searches.length && found === 0 ? refusalSentence(searches) : null,
  };
}

/** Why no car could be reviewed, as the decision's fallback reason (lowercase, no final period). */
export function emptyPoolReason(counts: SearchCounts): string {
  if (counts.providerFailure) return `no cars were searched: ${counts.providerFailure}`;
  if (counts.found === 0) return counts.searches ? "the searches returned no cars" : "no search ran";
  return "no car met the hard limits";
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The counts as the shopper reads them on a run with no car: found, and left out by each limit. */
export function searchCountsLine(counts: SearchCounts): string {
  if (counts.providerFailure) {
    return `No cars could be searched: ${counts.providerFailure}. This is not an empty market; nothing was compared or chosen.`;
  }
  const searched = counts.searches ? `${plural(counts.searches, "search", "searches")} ran` : "No search ran";
  if (counts.found === 0) {
    const failed = counts.providerFailures ? ` (${counts.providerFailures} of them failed at the listing provider)` : "";
    const band = counts.comparisonBand ?? 0;
    if (band > 0) {
      return `${searched}${failed} and found ${plural(band, "car")} (0 in budget, ${band} similar listings just over the budget kept for comparison); 0 passed the hard limits.`;
    }
    return `${searched}${failed} and returned no cars.`;
  }
  if (counts.limitsChecked === false) {
    return `${searched} and found ${plural(counts.found, "car")}; the search stopped before they were checked against your limits or reviewed.`;
  }
  const dropped = counts.droppedByLimit.map((d) => `${d.count} ${HARD_LIMIT_PHRASE[d.limit] ?? "outside another hard limit"}`);
  const band = counts.comparisonBand ?? 0;
  const foundBit =
    band > 0
      ? `and found ${plural(counts.found + band, "car")} (${counts.found} in budget, ${band} similar listings just over the budget kept for comparison)`
      : `and found ${plural(counts.found, "car")}`;
  return `${searched} ${foundBit}; ${counts.passedLimits} passed the hard limits${dropped.length ? `; left out: ${dropped.join(", ")}` : ""}.`;
}

/** The prefix every in-search progress line starts with (one line, replaced as the counts grow). */
export const SEARCH_PROGRESS_PREFIX = "Still searching";

/**
 * A progress line with the search's real counts so far, from the loop's journal (live Flip 16: five minutes of
 * "Still searching — checking more listings…" with no number). Counts only what happened; never an estimate.
 */
export function searchProgressLine(input: { journal: readonly SearchJournalRow[]; carsSeen: number }): string {
  const searches = input.journal.filter((r) => r.kind === "tool" && r.name === "search_listings");
  if (searches.length === 0) return `${SEARCH_PROGRESS_PREFIX} — checking more listings…`;
  const failed = searches.filter(isProviderFailure).length;
  const evidence = input.journal.filter((r) => r.kind === "tool" && r.name !== "search_listings" && !/^submit_/.test(r.name ?? "")).length;
  return (
    `${SEARCH_PROGRESS_PREFIX} — ${plural(searches.length, "search", "searches")} so far` +
    (failed ? ` (${failed} failed at the listing provider)` : "") +
    `, ${plural(input.carsSeen, "car")} seen` +
    (evidence ? `, ${plural(evidence, "evidence lookup")}` : "") +
    "; checking more listings…"
  );
}

/** The line shown when the search ends and the screening and review start, with the search's counts. */
export function searchFinishedLine(input: {
  journal: readonly SearchJournalRow[];
  carsSeen: number;
  /** When present, the finished line uses the same in-budget / comparison-band split as the run page. */
  counts?: SearchCounts | null;
}): string {
  const searches = input.journal.filter((r) => r.kind === "tool" && r.name === "search_listings").length;
  const band = input.counts?.comparisonBand ?? 0;
  const inBudget = input.counts?.found;
  if (input.counts && band > 0 && inBudget != null) {
    return (
      `Search finished: ${plural(inBudget + band, "car")} seen in ${plural(searches, "search", "searches")}` +
      ` (${inBudget} in budget, ${band} similar listings just over the budget kept for comparison).`
    );
  }
  return `Search finished: ${plural(input.carsSeen, "car")} seen in ${plural(searches, "search", "searches")}.`;
}

/** Search counts read back from a stored run or a chat result (unknown shape); null when absent. */
export function parseSearchCounts(raw: unknown): SearchCounts | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  return {
    searches: n(r.searches),
    providerFailures: n(r.providerFailures),
    found: n(r.found),
    passedLimits: n(r.passedLimits),
    droppedByLimit: Array.isArray(r.droppedByLimit)
      ? r.droppedByLimit.flatMap((d) => (d && typeof d === "object" && typeof (d as { limit?: unknown }).limit === "string" ? [{ limit: (d as { limit: string }).limit, count: n((d as { count?: unknown }).count) }] : []))
      : [],
    providerFailure: typeof r.providerFailure === "string" ? r.providerFailure : null,
    ...(r.limitsChecked === false ? { limitsChecked: false } : {}),
    ...(n(r.comparisonBand) > 0 ? { comparisonBand: n(r.comparisonBand) } : {}),
  };
}
