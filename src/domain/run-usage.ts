/**
 * What one run used: each graph call's usage exactly as the API returned it, and the auto.dev calls the run made.
 * Nothing here is priced by us. A cost is shown only when the API itself returned a numeric cost or credits field.
 */

export type ServCallTokens = {
  input: number | null;
  output: number | null;
  total: number | null;
  reasoning: number | null;
  cached: number | null;
};

export type ServCallUsage = {
  responseId: string | null;
  /** The platform's own run id (response header), when sent. */
  graphRunId: string | null;
  graphId: string;
  callKind: "new" | "resume";
  httpStatus: number | null;
  durationMs: number;
  /** The `usage` object as returned (null when the response had none). */
  usage: Record<string, unknown> | null;
  tokens: ServCallTokens | null;
  /** A numeric cost or credits value the response carried, and the field it came from; both null when none was sent. */
  cost: number | null;
  costField: string | null;
  /** Response headers whose names mention cost, credit, usage or billing, as sent. */
  headers: Record<string, string> | null;
};

export type AutodevCounts = {
  listingsSearchLive: number;
  listingsSearchCached: number;
  listingsSearchFailed: number;
  zipLookups: number;
};

export type RunUsage = {
  /** The run id every call of this run is logged under. */
  runId: string;
  serv: ServCallUsage[];
  autodev: AutodevCounts;
};

export const EMPTY_AUTODEV: AutodevCounts = { listingsSearchLive: 0, listingsSearchCached: 0, listingsSearchFailed: 0, zipLookups: 0 };

export type RunUsageView = {
  servCalls: number;
  /** Calls whose response carried a usage object. */
  callsWithUsage: number;
  tokens: ServCallTokens;
  /** Sum of the cost the API returned, only when every call that reported usage also reported a cost. */
  cost: number | null;
  costField: string | null;
  costNote: string;
  autodev: AutodevCounts & { listingsSearches: number };
  calls: Array<{ responseId: string | null; graphId: string; callKind: "new" | "resume"; totalTokens: number | null; cost: number | null }>;
};

function sum(values: ReadonlyArray<number | null | undefined>): number {
  let total = 0;
  for (const v of values) if (typeof v === "number" && Number.isFinite(v)) total += v;
  return total;
}

export function summarizeRunUsage(usage: RunUsage): RunUsageView {
  const rows = usage.serv;
  const withUsage = rows.filter((r) => r.usage != null || r.tokens != null || r.cost != null);
  const costed = withUsage.filter((r) => r.cost != null);
  const fields = [...new Set(costed.map((r) => r.costField).filter((f): f is string => Boolean(f)))];
  const complete = withUsage.length > 0 && costed.length === withUsage.length;
  const cost = complete ? sum(costed.map((r) => r.cost)) : null;
  const costNote = complete
    ? `Cost as the API returned it${fields.length ? ` (${fields.join(", ")})` : ""}, summed over ${costed.length} call${costed.length === 1 ? "" : "s"}.`
    : costed.length > 0
      ? `The API returned a cost on ${costed.length} of ${withUsage.length} calls with usage; no total is shown.`
      : withUsage.length > 0
        ? "The API returned token counts only, no cost or credits field, so the cost is unknown."
        : "The API returned no usage for these calls, so the cost is unknown.";
  const a = usage.autodev;
  return {
    servCalls: rows.length,
    callsWithUsage: withUsage.length,
    tokens: {
      input: sum(rows.map((r) => r.tokens?.input)),
      output: sum(rows.map((r) => r.tokens?.output)),
      total: sum(rows.map((r) => r.tokens?.total)),
      reasoning: sum(rows.map((r) => r.tokens?.reasoning)),
      cached: sum(rows.map((r) => r.tokens?.cached)),
    },
    cost,
    costField: complete && fields.length === 1 ? fields[0]! : null,
    costNote,
    autodev: { ...a, listingsSearches: a.listingsSearchLive + a.listingsSearchCached + a.listingsSearchFailed },
    calls: rows.map((r) => ({ responseId: r.responseId, graphId: r.graphId, callKind: r.callKind, totalTokens: r.tokens?.total ?? null, cost: r.cost })),
  };
}

/** Read a stored value back as a RunUsage (null when it is not one). */
export function parseRunUsage(raw: unknown): RunUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.runId !== "string" || !Array.isArray(r.serv)) return null;
  const a = (r.autodev && typeof r.autodev === "object" ? r.autodev : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  return {
    runId: r.runId,
    serv: r.serv.filter((row): row is ServCallUsage => Boolean(row) && typeof row === "object" && typeof (row as ServCallUsage).graphId === "string"),
    autodev: {
      listingsSearchLive: n(a.listingsSearchLive),
      listingsSearchCached: n(a.listingsSearchCached),
      listingsSearchFailed: n(a.listingsSearchFailed),
      zipLookups: n(a.zipLookups),
    },
  };
}

export function hasRunUsage(usage: RunUsage | null | undefined): usage is RunUsage {
  if (!usage) return false;
  const a = usage.autodev;
  return usage.serv.length > 0 || a.listingsSearchLive + a.listingsSearchCached + a.listingsSearchFailed + a.zipLookups > 0;
}

/** The developer-view lines for a run's usage. Numbers are the API's own; nothing is priced here. */
export function runUsageLines(view: RunUsageView): string[] {
  const n = (v: number | null) => (v ?? 0).toLocaleString("en-US");
  const t = view.tokens;
  const lines = [
    view.callsWithUsage > 0
      ? `Graph calls: ${view.servCalls}. Tokens: ${n(t.total)} total (${n(t.input)} in, ${n(t.output)} out, ${n(t.reasoning)} reasoning, ${n(t.cached)} cached input).`
      : `Graph calls: ${view.servCalls}. No usage was returned.`,
    view.cost != null ? `Cost: ${view.cost}. ${view.costNote}` : `Cost: unknown. ${view.costNote}`,
  ];
  const a = view.autodev;
  if (a.listingsSearches + a.zipLookups > 0) {
    lines.push(`Listing searches: ${a.listingsSearches} (${a.listingsSearchLive} live, ${a.listingsSearchCached} cached, ${a.listingsSearchFailed} failed). ZIP lookups: ${a.zipLookups}.`);
  }
  return lines;
}
