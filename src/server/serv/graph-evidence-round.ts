/**
 * Shared evidence round for a graph that first chooses which public-record checks to run,
 * then submits. Code does not choose the checks. In one pause the graph may issue many
 * function_calls; we run them in parallel, resume once with the compact tool results, and
 * then the graph submits. Bound: one evidence round, at most two.
 *
 * Wired for Find F_SHORTLIST in the shared chain. Resale R_SCREEN v2 is a no-tool text
 * graph (Resale#8 already finished without an evidence pause); this helper is ready if a
 * later screen graph asks for tools.
 */
export const GRAPH_EVIDENCE_TOOL_NAMES = [
  "get_vin_decode",
  "get_recalls_complaints",
  "get_safety_ratings",
  "get_fuel_economy",
  "get_market_comps",
] as const;

export const GRAPH_SUBMIT_TOOL_NAMES = ["submit_picks", "submit_nothing_fits"] as const;

/** Preferred: one evidence pause, then a submit pause. A second evidence pause is the bound. */
export const GRAPH_EVIDENCE_MAX_ROUNDS = 2;

/** Pauses needed for two evidence rounds plus one submit. */
export const GRAPH_EVIDENCE_THEN_SUBMIT_MAX_PAUSES = GRAPH_EVIDENCE_MAX_ROUNDS + 1;

export const CHAIN_SHORTLIST_TOOL_NAMES = [
  ...GRAPH_EVIDENCE_TOOL_NAMES,
  ...GRAPH_SUBMIT_TOOL_NAMES,
] as const;

export const CHAIN_SHORTLIST_REPLY_FORMAT =
  "First pause: request every evidence check you need in one batch (all function_calls at once) using get_vin_decode, get_recalls_complaints, get_safety_ratings, get_fuel_economy and/or get_market_comps. After the resume with those results, finish the run by calling exactly one of submit_picks or submit_nothing_fits. Do not call submit_nothing_fits because check_evidence starts empty or because you have not yet requested evidence.";

export function isEvidenceToolName(name: string): boolean {
  return (GRAPH_EVIDENCE_TOOL_NAMES as readonly string[]).includes(name);
}

export function isSubmitToolName(name: string): boolean {
  return (GRAPH_SUBMIT_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Count one evidence pause (many tool calls in parallel still count as one round).
 * After GRAPH_EVIDENCE_MAX_ROUNDS, further evidence tools get an honest budget error
 * instead of another provider call; the graph should then submit.
 */
export function beginEvidenceRoundCounter() {
  let rounds = 0;
  let inFlight = 0;
  return {
    get rounds() {
      return rounds;
    },
    /** Call when an evidence tool in the current pause starts (sync, before any await). */
    noteEvidenceToolStart(): { round: number; started: boolean } {
      const started = inFlight === 0;
      if (started) rounds += 1;
      inFlight += 1;
      return { round: rounds, started };
    },
    noteEvidenceToolEnd(): void {
      inFlight = Math.max(0, inFlight - 1);
    },
    overBudget(): boolean {
      return rounds > GRAPH_EVIDENCE_MAX_ROUNDS;
    },
  };
}
