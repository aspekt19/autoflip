/**
 * Shared SERV graph chain for every mode under SERV_GRAPH_ONLY.
 *
 * Find:   F_INTAKE → F_SEARCH → F_TRIAGE → F_SCREEN → F_DECIDE
 * Resale: R_INTAKE → R_SEARCH → R_TRIAGE → R_SCREEN → R_DECIDE
 * Radar:  D_TRIAGE → D_ALERT
 * Check:  C_CHECK
 *
 * Only the graph slots, the confirmed brief, and profit-vs-fit inputs differ.
 * Code executes tools, does arithmetic, enforces hard limits, validates format,
 * and chains the graphs. It does not judge, rank, pad, or fall back to a pick.
 *
 * Bounds (new runs, not an open loop):
 *   search:    1 new + SERV_GRAPH_SEARCH_MAX_RESUMES resumes (default 2)
 *   triage:    1 new + 1 retry
 *   screen:    1 new + 2 resumes (evidence tools only). Never a fresh shortlist
 *              run just because submit_picks did not land.
 *   decide:    1 new run
 */
import { screenHardLimits, type FindEligibilityContext } from "@/domain/find-hard-eligibility";
import { searchCountsFrom, type SearchCounts, type SearchJournalRow } from "@/domain/search-outcome";
import type { Listing } from "@/domain/types";
import { GRAPH_SEARCH_MAX_RESUMES } from "@/server/serv/search-phase";
import type { GraphMode, GraphName } from "@/server/serv/graph-registry";

export const GRAPH_CHAIN_SLOTS: Readonly<Record<GraphMode, readonly GraphName[]>> = {
  find: ["F_INTAKE", "F_SEARCH", "F_TRIAGE", "F_SCREEN", "F_DECIDE"],
  resale: ["R_INTAKE", "R_SEARCH", "R_TRIAGE", "R_SCREEN", "R_DECIDE"],
  radar: ["D_TRIAGE", "D_ALERT"],
  check: ["C_CHECK"],
};

/** Most new-run HTTP calls allowed for one screen graph (F_SCREEN / R_SCREEN) in a single product run. */
export const GRAPH_SCREEN_MAX_NEW_RUNS = 2;
/** Evidence-tool resumes on that one screen run. */
export const GRAPH_SCREEN_MAX_RESUMES = 2;
/** Triage: one new run plus one retry (truncated JSON / unbilled 502). */
export const GRAPH_TRIAGE_MAX_NEW_RUNS = 2;
/** Decide: a single new run. */
export const GRAPH_DECIDE_MAX_NEW_RUNS = 1;

export function graphChainSlots(mode: GraphMode): readonly GraphName[] {
  return GRAPH_CHAIN_SLOTS[mode];
}

export function isChainGraphSlot(mode: GraphMode, name: string | null | undefined): boolean {
  const slot = name?.trim().toUpperCase() ?? "";
  return (GRAPH_CHAIN_SLOTS[mode] as readonly string[]).includes(slot);
}

export type GraphRoundCount = {
  graphName: string;
  newRuns: number;
  resumes: number;
};

export type GraphRoundBound = {
  ok: boolean;
  /** Present when a slot exceeded its bound. */
  error?: string;
};

/**
 * Hard caps for new graph runs under SERV_GRAPH_ONLY. A Select/shortlist loop that
 * starts a fresh run on every miss (Find#8: 24 screen new runs) is out of bounds.
 */
