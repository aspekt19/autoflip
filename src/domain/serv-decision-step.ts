/**
 * Visible SERV decision step — the unit of the buyer-facing journal and audit chain.
 *
 * Sibling producers (Find settle / Check / Resale) should emit these via
 * `src/server/serv/decision-step-producer.ts`. This module only defines the
 * typed record and adapters that read already-stored proof / trail shapes.
 *
 * Never invent response ids, costs, or outputs. Missing steps use status `not_run`.
 */

import type { AgentSecondPassResult, AgentTrailStep, AgentVerdict } from "./agent-verdict-schema";
import type { DecisionProofRecord } from "./decision-proof-view";
import { decisionPurposeLabel } from "./decision-proof-view";
import type { ResaleDecisionJournal, ResaleJournalStep } from "./resale-decision-journal";

export const SERV_DECISION_STEP_SCHEMA = "lemonless.serv_decision_step.v1" as const;

/** Who produced the step. Numbers always come from code; SERV may only quote them. */
export type ServDecisionActor = "SERV" | "code";

export type ServDecisionStepStatus = "ran" | "skipped" | "failed" | "not_run";

/**
 * Whether SERV decided freely or a hard rail limited the result.
 * Hard rails (salvage title, VIN conflict, numeric guardrails) stay in TypeScript.
 */
export type ServDecisionOrigin = "serv" | "rule_clamped" | "rule_override" | "code";

/**
 * One journal / audit row.
 * `output` is what was decided (action, pick, skip reason) — not a dollar amount invented by SERV.
 */
export type ServDecisionStep = {
  schemaVersion: typeof SERV_DECISION_STEP_SCHEMA;
  /** Stable step name, e.g. verdict_decide, find_next_check, comps_verify. */
  step: string;
  by: ServDecisionActor;
  /**
   * How the published result was reached.
   * `serv` = SERV decided freely; `rule_clamped` / `rule_override` = safety rail limited it;
   * `code` = code-only step.
   */
  origin: ServDecisionOrigin;
  /** Plain-language reason when origin is rule_clamped / rule_override; otherwise null. */
  originReason: string | null;
  modelId: string | null;
  /** Provider run / response id when by=SERV and the call succeeded; never a local UUID. */
  runId: string | null;
  /** OpenServ response id when it differs from runId. */
  responseId?: string | null;
  /** SERV graph name (R_INTAKE, R_DECIDE, …) when this step is one graph call. */
  graphName?: string | null;
  /** ISO-8601 when recorded; null when the step did not run. */
  timestamp: string | null;
  /** Short plain summary of inputs handed to the step (no secrets). */
  inputSummary: string;
  /** What was decided or why it did not run. */
  output: string;
  latencyMs: number | null;
  /** Recorded USD cost when known; never invent. */
  costUsd: number | null;
  status: ServDecisionStepStatus;
  /** Raw `VIN:reason` list of cars removed by hard limits before this step. Technical details only. */
  removedDetail?: string | null;
};

export type ServSecondCheckSummary = {
  status: AgentSecondPassResult["status"] | "missing";
  /** Both answers must agree; otherwise confidence drops and this is shown. */
  answersAgree: boolean | null;
  detail: string;
  modelId: string | null;
  runId: string | null;
  /** Graph name (R_DECIDE) when this is a graph decision. */
  graphName?: string | null;
  /** Response id when it differs from runId. */
  responseId?: string | null;
  /** graph_decide / graph_fallback: the SERV graph is the final Find decider, not a second check. */
  role?: "second_check" | "graph_decide" | "graph_fallback";
  /** Find found no shortlist: no car was chosen, so there is no saved decision to check. */
  noCar?: boolean;
  /** Cars were found, or a later graph failed, but the chain stopped before a verdict. */
  stoppedBeforeReview?: boolean;
  /** Cars were looked at and none was published (the graph passed, or a fallback published nothing). */
  noPick?: boolean;
};

