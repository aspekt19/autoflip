/**
 * R_DECIDE v2 (`gr_7c49d29ed1a0c59a`) uses a tighter schema than the shared v3/v4 graphs:
 * shopper_requirements, permitted_car_keys, cars (up to 5, with slot and fair_range_upper),
 * and check_evidence as { id, content }[]. Those four fields are required. v1 also required
 * shopper_is_reseller and check_evidence items shaped as { fact_path, car_slot }, which is
 * why v1 rejected our earlier payload.
 *
 * Extra fields are attached only when this mode's own graph is the one being called, so a
 * v3/v4 run is not sent unknown keys (their schemas reject additional properties).
 *
 * Source: console Input schema tab, recorded in graphs-created.md (Dec 1, 2026).
 */
import { configuredGraphId } from "./graph-registry";
import type { FindDecideGraphCarV3, FindDecideGraphInputV3 } from "@/server/find-decide-graph-input";

export type ResaleDecideCarV2 = FindDecideGraphCarV3 & {
  /** Alias of fair_range_upper_bound; v2's schema lists this name. */
  fair_range_upper: number | null;
};

export type ResaleOwnDecideGraphInput = {
  shopper_requirements: string;
  permitted_car_keys: string[];
  cars: ResaleDecideCarV2[];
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

/** v2 body: only the four required fields, cars with slot + fair_range_upper, check_evidence as { id, content }. */
export function attachResaleOwnDecideFields(input: FindDecideGraphInputV3): ResaleOwnDecideGraphInput {
  return {
    shopper_requirements: input.shopper_requirements,
    permitted_car_keys: input.permitted_car_keys,
    cars: input.cars.map((car) => ({ ...car, fair_range_upper: car.fair_range_upper_bound })),
    check_evidence: resaleCheckEvidence(input.evidence_records),
  };
}

export function validateResaleOwnDecideInput(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["input must be an object"];
  const row = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof row.shopper_requirements !== "string" || !row.shopper_requirements.trim()) {
    errors.push("shopper_requirements must be a non-empty string");
  }
  if (!Array.isArray(row.permitted_car_keys) || row.permitted_car_keys.some((key) => typeof key !== "string")) {
    errors.push("permitted_car_keys must be an array of strings");
  }
  if (!Array.isArray(row.cars)) {
    errors.push("cars must be an array");
  } else if (row.cars.length > 5) {
    errors.push("cars may have at most 5 items");
  } else {
    for (const [index, item] of row.cars.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`cars.${index} must be an object`);
        continue;
      }
      const car = item as Record<string, unknown>;
      if (typeof car.slot !== "string" || !/^car_[1-5]$/.test(car.slot)) {
        errors.push(`cars.${index}.slot must be one of car_1…car_5`);
      }
      if (typeof car.key !== "string" || !car.key.trim()) errors.push(`cars.${index}.key must be a string`);
    }
  }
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
  const extra = Object.keys(row).filter(
    (key) => !["shopper_requirements", "permitted_car_keys", "cars", "check_evidence"].includes(key),
  );
  if (extra.length) errors.push(`unexpected fields: ${extra.join(", ")}`);
  return errors;
}

/** The object that goes in `instructions` for this graph id (v2 body when it is ours; otherwise the shared v3 input). */
export function resaleDecideInstructionsPayload(
  graphId: string,
  input: FindDecideGraphInputV3,
  env: Record<string, string | undefined> = process.env,
): { payload: FindDecideGraphInputV3 | ResaleOwnDecideGraphInput; errors: string[] } {
  if (!isResaleOwnDecideGraph(graphId, env)) return { payload: input, errors: [] };
  const payload = attachResaleOwnDecideFields(input);
  return { payload, errors: validateResaleOwnDecideInput(payload) };
}
