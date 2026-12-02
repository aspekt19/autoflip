/**
 * The request field each graph actually reads for the shopper brief, watch, or check facts.
 * Find#11 sent a 530-character confirmed_brief string, but F_SHORTLIST still said the brief
 * was empty: its scripts read `brief` (the {facts, limits} object F_TRIAGE already receives),
 * not that prose string.
 *
 * Intake graphs have no confirmed brief yet; they read the shopper's words from `conversation`.
 */
import type { GraphName } from "./graph-registry";

export type GraphBriefFieldKind = "string" | "object" | "array";

export type GraphBriefFieldSpec = {
  field: string;
  kind: GraphBriefFieldKind;
  /** Extra fields we also send so a second script path can still see the brief. */
  also?: readonly string[];
};

export const GRAPH_BRIEF_FIELD: Record<GraphName, GraphBriefFieldSpec> = {
  F_INTAKE: { field: "conversation", kind: "array" },
  F_SEARCH: { field: "confirmed_brief", kind: "string" },
  F_TRIAGE: { field: "brief", kind: "object", also: ["confirmed_brief"] },
  F_SHORTLIST: { field: "brief", kind: "object", also: ["confirmed_brief", "shopper_requirements"] },
  F_SCREEN: { field: "brief", kind: "object", also: ["confirmed_brief", "shopper_requirements"] },
  F_DECIDE: { field: "shopper_requirements", kind: "string" },
  R_INTAKE: { field: "conversation", kind: "array" },
  R_SEARCH: { field: "confirmed_brief", kind: "string" },
  R_TRIAGE: { field: "confirmed_brief", kind: "string", also: ["brief"] },
  R_SCREEN: { field: "shopper", kind: "string" },
  R_DECIDE: { field: "shopper_requirements", kind: "string" },
  D_TRIAGE: { field: "watch", kind: "object" },
  D_ALERT: { field: "shopper_requirements", kind: "string" },
  C_CHECK: { field: "facts", kind: "object", also: ["check_evidence"] },
};

const PLACEHOLDER = new Set(["", "redacted", "no shopper text was given."]);

export function briefFieldIsNonEmpty(graph: GraphName, request: Record<string, unknown>): boolean {
  const spec = GRAPH_BRIEF_FIELD[graph];
  if (!fieldValueIsNonEmpty(request[spec.field], spec.kind)) return false;
  for (const extra of spec.also ?? []) {
    const value = request[extra];
    if (value == null) return false;
    if (typeof value === "string") {
      if (!fieldValueIsNonEmpty(value, "string")) return false;
    } else if (Array.isArray(value)) {
      if (!fieldValueIsNonEmpty(value, "array")) return false;
    } else if (typeof value === "object") {
      if (!fieldValueIsNonEmpty(value, "object")) return false;
    }
  }
  return true;
}

function fieldValueIsNonEmpty(value: unknown, kind: GraphBriefFieldKind): boolean {
  if (kind === "string") {
    if (typeof value !== "string") return false;
    const text = value.trim();
    return text.length > 0 && !PLACEHOLDER.has(text.toLowerCase());
  }
  if (kind === "array") {
    if (!Array.isArray(value) || value.length === 0) return false;
    return value.some((row) => (typeof row === "string" ? row.trim().length > 0 : row != null));
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).length > 0;
}
