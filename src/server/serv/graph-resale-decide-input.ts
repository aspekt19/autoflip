/**
 * R_DECIDE (`gr_d6a2cb03d17a3707`) keeps the v3 field names and adds two required fields the shared
 * v3/v4 graphs do not have: `shopper_is_reseller` and `check_evidence`. extra fields are attached only
 * when that graph is the one being called, so a v3/v4 run is not sent unknown keys (their schemas
 * reject additional properties).
 *
 * Source: console Input schema tab, recorded in graphs-created.md (Dec 1, 2026).
 */
import { configuredGraphId } from "./graph-registry";
import type { FindDecideGraphInputV3 } from "@/server/find-decide-graph-input";

export type ResaleOwnDecideGraphInput = FindDecideGraphInputV3 & {
  shopper_is_reseller: boolean;
  check_evidence: Array<{ id: string; content: string }>;
};

export function isResaleOwnDecideGraph(
  graphId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const own = configuredGraphId("R_DECIDE", env);
  return Boolean(graphId && own && graphId === own);
}

/**
 * Public-record and seller-page facts already in evidence_records, copied (not judged) into the required
 * check_evidence field. When none are tagged, the whole evidence list is sent so the field is never empty
 * while evidence exists.
 */
export function resaleCheckEvidence(
  evidence: ReadonlyArray<{ id: string; content: string }>,
): Array<{ id: string; content: string }> {
  const tagged = evidence.filter((row) =>
    /^(dossier:|recall|gov|nhtsa|safety|vin|check|seller|claim)/i.test(row.id),
  );
  return tagged.length ? tagged.map((row) => ({ ...row })) : evidence.map((row) => ({ ...row }));
}

export function attachResaleOwnDecideFields(input: FindDecideGraphInputV3): ResaleOwnDecideGraphInput {
  return {
    ...input,
    shopper_is_reseller: true,
    check_evidence: resaleCheckEvidence(input.evidence_records),
  };
}

export function validateResaleOwnDecideInput(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["input must be an object"];
  const row = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof row.shopper_is_reseller !== "boolean") errors.push("shopper_is_reseller must be a boolean");
  if (!Array.isArray(row.check_evidence)) {
    errors.push("check_evidence must be an array");
  } else if (
    row.check_evidence.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        typeof (item as { id?: unknown }).id !== "string" ||
        typeof (item as { content?: unknown }).content !== "string",
    )
  ) {
    errors.push("check_evidence items must be { id, content } strings");
  }
  return errors;
}

/** The object that goes in `instructions` for this graph id (v3 body, plus the two R_DECIDE fields when it is ours). */
export function resaleDecideInstructionsPayload(
  graphId: string,
  input: FindDecideGraphInputV3,
  env: Record<string, string | undefined> = process.env,
): { payload: FindDecideGraphInputV3 | ResaleOwnDecideGraphInput; errors: string[] } {
  if (!isResaleOwnDecideGraph(graphId, env)) return { payload: input, errors: [] };
  const payload = attachResaleOwnDecideFields(input);
  return { payload, errors: validateResaleOwnDecideInput(payload) };
}
