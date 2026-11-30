/**
 * The hard limits code enforces, as structured fields the model fills on submit_brief and the shopper confirms on
 * the brief card. Code never reads limits out of the brief's free-text rows: a "title" row that says "No title
 * problems" is the model's words for the graph, while `excludeTitleBrands: true` is what code acts on.
 *
 * Title brands (salvage, rebuilt, flood, lemon…) and reported accidents are separate limits on purpose: ruling one
 * out never rules out the other. Accident history of a car that is not excluded stays data the screening model and
 * the graph read (shown, not filtered).
 */

export type ShopperBriefLimits = {
  /** Leave out cars with a stated title brand (salvage, rebuilt, flood, lemon). */
  excludeTitleBrands: boolean;
  /** Leave out cars with one or more reported accidents. */
  excludeAccidents: boolean;
  /** Only these makes; empty = any make. */
  makes: string[];
  /** One body family the shopper requires (e.g. "SUV", "sedan", "truck"); null = any. */
  bodyStyle: string | null;
  milesMax: number | null;
  yearMin: number | null;
  yearMax: number | null;
  /** Resale: the least profit after costs the shopper asked for; null = none stated. */
  minProfitUsd: number | null;
  /** The shopper agreed to search beyond the radius. */
  radiusWidened: boolean;
};

export const NO_BRIEF_LIMITS: ShopperBriefLimits = Object.freeze({
  excludeTitleBrands: false,
  excludeAccidents: false,
  makes: [],
  bodyStyle: null,
  milesMax: null,
  yearMin: null,
  yearMax: null,
  minProfitUsd: null,
  radiusWidened: false,
}) as ShopperBriefLimits;

/** JSON schema of `limits` on submit_brief (Find and Resale). Every field is required so the model decides each one. */
export const BRIEF_LIMITS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description:
    "The hard limits code will enforce, exactly as the shopper stated them; the shopper confirms them on the brief card. Use false / null / [] for anything the shopper did not rule out. Title brands and accidents are separate: \"no title problems\" or \"clean title\" sets excludeTitleBrands only; set excludeAccidents only when the shopper rules out accident history in their own words. A car's accident history that is not excluded stays visible to you and the review graph.",
  properties: {
    excludeTitleBrands: {
      type: "boolean",
      description: "True when the shopper rules out a branded title (salvage, rebuilt, flood, lemon, \"no title problems\", \"clean title\").",
    },
    excludeAccidents: {
      type: "boolean",
      description: "True only when the shopper rules out cars with a reported accident (\"no accidents\", \"accident-free\").",
    },
    makes: { type: "array", items: { type: "string" }, description: "Makes the shopper limited the search to; [] when any make is fine." },
    bodyStyle: { type: ["string", "null"], description: "The body family the shopper requires (SUV, sedan, truck, minivan…), or null." },
    milesMax: { type: ["number", "null"] },
    yearMin: { type: ["number", "null"] },
    yearMax: { type: ["number", "null"] },
    minProfitUsd: { type: ["number", "null"], description: "Flip only: the least profit after costs the shopper asked for, in dollars, or null." },
    radiusWidened: { type: "boolean", description: "True only when the shopper agreed to search beyond the radius." },
  },
  required: ["excludeTitleBrands", "excludeAccidents", "makes", "bodyStyle", "milesMax", "yearMin", "yearMax", "minProfitUsd", "radiusWidened"],
} as const;

type Issue = { field: string; message: string };

function optionalNumber(raw: unknown, field: string, issues: Issue[], range: [number, number]): number | null {
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(n) || n < range[0] || n > range[1]) {
    issues.push({ field: `limits.${field}`, message: `limits.${field} must be a number between ${range[0]} and ${range[1]}, or null.` });
    return null;
  }
  return Math.round(n);
}

function flag(raw: unknown, field: string, issues: Issue[]): boolean {
  if (raw == null) return false;
  if (typeof raw === "boolean") return raw;
  issues.push({ field: `limits.${field}`, message: `limits.${field} must be true or false.` });
  return false;
}

