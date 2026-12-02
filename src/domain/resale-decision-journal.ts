/**
 * User-facing decision journal for Resale search and Deal Radar runs.
 * Every step records a SERV (or code) decision with provenance — never invented content.
 */

export type ResaleJournalActor = "SERV" | "code";

export type ResaleJournalStepKind =
  | "plan_search"
  | "triage"
  | "deep_check"
  | "reject"
  | "rank"
  /** One round of the review graph's knockout (a group of up to five cars) that was not the deciding round. */
  | "review_round"
  | "pick"
  | "challenge"
  | "stop_or_widen"
  | "fallback";

export type ResaleJournalStep = {
  id: string;
  kind: ResaleJournalStepKind;
  actor: ResaleJournalActor;
  /** What was decided. */
  decided: string;
  /** Why — must not invent numbers; cite evidence ids. */
  why: string;
  /** Inputs / evidence ids considered. */
  inputsUsed: string[];
  /** Highlight when the pick or shortlist changed. */
  changed: string | null;
  model: string | null;
  /** SERV graph name when this step is one graph call (R_INTAKE, R_DECIDE, …). */
  graphName?: string | null;
  responseId: string | null;
  /** Graph run id when it differs from responseId (OpenServ x-openserv-request-id). */
  runId?: string | null;
  recordedAt: string;
  /** Present when SERV output was rejected by code validation, or the call failed. */
  rejected: string | null;
  /** Code safety rules lowered the action or confidence SERV chose; the step still ran. */
  limitedBy?: string | null;
  /** `VIN:reason` list of cars removed by hard limits before this step (input filtering, not an override). */
  removed?: string | null;
  /** Wall time of the step when it was measured (a graph round, every attempt included), in ms. */
  latencyMs?: number | null;
};

export type ResaleDecisionJournal = {
  schemaVersion: "lemonless.resale_journal.v1";
  steps: ResaleJournalStep[];
  /** Paid SERV calls recorded for this run. */
  servCalls: number;
};

export function emptyResaleJournal(): ResaleDecisionJournal {
  return {
    schemaVersion: "lemonless.resale_journal.v1",
    steps: [],
    servCalls: 0,
  };
}

export function appendJournalStep(
  journal: ResaleDecisionJournal,
  step: Omit<ResaleJournalStep, "id"> & {
    id?: string;
    /**
     * When false, a SERV step is recorded but does not increment servCalls
     * (e.g. per-VIN decisions from one batched HTTP response).
     * Default: count SERV actors as one HTTP call each.
     */
    countServCall?: boolean;
  },
): ResaleDecisionJournal {
  const id = step.id ?? `step_${journal.steps.length + 1}`;
  const { countServCall, ...rest } = step;
  const counts = rest.actor === "SERV" && countServCall !== false;
  return {
    ...journal,
    steps: [...journal.steps, { ...rest, id }],
    // Count real SERV HTTP attempts (including rejected payloads). Never count
    // batched per-VIN decision rows as separate calls.
    servCalls: counts ? journal.servCalls + 1 : journal.servCalls,
  };
}
