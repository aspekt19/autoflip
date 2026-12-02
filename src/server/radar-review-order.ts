/**
 * Deal Radar review order: D_TRIAGE chooses the cars, or the check fails closed.
 * Code may sort by price gap only when graphs are not the mode (legacy path).
 */
export function chooseRadarReviewRows<T>(input: {
  rows: T[];
  graphConfigured: boolean;
  graphOnly: boolean;
  hasServKey: boolean;
  triage: { ok: true; ranked: T[] } | { ok: false; error?: string } | null;
  codeRank: (rows: T[]) => T[];
}): { ranked: T[]; triageFailed: boolean; usedCodeRank: boolean; note?: string } {
  if (input.rows.length === 0) {
    return { ranked: [], triageFailed: false, usedCodeRank: false };
  }
  if (input.graphConfigured && input.hasServKey && input.triage) {
    if (input.triage.ok) return { ranked: input.triage.ranked, triageFailed: false, usedCodeRank: false };
    return {
      ranked: [],
      triageFailed: true,
      usedCodeRank: false,
      note: `Radar triage graph did not answer (${input.triage.error ?? "no decision"}); no car was reviewed and all stay eligible for the next check.`,
    };
  }
  if (input.graphConfigured || input.graphOnly) {
    return {
      ranked: [],
      triageFailed: true,
      usedCodeRank: false,
      note: "Radar triage graph is required in graph-only mode; no car was ranked in code and all stay eligible for the next check.",
    };
  }
  return { ranked: input.codeRank(input.rows), triageFailed: false, usedCodeRank: true };
}
