/**
 * Bounded search phase for Find and Resale: the search graph returns a plan,
 * code runs every requested search in parallel, then the union goes to triage.
 * Code does not rank or pick cars. Default: one new run + two resumes (three
 * round trips). A further resume or a rotated third search run is refused.
 */
import type { SearchStoppedEarly } from "./search-graph-recovery";

/** Most resumes after the opening search-graph run. Override with SERV_GRAPH_SEARCH_MAX_RESUMES (0–8). */
export const GRAPH_SEARCH_MAX_RESUMES = 2;

/** Most F_SEARCH / R_SEARCH runs in one loop. A second (rotated) run is refused; gathered cars go to triage. */
export const GRAPH_SEARCH_MAX_RUNS = 1;

export const SEARCH_PHASE_BOUND_ERROR = "search_phase_bound";

export const SEARCH_PHASE_BOUND_SHOPPER =
  "Search finished its planned rounds. The picking graph is reviewing every car that already passed your brief's hard limits. We did not rank or add cars ourselves.";

export const SEARCH_PHASE_FINISHED_SUMMARY =
  "Search finished. The picking graph chose which matching cars to review.";

export const SEARCH_PHASE_NONE_PICKED_SUMMARY =
  "Search finished. The picking graph found no cars worth a careful review.";

export function graphSearchMaxResumes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SERV_GRAPH_SEARCH_MAX_RESUMES?.trim();
  if (!raw) return GRAPH_SEARCH_MAX_RESUMES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 8 ? n : GRAPH_SEARCH_MAX_RESUMES;
}

/** After a graph reply that has already used `pauses` tool pauses, stop instead of resuming again. */
export function searchPhaseShouldEnd(pauses: number, maxResumes: number = GRAPH_SEARCH_MAX_RESUMES): boolean {
  return pauses > maxResumes;
}

/** Do not start a resume whose already-used pause count is past the cap. */
export function searchPhaseShouldRefuseResume(
  planPauses: number,
  maxResumes: number = GRAPH_SEARCH_MAX_RESUMES,
): boolean {
  return planPauses > maxResumes;
}

export function searchPhaseBoundNote(carsGathered: number): SearchStoppedEarly {
  return {
    reason: "phase_bound",
    message: SEARCH_PHASE_BOUND_SHOPPER,
    cars_gathered: carsGathered,
  };
}

/** Contract sent on every new F_SEARCH / R_SEARCH run so the graph can plan in one pause. */
export function searchPhaseRequestField(maxResumes: number = GRAPH_SEARCH_MAX_RESUMES): Record<string, unknown> {
  return {
    max_resumes: maxResumes,
    max_round_trips: 1 + maxResumes,
    contract:
      "Emit every distinct search_listings you still need in this pause. One call covers only the filters you send, not other makes, body types, price bands, or unread sorts. Our software runs those searches in parallel and builds one compact table. After at most this many resumes the picking graph reviews the gathered cars. Do not pick cars, do not rank them, and do not expect raw listing history on the next run.",
  };
}
