/**
 * Per-graph item caps, taken from the generated graphs' own step costs (console Notes, Dec 1, 2026).
 *
 * A run stops after 50 steps. These caps are objective timing/step safety, not judgment: items go in the
 * order they arrived (search_listings first-seen order, or the caller's given order), and the graph chooses
 * within each batch. When a field is larger than the cap, later batches carry the graph's picks from the
 * earlier ones, and its choice in the last batch is the result.
 *
 * Sources: docs in /workspace/expansion-round-assess/graphs-created.md (v2 and later Ready graphs).
 */
import type { GraphName } from "./graph-registry";

/** Platform cap on visits in one graph run. */
export const GRAPH_STEP_BUDGET = 50;

export type GraphItemCap = {
  /** Most items in one run. */
  cap: number;
  /** Graph steps spent on each item (from the generator's Notes). */
  stepsPerItem: number;
  /** Setup and completion steps that do not grow with the list (from the same Notes, or 50 - stepsPerItem * overflowSize). */
  fixedSteps: number;
  /** What an "item" is. */
  unit: string;
  reason: string;
};

/**
 * F_SHORTLIST v4: one batched evidence round, then submit. The review set is at most 20
 * cars (F_TRIAGE's capacity). The 50-step budget is not spent looping one tool per car.
 * (v2 needed a cap of 10 because 5 setup + 4 per car + 3 completion made 11 cars overflow.)
 */
export const F_SHORTLIST_ITEM_CAP: GraphItemCap = {
  cap: 20,
  stepsPerItem: 1,
  fixedSteps: 20,
  unit: "car",
  reason: "F_SHORTLIST v4 requests one batched evidence round then submits. Twenty triage picks fit in one run; the 50-step budget is not spent looping one tool per car.",
};

/**
 * F_SEARCH v2: two steps per candidate fact; 22 facts need 52 steps (8 fixed). One already-found car can
 * raise several public-record facts, so the inventory sent in one run is capped well below 22. Arrival order;
 * further cars are named in the request so the graph knows they exist.
 */
export const F_SEARCH_ITEM_CAP: GraphItemCap = {
  cap: 8,
  stepsPerItem: 2,
  fixedSteps: 8,
  unit: "candidate fact (inventory cars in one run)",
  reason: "F_SEARCH v2 spends two steps per candidate fact; 22 facts need 52 steps. One run therefore sends at most 8 already-found cars to be checked.",
};

/**
 * R_SEARCH v3 (gr_fa6b24236c11538a): three steps per car (next_candidate, decide_candidate_handover,
 * record_candidate_inclusion). Even with inventory already present and an immediate finish, 14 cars
 * need 51 steps through submission (9 fixed + 3×14). Preceding searches reduce capacity further.
 * Cap 8 is step-limit safety, not judgment: 9 + 3×8 = 33, which leaves 17 steps for searches and the
 * finish tools. The graph still picks within each batch and across later batches.
 */
export const R_SEARCH_ITEM_CAP: GraphItemCap = {
  cap: 8,
  stepsPerItem: 3,
  fixedSteps: 9,
  unit: "car",
  reason: "R_SEARCH v3 spends three steps per car; 14 cars need 51 steps through submission even with no preceding search. A run therefore hands over at most 8 cars (9 + 3×8 = 33), leaving room under the 50-step limit for searches and the finish tools.",
};

/**
 * D_TRIAGE: three steps per listing during classification; 20 listings exceed the 50-step limit before
 * weighing or writing. Cap 12 leaves room for setup, weighing and the reply (4 + 3*12 + ~10 ≈ 50).
 */
export const D_TRIAGE_ITEM_CAP: GraphItemCap = {
  cap: 12,
  stepsPerItem: 3,
  fixedSteps: 14,
  unit: "listing",
  reason: "D_TRIAGE spends three steps per listing before weighing or writing; a 20-listing run exceeds the 50-step limit during classification.",
};

/**
 * F_SCREEN v1: loops a state script and a decision per car, plus parse/analyze/enforce/write/validate.
 * Live: Find#16 sent 20 cars and used 48 of 50 steps; Find#17 sent 12 cars and used 42 of 50.
 * The 2-steps-per-car sketch (3 + 2×12 + 3 ≈ 30) did not hold. Cap 10: 6 + 3×10 = 36, under 40,
 * leaving a margin under the 50-step limit (same approach as R_SCREEN's 12 + 2×16 = 44).
 */
export const F_SCREEN_ITEM_CAP: GraphItemCap = {
  cap: 10,
  stepsPerItem: 3,
  fixedSteps: 6,
  unit: "car",
  reason: "F_SCREEN v1 used 42 of 50 steps on a 12-car Find#17 run and 48 of 50 on a 20-car Find#16 run. Cap 10 (6 + 3×10 = 36) leaves a margin under 40 and under the 50-step limit.",
};

/**
 * R_SCREEN: two steps per item; 20 cars need 52 steps. Cap 16: 12 + 2*16 = 44, with room for the reply.
 */
export const R_SCREEN_ITEM_CAP: GraphItemCap = {
  cap: 16,
  stepsPerItem: 2,
  fixedSteps: 12,
  unit: "car",
  reason: "R_SCREEN spends two steps per item; a 20-car run needs 52 steps and cannot reach the final reply.",
};

/**
 * R_INTAKE: three steps per search direction plus seven setup/completion steps. 15 directions need 52 steps.
 * Cap 12: 7 + 3*12 = 43.
 */
export const R_INTAKE_ITEM_CAP: GraphItemCap = {
  cap: 12,
  stepsPerItem: 3,
  fixedSteps: 7,
  unit: "search direction",
  reason: "R_INTAKE spends three steps per direction plus seven setup/completion steps; 15 directions need 52 steps.",
};

export const GRAPH_ITEM_CAPS: Partial<Record<GraphName, GraphItemCap>> = {
  F_SHORTLIST: F_SHORTLIST_ITEM_CAP,
  F_SEARCH: F_SEARCH_ITEM_CAP,
  R_SEARCH: R_SEARCH_ITEM_CAP,
  D_TRIAGE: D_TRIAGE_ITEM_CAP,
  F_SCREEN: F_SCREEN_ITEM_CAP,
  R_SCREEN: R_SCREEN_ITEM_CAP,
  R_INTAKE: R_INTAKE_ITEM_CAP,
};

export function graphItemCap(name: GraphName): GraphItemCap | null {
  return GRAPH_ITEM_CAPS[name] ?? null;
}
