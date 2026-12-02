/**
 * Shopper-facing copy for a Find graph chain that did not publish a pick.
 * State what each graph actually did; never claim the search found nothing
 * when inventory passed the hard limits (Find #9).
 */

export type FindChainOutcome = {
  found: number;
  passedLimits: number;
  triagePicked: number | null;
  shortlistCount: number | null;
  shortlistStatus: "named" | "nothing_fits" | "invalid" | "script_error" | "unconfigured" | "triage_empty" | "triage_failed" | "not_run";
  /** How the triage graph failed, when shortlistStatus is triage_failed. */
  triageFailure?: "unbilled_502" | "error" | null;
  /** The shortlist graph's own reason, when it said nothing fits. */
  shortlistReason?: string | null;
};

function countPhrase(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function findChainNoPickCopy(outcome: FindChainOutcome | null | undefined): {
  objection: string;
  why: string;
} {
  if (!outcome) {
    return {
      objection: "No car was chosen: the final review had nothing to decide on.",
      why: "The review graph was not run because there was no shortlist.",
    };
  }
  const found = outcome.passedLimits > 0 ? outcome.passedLimits : outcome.found;
  const searchBit =
    found === 0
      ? "The search found no cars that meet the brief"
      : `The search found ${countPhrase(found, "car")} that met the brief`;
  const triageBit =
    outcome.triagePicked == null
      ? ""
      : found === 0
        ? ""
        : ` and the triage graph kept ${countPhrase(outcome.triagePicked, "car")}`;

  if (outcome.shortlistStatus === "triage_failed") {
    const how = outcome.triageFailure === "unbilled_502" ? "failed (unbilled 502)" : "failed";
    const sentence = `${searchBit}; the triage graph ${how}, and no verdict was made.`;
    return { objection: sentence, why: sentence };
  }
  if (found > 0 && (outcome.triagePicked === 0 || outcome.shortlistStatus === "triage_empty")) {
    const sentence = `${searchBit}; the triage graph kept no cars, so the screen graph and the final review were not run.`;
    return { objection: sentence, why: sentence };
  }
  if (outcome.shortlistStatus === "unconfigured") {
    const sentence = `${searchBit}${triageBit}; the screen graph is not configured, so the final review was not run.`;
    return { objection: sentence, why: sentence };
  }
  if (outcome.shortlistStatus === "invalid") {
    const sentence = `${searchBit}${triageBit}; the screen graph did not return a valid shortlist, so the final review was not run.`;
    return { objection: sentence, why: sentence };
  }
  if (outcome.shortlistStatus === "script_error") {
    const sentence = `${searchBit}${triageBit}; the shortlist graph's script failed, so the final review was not run.`;
    return { objection: sentence, why: sentence };
  }
  if (outcome.shortlistStatus === "nothing_fits") {
    const reason = outcome.shortlistReason?.trim() ?? "";
    const sentence = reason
      ? `${searchBit}${triageBit}; the shortlist graph returned no cars: ${reason}`
      : `${searchBit}${triageBit}; the shortlist graph returned no cars, without a written reason.`;
    return { objection: sentence, why: sentence };
  }
  if (found === 0) {
    return {
      objection: "No car was chosen: the search found no cars that meet the brief.",
      why: "The review graph was not run because the search found no cars that meet the brief.",
    };
  }
  const sentence = `${searchBit}${triageBit}, but no shortlist was sent to the final review.`;
  return { objection: `No car was chosen. ${sentence}`, why: sentence };
}

/** Read triage's picked count from the Find journal, when that tool row exists. */
export function triagePickedFromJournal(journal: readonly { kind?: string; name?: string; args?: unknown }[]): number | null {
  for (let i = journal.length - 1; i >= 0; i -= 1) {
    const row = journal[i]!;
    if (row.kind === "tool" && row.name === "search_triage" && row.args && typeof row.args === "object") {
      const picked = (row.args as { picked?: unknown }).picked;
      if (typeof picked === "number" && Number.isFinite(picked)) return picked;
    }
  }
  return null;
}

/** Classify a triage-graph failure from the journal and the loop error, when those are known. */
export function triageFailureFromJournal(
  journal: readonly { kind?: string; step?: string; graphName?: string | null; retried?: boolean }[],
  error?: string | null,
  message?: string | null,
): "unbilled_502" | "error" | null {
  const blob = `${error ?? ""} ${message ?? ""}`;
  const triageRow = journal.some(
    (row) =>
      row.kind === "serv" &&
      (row.graphName === "F_TRIAGE" || row.graphName === "R_TRIAGE" || row.step === "triage"),
  );
  const looksTriage = error === "search_triage_failed" || triageRow || /triage graph/i.test(blob);
  if (!looksTriage) return null;
  if (/502|server_error|graph run failed/i.test(blob) || journal.some((row) => row.retried === true && (row.graphName === "F_TRIAGE" || row.graphName === "R_TRIAGE" || row.step === "triage"))) {
    return "unbilled_502";
  }
  return "error";
}
