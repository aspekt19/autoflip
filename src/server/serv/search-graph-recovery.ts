/**
 * When a search-graph run fails after eligible cars were already gathered, the union
 * goes to the triage graph. Code does not rank or pick cars.
 */
export const SEARCH_STOPPED_EARLY_SHOPPER =
  "Search stopped early because a search service error occurred after cars had already been found. The picking graph is reviewing every car that already passed your brief's hard limits. We did not rank or add cars ourselves.";

export type SearchStoppedEarly = {
  reason: "service_error" | "phase_bound";
  message: string;
  cars_gathered: number;
};

export function searchStoppedEarlyNote(carsGathered: number): SearchStoppedEarly {
  return {
    reason: "service_error",
    message: SEARCH_STOPPED_EARLY_SHOPPER,
    cars_gathered: carsGathered,
  };
}

/** Intake failures and an empty eligible set stay fail-closed (nothing to hand to triage). */
export function canTriageAfterSearchGraphFailure(input: {
  step: "intake" | "search" | "verdict" | string;
  eligibleCount: number;
}): boolean {
  return input.step === "search" && input.eligibleCount > 0;
}