/** Validate `limits` at the boundary. Missing = issue (the model must state every limit, even as none). */
export function parseBriefLimits(raw: unknown): { limits: ShopperBriefLimits | null; issues: Issue[] } {
  const issues: Issue[] = [];
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push({
      field: "limits",
      message:
        "limits is required: state every hard limit code should enforce (excludeTitleBrands, excludeAccidents, makes, bodyStyle, milesMax, yearMin, yearMax, minProfitUsd, radiusWidened), using false / null / [] for none.",
    });
    return { limits: null, issues };
  }
  const row = raw as Record<string, unknown>;
  const makes = Array.isArray(row.makes)
    ? [...new Set(row.makes.filter((m): m is string => typeof m === "string").map((m) => m.trim()).filter(Boolean))].slice(0, 12)
    : [];
  if (row.makes != null && !Array.isArray(row.makes)) issues.push({ field: "limits.makes", message: "limits.makes must be a list of makes ([] for any)." });
  const body = typeof row.bodyStyle === "string" ? row.bodyStyle.trim().slice(0, 40) || null : null;
  const year = new Date().getFullYear() + 1;
  const limits: ShopperBriefLimits = {
    excludeTitleBrands: flag(row.excludeTitleBrands, "excludeTitleBrands", issues),
    excludeAccidents: flag(row.excludeAccidents, "excludeAccidents", issues),
    makes,
    bodyStyle: body,
    milesMax: optionalNumber(row.milesMax, "milesMax", issues, [1, 1_000_000]),
    yearMin: optionalNumber(row.yearMin, "yearMin", issues, [1950, year]),
    yearMax: optionalNumber(row.yearMax, "yearMax", issues, [1950, year]),
    minProfitUsd: optionalNumber(row.minProfitUsd, "minProfitUsd", issues, [1, 1_000_000]),
    radiusWidened: flag(row.radiusWidened, "radiusWidened", issues),
  };
  if (limits.yearMin != null && limits.yearMax != null && limits.yearMin > limits.yearMax) {
    issues.push({ field: "limits.yearMin", message: "limits.yearMin is after limits.yearMax." });
  }
  return { limits: issues.length ? null : limits, issues };
}

/** True when any limit is set (a budget-only Resale brief has none). */
export function hasActiveLimits(limits: ShopperBriefLimits | null | undefined): boolean {
  if (!limits) return false;
  return (
    limits.excludeTitleBrands ||
    limits.excludeAccidents ||
    limits.makes.length > 0 ||
    limits.bodyStyle != null ||
    limits.milesMax != null ||
    limits.yearMin != null ||
    limits.yearMax != null ||
    limits.minProfitUsd != null ||
    limits.radiusWidened
  );
}

const usd = (n: number) => `$${n.toLocaleString("en-US")}`;

/**
 * What code will enforce, in plain words for the brief card the shopper confirms. Always states both history
 * limits, so a shopper sees that ruling out title brands does not rule out accidents (and the other way round).
 */
export function briefLimitLines(limits: ShopperBriefLimits | null | undefined): string[] {
  if (!limits) return [];
  const out: string[] = [];
  if (limits.makes.length) out.push(`Makes: ${limits.makes.join(", ")} only`);
  if (limits.bodyStyle) out.push(`Body: ${limits.bodyStyle} only`);
  if (limits.milesMax != null) out.push(`Mileage: at most ${limits.milesMax.toLocaleString("en-US")} miles`);
  if (limits.yearMin != null && limits.yearMax != null) out.push(`Years: ${limits.yearMin} to ${limits.yearMax}`);
  else if (limits.yearMin != null) out.push(`Years: ${limits.yearMin} or newer`);
  else if (limits.yearMax != null) out.push(`Years: ${limits.yearMax} or older`);
  if (limits.minProfitUsd != null) out.push(`Profit: at least ${usd(limits.minProfitUsd)} after costs`);
  out.push(
    limits.excludeTitleBrands
      ? "Title: cars with a branded title (salvage, rebuilt, flood, lemon) are left out"
      : "Title: branded titles are not ruled out (shown when known)",
  );
  out.push(
    limits.excludeAccidents
      ? "Accidents: cars with a reported accident are left out"
      : "Accidents: not ruled out; reported accidents are shown and weighed, not filtered",
  );
  if (limits.radiusWidened) out.push("Radius: you agreed to search beyond it");
  return out;
}

/** A full limits object from the fields that are set (the rest = none). */
export function briefLimits(set: Partial<ShopperBriefLimits> = {}): ShopperBriefLimits {
  return { ...NO_BRIEF_LIMITS, makes: [], ...set };
}
