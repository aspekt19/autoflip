/**
 * Independent second-pass challenger of a shopper verdict.
 * Claims without an evidence id from the allowed set are discarded.
 * Malformed payloads are ignored. Disagreement with evidence lowers confidence one level.
 */

import { isServDecisionAction, type DecisionAction } from "./decision-action";
import {
  lowerConfidenceOneLevel,
  type AgentSecondPassResult,
  type AgentVerdictConfidence,
} from "./agent-verdict-schema";

export type AgentSecondPassPayload = {
  agrees: boolean;
  action: Exclude<DecisionAction, "withheld">;
  objection: string | null;
  evidenceIds: string[];
};

/**
 * Graphs and tool-calling models often wrap the payload as `{ toolName: { … } }`
 * or `{ name, arguments }` / `{ arguments }`. Unwrap that form so the fields can
 * be read. Does not match a particular tool name.
 */
export function unwrapToolCallPayload(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.agrees === "boolean") return row;
  const args = row.arguments ?? row.output ?? row.parsed;
  if (args && typeof args === "object" && !Array.isArray(args) && typeof (args as { agrees?: unknown }).agrees === "boolean") {
    return args as Record<string, unknown>;
  }
  if (typeof args === "string") {
    try {
      const inner = JSON.parse(args) as unknown;
      const unwrapped = unwrapToolCallPayload(inner);
      if (unwrapped) return unwrapped;
    } catch {
      /* not JSON */
    }
  }
  const keys = Object.keys(row);
  if (keys.length === 1) {
    const inner = unwrapToolCallPayload(row[keys[0]!]);
    if (inner) return inner;
  }
  return row;
}

export function parseAgentSecondPassPayload(text: string): AgentSecondPassPayload | null {
  try {
    const raw = JSON.parse(text) as unknown;
    const parsed = unwrapToolCallPayload(raw);
    if (!parsed) return null;
    if (typeof parsed.agrees !== "boolean") return null;
    if (!isServDecisionAction(parsed.action)) return null;
    if (parsed.objection != null && typeof parsed.objection !== "string") return null;
    if (!Array.isArray(parsed.evidenceIds)) return null;
    const evidenceIds = parsed.evidenceIds
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter(Boolean);
    return {
      agrees: parsed.agrees,
      action: parsed.action,
      objection: typeof parsed.objection === "string" ? parsed.objection.trim() || null : null,
      evidenceIds,
    };
  } catch {
    return null;
  }
}

/**
 * Keep only evidence ids that exist in the run. If a disagreeing claim cites none
 * after filtering, treat as invented and ignore.
 */
export function filterSecondPassEvidenceIds(
  claimed: readonly string[],
  allowed: ReadonlySet<string>,
): string[] {
  return [...new Set(claimed.map((id) => id.trim()).filter((id) => id && allowed.has(id)))];
}

export function applyAgentSecondPass(input: {
  primaryAction: Exclude<DecisionAction, "withheld"> | null;
  confidence: AgentVerdictConfidence | null;
  rawText: string | null;
  allowedEvidenceIds: ReadonlySet<string>;
  statusIfNoBudget?: Extract<AgentSecondPassResult["status"], "skipped_no_budget" | "skipped_no_key">;
  profile?: string | null;
  responseId?: string | null;
}): AgentSecondPassResult {
  const cite = {
    profile: input.profile ?? null,
    responseId: input.responseId ?? null,
  };
  if (input.statusIfNoBudget) {
    return {
      status: input.statusIfNoBudget,
      action: null,
      objection:
        input.statusIfNoBudget === "skipped_no_budget"
          ? "Second check skipped — no agent budget left for this run."
          : "Second check skipped — agent review is not configured in this environment.",
      evidenceIds: [],
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  if (!input.rawText) {
    return {
      status: "ignored_malformed",
      action: null,
      objection: null,
      evidenceIds: [],
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  const parsed = parseAgentSecondPassPayload(input.rawText);
  if (!parsed) {
    return {
      status: "ignored_malformed",
      action: null,
      objection: null,
      evidenceIds: [],
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  const evidenceIds = filterSecondPassEvidenceIds(parsed.evidenceIds, input.allowedEvidenceIds);

  // An agreement names the action it agrees with. A reply that says it agrees but names another action than the
  // one under review contradicts itself (live Check 3 Dec: reviewed "pass", replied agrees:true, action
  // needs_inspection). It is neither an agreement nor a disagreement, so it is not used.
  if (parsed.agrees && input.primaryAction != null && parsed.action !== input.primaryAction) {
    return {
      status: "ignored_malformed",
      action: parsed.action,
      objection: `The second check said it agreed but named a different action (${parsed.action.replace(/_/g, " ")}) than the verdict under review (${input.primaryAction.replace(/_/g, " ")}), so its answer was not used.`,
      evidenceIds: [],
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  if (parsed.agrees) {
    return {
      status: "agreed",
      action: parsed.action,
      objection: null,
      evidenceIds,
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  // Disagreement must cite at least one real evidence id and a concrete objection.
  if (evidenceIds.length === 0 || !parsed.objection) {
    return {
      status: "ignored_no_evidence",
      action: parsed.action,
      objection: parsed.objection,
      evidenceIds: [],
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  const sameAction =
    input.primaryAction != null && parsed.action === input.primaryAction && !parsed.objection;
  if (sameAction) {
    return {
      status: "agreed",
      action: parsed.action,
      objection: null,
      evidenceIds,
      confidenceBefore: input.confidence,
      confidenceAfter: input.confidence,
      ...cite,
    };
  }

  return {
    status: "disagreed",
    action: parsed.action,
    objection: parsed.objection,
    evidenceIds,
    confidenceBefore: input.confidence,
    confidenceAfter: lowerConfidenceOneLevel(input.confidence) ?? input.confidence,
    ...cite,
  };
}