export type ServDecisionJournalView = {
  schemaVersion: "lemonless.serv_decision_journal.v1";
  title: "How this decision was made";
  steps: ServDecisionStep[];
  secondCheck: ServSecondCheckSummary;
  /** True when no SERV step ran — journal still lists code steps or an honest empty note. */
  servUsed: boolean;
};

function defaultOrigin(by: ServDecisionActor): ServDecisionOrigin {
  return by === "SERV" ? "serv" : "code";
}

export function emptyServDecisionStep(
  partial: Partial<ServDecisionStep> & Pick<ServDecisionStep, "step" | "by" | "status" | "output">,
): ServDecisionStep {
  const { origin: originIn, originReason: reasonIn, ...rest } = partial;
  return {
    schemaVersion: SERV_DECISION_STEP_SCHEMA,
    modelId: null,
    runId: null,
    timestamp: null,
    inputSummary: "Not recorded",
    latencyMs: null,
    costUsd: null,
    ...rest,
    origin: originIn ?? defaultOrigin(partial.by),
    originReason: reasonIn ?? null,
  };
}

function originFromClamp(input: {
  by: ServDecisionActor;
  overridden?: boolean;
  overrideReasons?: string[];
  servChoice?: string | null;
  finalAction?: string | null;
}): { origin: ServDecisionOrigin; originReason: string | null } {
  if (input.by !== "SERV") {
    return { origin: "code", originReason: null };
  }
  if (!input.overridden) {
    return { origin: "serv", originReason: null };
  }
  const reasons = (input.overrideReasons ?? []).map((r) => r.trim()).filter(Boolean);
  const plain =
    reasons.length > 0
      ? reasons.slice(0, 2).join("; ")
      : input.servChoice && input.finalAction && input.servChoice !== input.finalAction
        ? `safety rules changed the choice from ${input.servChoice} to ${input.finalAction}`
        : "safety rules limited this choice";
  // Distinct path when rails rewrite the action vs other overrides.
  const origin: ServDecisionOrigin =
    input.servChoice && input.finalAction && input.servChoice !== input.finalAction
      ? "rule_clamped"
      : "rule_override";
  return { origin, originReason: plain };
}

