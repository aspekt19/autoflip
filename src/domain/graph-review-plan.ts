/**
 * Review every eligible car with a five-slot decide graph: a two-level knockout.
 *
 * The graph compares at most five cars per call (slots car_1..car_5). When more cars passed the hard limits, they are
 * dealt into groups of at most five, each group is one graph call (run in parallel), and the group winners meet in a
 * final call of the same graph. The final call's answer (pick, action, confidence, second, third, offer) is the
 * decision. Code only splits and counts; the graph chooses in every round.
 *
 * Split rule (general, no makes or models): the cars keep the search agent's order and are dealt round-robin, so the
 * agent's strongest candidates land in different groups instead of knocking each other out in the first round.
 * At most {@link GRAPH_REVIEW_MAX_CARS} cars are reviewed: five groups of five give at most five winners, which is
 * exactly one final call. Cars past the cap are counted and named as not reviewed.
 */

export const GRAPH_SLOTS_PER_CALL = 5;
export const GRAPH_REVIEW_MAX_GROUPS = 5;
export const GRAPH_REVIEW_MAX_CARS = GRAPH_SLOTS_PER_CALL * GRAPH_REVIEW_MAX_GROUPS;

export type GraphReviewPlan<T> = {
  /** One graph call per group; a single group means no final round is needed. */
  groups: T[][];
  /** Eligible cars past the cap, in the search agent's order: not reviewed by the graph. */
  beyondCap: T[];
};

export function planGraphReview<T>(rows: readonly T[], maxCars: number = GRAPH_REVIEW_MAX_CARS): GraphReviewPlan<T> {
  const cap = Math.max(GRAPH_SLOTS_PER_CALL, Math.min(maxCars, GRAPH_REVIEW_MAX_CARS));
  const reviewed = rows.slice(0, cap);
  const beyondCap = rows.slice(cap);
  if (reviewed.length <= GRAPH_SLOTS_PER_CALL) return { groups: reviewed.length ? [[...reviewed]] : [], beyondCap };
  const count = Math.ceil(reviewed.length / GRAPH_SLOTS_PER_CALL);
  const groups: T[][] = Array.from({ length: count }, () => []);
  reviewed.forEach((row, index) => groups[index % count]!.push(row));
  return { groups, beyondCap };
}

export type GraphReviewRound = {
  /** "group" rounds pick a winner of their cars; the "final" (or the only) round is the decision. */
  kind: "group" | "final" | "single";
  /** 1-based group number (groups only). */
  index: number | null;
  keys: string[];
  status: "ok" | "failed";
  responseId: string | null;
  pickKey: string | null;
  /** Plain reason for a failed round (timed out, unreadable answer, pick not permitted). */
  reason: string | null;
};

export type GraphReviewCoverage = {
  /** Cars that passed every hard limit. */
  eligible: number;
  /** Cars a graph round actually judged (a failed group's cars are not counted). */
  reviewed: number;
  groups: number;
  finalists: number;
  beyondCap: number;
  /** Set when the request had no time for group rounds and only the first five cars were reviewed. */
  timeLimited: boolean;
  rounds: GraphReviewRound[];
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The headline the page and the trail show: "The review graph reviewed N of M eligible cars…". */
export function graphReviewNote(c: GraphReviewCoverage): string {
  const head = `The review graph reviewed ${c.reviewed} of ${plural(c.eligible, "eligible car")}`;
  const failed = c.rounds.filter((r) => r.kind === "group" && r.status === "failed");
  const okGroups = c.groups - failed.length;
  const parts: string[] = [];
  if (c.groups > 1) {
    parts.push(
      `${head}: ${plural(c.groups, "group round")} of up to ${GRAPH_SLOTS_PER_CALL} cars` +
        (c.finalists > 1
          ? `, then a final round between the ${c.finalists} group winners.`
          : okGroups === 1
            ? `; only one group returned a winner, so that group's answer is the decision.`
            : "."),
    );
  } else if (c.timeLimited && c.eligible > c.reviewed) {
    parts.push(`${head}: not enough time was left in this request for group rounds, so only the first ${c.reviewed} in the search agent's order were compared.`);
  } else if (c.eligible > c.reviewed && c.beyondCap === 0) {
    parts.push(`${head} in one round; the graph compares at most ${GRAPH_SLOTS_PER_CALL} cars per round.`);
  } else {
    parts.push(`${head} in one round.`);
  }
  for (const round of failed) {
    parts.push(`Group ${round.index} (${plural(round.keys.length, "car")}) was not reviewed: ${round.reason ?? "the graph did not answer"}.`);
  }
  if (c.beyondCap > 0) {
    parts.push(
      `${plural(c.beyondCap, "car was", "cars were")} past the cap of ${GRAPH_REVIEW_MAX_CARS} reviewed cars per search (${GRAPH_REVIEW_MAX_GROUPS} groups of ${GRAPH_SLOTS_PER_CALL}) and ${c.beyondCap === 1 ? "is" : "are"} not reviewed; they follow the search agent's order.`,
    );
  }
  return parts.join(" ");
}

/** Per-car line for a car a group round compared that did not reach the final round. */
export const GROUP_ONLY_CAR_NOTE = "Reviewed by the graph in its group round; another car from that group went to the final.";

/** Per-car line for a card the graph never compared. */
export const NOT_REVIEWED_CAR_NOTE = "Not reviewed by the graph (past the review cap or its group round failed); shown in the search agent's order.";