export function graphRoundBounds(mode: GraphMode): Record<string, { maxNew: number; maxResumes: number }> {
  const searchResumes = GRAPH_SEARCH_MAX_RESUMES;
  if (mode === "find") {
    return {
      F_SEARCH: { maxNew: 1, maxResumes: searchResumes },
      F_TRIAGE: { maxNew: GRAPH_TRIAGE_MAX_NEW_RUNS, maxResumes: 0 },
      F_SCREEN: { maxNew: GRAPH_SCREEN_MAX_NEW_RUNS, maxResumes: GRAPH_SCREEN_MAX_RESUMES },
      F_DECIDE: { maxNew: GRAPH_DECIDE_MAX_NEW_RUNS, maxResumes: 0 },
    };
  }
  if (mode === "resale") {
    return {
      R_SEARCH: { maxNew: 1, maxResumes: searchResumes },
      R_TRIAGE: { maxNew: GRAPH_TRIAGE_MAX_NEW_RUNS, maxResumes: 0 },
      R_SCREEN: { maxNew: GRAPH_SCREEN_MAX_NEW_RUNS, maxResumes: GRAPH_SCREEN_MAX_RESUMES },
      R_DECIDE: { maxNew: GRAPH_DECIDE_MAX_NEW_RUNS, maxResumes: 0 },
    };
  }
  if (mode === "radar") {
    return {
      D_TRIAGE: { maxNew: GRAPH_TRIAGE_MAX_NEW_RUNS, maxResumes: 0 },
      D_ALERT: { maxNew: GRAPH_DECIDE_MAX_NEW_RUNS, maxResumes: 0 },
    };
  }
  return {
    C_CHECK: { maxNew: GRAPH_DECIDE_MAX_NEW_RUNS, maxResumes: 0 },
  };
}

export function checkGraphRoundBounds(
  mode: GraphMode,
  rounds: readonly GraphRoundCount[],
): GraphRoundBound {
  const caps = graphRoundBounds(mode);
  const slots = new Set(graphChainSlots(mode) as readonly string[]);
  for (const row of rounds) {
    const name = row.graphName.trim().toUpperCase();
    if (!slots.has(name)) {
      return { ok: false, error: `unexpected graph slot ${name} in ${mode} chain` };
    }
    const cap = caps[name];
    if (!cap) continue;
    if (row.newRuns > cap.maxNew) {
      return {
        ok: false,
        error: `${name} started ${row.newRuns} new runs; the ${mode} chain allows at most ${cap.maxNew}`,
      };
    }
    if (row.resumes > cap.maxResumes) {
      return {
        ok: false,
        error: `${name} resumed ${row.resumes} times; the ${mode} chain allows at most ${cap.maxResumes}`,
      };
    }
  }
  return { ok: true };
}

export type ChainTrailRow = {
  graphName: GraphName | string;
  graphId?: string | null;
  runId?: string | null;
  responseId?: string | null;
  callKind?: "new" | "resume" | null;
};

export { graphTrailSentence } from "@/domain/graph-trail-sentence";

/** True when every trail row is a named chain slot for this mode (no bare step=select loops). */
export function trailRowsAreChainSlots(mode: GraphMode, rows: readonly ChainTrailRow[]): boolean {
  if (rows.length === 0) return false;
  return rows.every((row) => isChainGraphSlot(mode, row.graphName) && Boolean(row.graphName));
}

/**
 * Honest Find/Resale search counts from the same hard-limit screen the graphs already log.
 * In-budget inventory is `found`; comparison-band cars are not counted as finds.
 * Never reports passed=0 when the screen has already counted passing cars.
 */
export function searchCountsFromHardLimits(input: {
  journal: readonly SearchJournalRow[];
  listings: Iterable<Listing & { marketBand?: "inventory" | "comps" }>;
  eligibility?: FindEligibilityContext | null;
}): SearchCounts {
  const listings = [...input.listings];
  const screen = screenHardLimits(listings, input.eligibility);
  const compVins = new Set(
    listings
      .filter((row) => row.marketBand === "comps")
      .map((row) => (typeof row.vin === "string" ? row.vin.trim().toUpperCase() : ""))
      .filter(Boolean),
  );
  return searchCountsFrom({
    journal: input.journal,
    passedLimits: screen.passed,
    dropped: screen.dropped.filter((d) => !compVins.has(d.vin)).map((d) => ({ reason: d.reason })),
    found: screen.inventory,
    comparisonBand: screen.comps,
  });
}