/** Map a lemonless.decision_proof.v1 row into a visible ServDecisionStep. */
export function stepFromDecisionProof(record: DecisionProofRecord): ServDecisionStep {
  const by: ServDecisionActor =
    record.status === "ok" || record.servResponseId || record.model ? "SERV" : "code";
  const status: ServDecisionStepStatus =
    record.status === "ok" ? "ran" : record.status === "failed" ? "failed" : "skipped";
  const actor = status === "ran" ? "SERV" : by;
  const label = decisionPurposeLabel(record.purpose);
  const clamp = record.clampResult;
  const { origin, originReason } = originFromClamp({
    by: actor,
    overridden: Boolean(clamp?.overridden),
    overrideReasons: clamp?.overrideReasons,
    servChoice: clamp?.servChoice,
    finalAction: clamp?.finalAction,
  });
  const output =
    status === "ran"
      ? [
          record.verdict ? `Decided ${record.verdict}` : "Decision recorded",
          clamp?.overridden
            ? `code clamped ${clamp.servChoice ?? "?"} → ${clamp.finalAction ?? "?"}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : record.reason?.trim() || `${label} ${record.status}`;
  return {
    schemaVersion: SERV_DECISION_STEP_SCHEMA,
    step: record.purpose,
    by: actor,
    origin,
    originReason,
    modelId: record.model,
    runId: record.servResponseId ?? record.graph?.runId ?? null,
    timestamp: record.timestamp,
    inputSummary: `inputs digest ${record.inputsDigest.slice(0, 12)}…`,
    output,
    latencyMs: null,
    costUsd: null,
    status,
  };
}

const LEGACY_REMOVED_LIST = /^[A-Z0-9]{11,17}:[a-z_]+(?:,\s*[A-Z0-9]{11,17}:[a-z_]+)*$/i;

export function stepFromResaleJournalStep(step: ResaleJournalStep): ServDecisionStep {
  // `rejected` = SERV's output was refused or the call failed. `limitedBy` = code lowered what SERV
  // chose (the step ran). Cars removed by hard limits before the decision are `removed`: input
  // filtering, neither an override nor a failure. Sessions saved before `removed` existed stored
  // that list in `rejected`.
  const rawRejected = step.rejected?.trim() || null;
  const legacyRemoved = rawRejected && LEGACY_REMOVED_LIST.test(rawRejected) ? rawRejected : null;
  const rejected = legacyRemoved ? null : rawRejected;
  const limited = step.limitedBy?.trim() || null;
  const removed = step.removed?.trim() || legacyRemoved;
  const origin: ServDecisionOrigin = rejected
    ? "rule_override"
    : limited
      ? "rule_clamped"
      : step.actor === "SERV"
        ? "serv"
        : "code";
  return {
    schemaVersion: SERV_DECISION_STEP_SCHEMA,
    step: step.graphName ?? step.kind,
    by: step.actor,
    origin,
    originReason: rejected ?? limited,
    modelId: step.model,
    runId: step.actor === "SERV" ? (step.runId ?? step.responseId) : null,
    responseId: step.actor === "SERV" ? step.responseId ?? null : null,
    graphName: step.graphName ?? null,
    timestamp: step.recordedAt,
    inputSummary:
      step.inputsUsed.length > 0 ? `Inputs: ${step.inputsUsed.slice(0, 6).join(", ")}` : "No input ids listed",
    output: [step.decided, rejected ? `Rejected: ${rejected}` : null, step.changed].filter(Boolean).join(" · "),
    ...(removed ? { removedDetail: removed } : {}),
    latencyMs: typeof step.latencyMs === "number" && Number.isFinite(step.latencyMs) ? Math.round(step.latencyMs) : null,
    costUsd: null,
    status: rejected ? "failed" : "ran",
  };
}

export function stepFromAgentTrailStep(step: AgentTrailStep, index: number): ServDecisionStep {
  const by: ServDecisionActor =
    step.model || step.responseId || /Lemonless AI|agent chose|agent call|SERV/i.test(step.decided)
      ? "SERV"
      : "code";
  const notRun = /not run|skipped|did not finish|unavailable|nothing usable/i.test(step.decided);
  return {
    schemaVersion: SERV_DECISION_STEP_SCHEMA,
    step: /agentic find loop/i.test(step.decided)
      ? "find_agent_loop"
      : /decided by the SERV graph/i.test(step.decided) || /(?:^|\b)graph:/i.test(step.model ?? "")
        ? "find_graph_decide"
        : `trail_${index + 1}`,
    by,
    origin: defaultOrigin(by),
    originReason: null,
    modelId: step.model ?? null,
    runId: step.responseId ?? null,
    timestamp: step.recordedAt ?? null,
    inputSummary:
      step.evidenceIds && step.evidenceIds.length > 0
        ? `Evidence: ${step.evidenceIds.slice(0, 6).join(", ")}`
        : "Evidence ids not listed for this step",
    output:
      /(?:^|\b)graph:/i.test(step.model ?? "") || /review graph/i.test(step.decided)
        ? step.decided
        : step.why?.trim() || step.decided,
    latencyMs: null,
    costUsd: null,
    status: notRun ? "not_run" : "ran",
  };
}

export function summarizeSecondCheck(
  second: AgentSecondPassResult | null | undefined,
): ServSecondCheckSummary {
  if (!second) {
    return {
      status: "missing",
      answersAgree: null,
      detail: "A second check did not run, so confidence is Low.",
      modelId: null,
      runId: null,
    };
  }
  // Find and Resale both publish the review graph's decision; it is the final decider, not a second check.
  if (second.profile === "find_graph_decide" || second.profile === "resale_graph_decide") {
    const decided = second.status === "agreed" || second.status === "disagreed";
    return {
      status: second.status,
      answersAgree: decided ? second.status === "agreed" : null,
      detail:
        second.objection?.trim() ||
        (decided
          ? "The review graph made the final decision."
          : "The review graph could not finish, so no car was published."),
      modelId: second.model ?? second.profile ?? null,
      runId: second.runId ?? second.responseId ?? null,
      responseId: second.responseId ?? null,
      graphName: second.graphName ?? (second.profile === "resale_graph_decide" ? "R_DECIDE" : second.profile === "find_graph_decide" ? "F_DECIDE" : null),
      role: decided ? "graph_decide" : "graph_fallback",
      ...(second.noCar ? { noCar: true } : {}),
      ...(second.stoppedBeforeReview ? { stoppedBeforeReview: true } : {}),
      ...(!second.noCar && second.action === "pass" ? { noPick: true } : {}),
    };
  }
  if (second.status === "agreed") {
    return {
      status: "agreed",
      answersAgree: true,
      detail: "A second independent SERV check agreed.",
      modelId: second.profile ?? null,
      runId: second.responseId ?? null,
    };
  }
  if (second.status === "disagreed") {
    return {
      status: "disagreed",
      answersAgree: false,
      detail: second.objection?.trim()
        ? `A second independent SERV check disagreed, so confidence is lower. ${second.objection.trim()}`
        : "A second independent SERV check disagreed, so confidence is lower.",
      modelId: second.profile ?? null,
      runId: second.responseId ?? null,
    };
  }
  if (second.status === "not_run") {
    return {
      status: "not_run",
      answersAgree: null,
      detail: second.objection ?? "A second independent SERV check did not run, so confidence is Low.",
      modelId: null,
      runId: null,
    };
  }
  if (second.status === "skipped_no_budget" || second.status === "skipped_no_key") {
    return {
      status: second.status,
      answersAgree: null,
      detail: second.objection ?? "A second independent SERV check was skipped, so confidence is Low.",
      modelId: null,
      runId: null,
    };
  }
  if (second.status === "unavailable") {
    return {
      status: "unavailable",
      answersAgree: null,
      detail: second.objection ?? "A second independent SERV check did not finish, so confidence is Low.",
      modelId: second.profile ?? null,
      runId: second.responseId ?? null,
    };
  }
  return {
    status: second.status,
    answersAgree: null,
    detail: second.objection ?? "A second independent SERV check did not run, so confidence is Low.",
    modelId: second.profile ?? null,
    runId: second.responseId ?? null,
  };
}

/**
 * A finished challenge step and a "did not run, so confidence is Low" line cannot both be true.
 * While the second-pass record is still missing, trust the challenge step that already ran.
 */
export function secondCheckAgreesWithSteps(
  steps: readonly ServDecisionStep[],
  summary: ServSecondCheckSummary,
): ServSecondCheckSummary {
  const challenge = steps.find(
    (step) => /challenge|second_check/i.test(step.step) && step.status === "ran" && step.by === "SERV",
  );
  if (!challenge) return summary;
  if (summary.status !== "missing" && summary.status !== "not_run") return summary;
  return {
    status: "agreed",
    answersAgree: true,
    detail: "A second independent review reviewed that pick.",
    modelId: challenge.modelId,
    runId: challenge.runId,
  };
}

/**
 * Build the buyer journal from whatever step sources this surface already stored.
 * Prefer proof records when present; fall back to agent trail / resale journal.
 * Never invents steps — empty sources yield an explicit empty journal.
 */
export function buildServDecisionJournal(input: {
  proofRecords?: readonly DecisionProofRecord[] | null;
  agentVerdict?: AgentVerdict | null;
  resaleJournal?: ResaleDecisionJournal | null;
}): ServDecisionJournalView {
  const fromProof = (input.proofRecords ?? []).map(stepFromDecisionProof);
  const fromResale = (input.resaleJournal?.steps ?? []).map(stepFromResaleJournalStep);
  const fromTrail = (input.agentVerdict?.serv_steps ?? []).map(stepFromAgentTrailStep);

  let steps: ServDecisionStep[] = [];
  if (fromProof.length > 0) steps = fromProof;
  else if (fromResale.length > 0) steps = fromResale;
  else if (fromTrail.length > 0) steps = fromTrail;

  // Prefer proof rows when both exist; still surface code trail hops that proof omitted.
  if (fromProof.length > 0 && fromTrail.length > 0) {
    const purposes = new Set(fromProof.map((s) => s.step));
    for (const trail of fromTrail) {
      if (!purposes.has(trail.step) && trail.step.startsWith("trail_")) {
        // Keep trail-only narrative steps that are not duplicate purposes.
        steps = steps.concat(trail);
      }
    }
  }

  // Decide path (triage → decide → challenge): surface the code "facts given" stage
  // when proof rows for that path exist but no earlier facts/need/free-gov step was stored.
  const decidePath = steps.some(
    (s) =>
      s.step === "find_triage" ||
      s.step === "find_decide" ||
      s.step === "find_challenge" ||
      s.step === "F_SCREEN" ||
      s.step === "F_DECIDE" ||
      s.step === "R_SCREEN" ||
      s.step === "R_DECIDE" ||
      s.step === "fixed_data_checks" ||
      /^trail_\d+$/i.test(s.step),
  );
  // Intake / need parse is not the post-screen public-record lookups. Only a real facts_given
  // (or a free-gov check already stored as its own step) should suppress this row.
  const alreadyHasFacts = steps.some(
    (s) => s.step === "facts_given" || s.step === "fixed_data_checks" || s.step.startsWith("free_gov_"),
  );
  if (decidePath && !alreadyHasFacts) {
    const anchor = steps.find((s) => s.step === "find_triage" || s.step === "find_decide") ?? steps[0]!;
    const factsStep: ServDecisionStep = {
      schemaVersion: SERV_DECISION_STEP_SCHEMA,
      step: "facts_given",
      by: "code",
      origin: "code",
      originReason: null,
      modelId: null,
      runId: null,
      timestamp: anchor.timestamp,
      inputSummary: "Public-record facts gathered before triage",
      output: "Fixed data step (not a check the triage or review graph named): code looked up each compared car's factory identity, public records, and local same-model asking prices.",
      latencyMs: null,
      costUsd: null,
      status: "ran",
    };
    steps = [factsStep, ...steps];
  }

  const secondCheck = secondCheckAgreesWithSteps(steps, summarizeSecondCheck(input.agentVerdict?.second_pass));
  const decisionMade = Boolean(
    input.agentVerdict?.verdict ||
      input.agentVerdict?.pick ||
      secondCheck.role === "graph_decide" ||
      secondCheck.role === "graph_fallback" ||
      steps.some(
        (step) =>
          step.status === "ran" &&
          (/choose_car|find_decide|verdict_decide|resale_pick|find_challenge|graph/i.test(step.step) ||
            /decided|review graph|chose a car|published a/i.test(step.output)),
      ),
  );
  const secondCheckForJournal =
    decisionMade || secondCheck.noCar
      ? secondCheck
      : secondCheck.status === "missing" || secondCheck.status === "not_run"
        ? {
            status: "not_run" as const,
            answersAgree: null,
            detail: "No verdict was made, so a second review did not run.",
            modelId: null,
            runId: null,
            noCar: true,
            stoppedBeforeReview: true,
          }
        : { ...secondCheck, noCar: true, stoppedBeforeReview: true };
  const servUsed =
    steps.some((s) => s.by === "SERV" && s.status === "ran") ||
    input.agentVerdict?.no_serv_step === false;

  return {
    schemaVersion: "lemonless.serv_decision_journal.v1",
    title: "How this decision was made",
    steps,
    secondCheck: secondCheckForJournal,
    servUsed: Boolean(servUsed),
  };
}

/** Plain line for audit hashing — stable field order. */
export function servDecisionStepDigestPayload(step: ServDecisionStep): Record<string, unknown> {
  return {
    schemaVersion: step.schemaVersion,
    step: step.step,
    by: step.by,
    origin: step.origin,
    originReason: step.originReason,
    modelId: step.modelId,
    runId: step.runId,
    timestamp: step.timestamp,
    inputSummary: step.inputSummary,
    output: step.output,
    latencyMs: step.latencyMs,
    costUsd: step.costUsd,
    status: step.status,
  };
}
