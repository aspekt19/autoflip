/**
 * The brief's limits, as structured fields the model fills on submit_brief and the shopper confirms on the card.
 * Code never reads limits out of the brief's free-text rows.
 *
 * Every field has one kind, and the kind decides who applies it (live Flip 15):
 * - objective: explicit and checkable from the listing data alone (makes, miles, years, title brand, accidents; the
 *   budget and radius live on the brief itself). Only these become code filters (see {@link objectiveLimits}).
 * - judged: everything that needs judgment, including body fit and size ("compact SUV", "good for a family"). The
 *   screening model and the review graph weigh them and document their reasons; code never filters on them.
 * - decision: a criterion evaluated after the profit math (the profit target). It is never a filter that runs
 *   before the search or before the P&L exists.
 *
 * Title brands and reported accidents are separate objective limits: ruling one out never rules out the other.
 */

export type ShopperBriefLimits = {
  /** objective: leave out cars with a stated title brand (salvage, rebuilt, flood, lemon). */
  excludeTitleBrands: boolean;
  /** objective: leave out cars with one or more reported accidents. */
  excludeAccidents: boolean;
  /** objective: only these makes; empty = any make. */
  makes: string[];
  milesMax: number | null;
  yearMin: number | null;
  yearMax: number | null;
  /** objective: the shopper agreed to search beyond the radius. */
  radiusWidened: boolean;
  /** judged: the shopper's words for body, size and use ("compact SUV"); weighed by the screening model and graph. */
  judged: string[];
  /** decision: the least profit after costs (Flip), judged after the P&L; never a pre-review filter. */
  minProfitUsd: number | null;
};

export type BriefLimitKind = "objective" | "judged" | "decision";

/** The kind of every field. Typed as a total record, so a new field cannot be added without choosing its kind. */
export const BRIEF_LIMIT_KIND = {
  excludeTitleBrands: "objective",
  excludeAccidents: "objective",
  makes: "objective",
  milesMax: "objective",
  yearMin: "objective",
  yearMax: "objective",
  radiusWidened: "objective",
  judged: "judged",
  minProfitUsd: "decision",
} as const satisfies { readonly [K in keyof ShopperBriefLimits]: BriefLimitKind };

type KeysOfKind<K extends BriefLimitKind> = { [F in keyof ShopperBriefLimits]: (typeof BRIEF_LIMIT_KIND)[F] extends K ? F : never }[keyof ShopperBriefLimits];

/** The limits code may filter on. Hard-eligibility reads only this type, never the judged or decision fields. */
export type ObjectiveLimits = Pick<ShopperBriefLimits, KeysOfKind<"objective">>;

export const NO_BRIEF_LIMITS: ShopperBriefLimits = Object.freeze({
  excludeTitleBrands: false,
  excludeAccidents: false,
  makes: [],
  milesMax: null,
  yearMin: null,
  yearMax: null,
  radiusWidened: false,
  judged: [],
  minProfitUsd: null,
}) as ShopperBriefLimits;

/** JSON schema of `limits` on submit_brief (Find and Resale). Every field is required so the model decides each one. */
export const BRIEF_LIMITS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description:
    "The shopper's limits, exactly as they stated them; the shopper confirms them on the brief card. Use false / null / [] for anything not stated. Only explicit, data-checkable limits go in the filter fields (makes, milesMax, yearMin, yearMax, excludeTitleBrands, excludeAccidents). Body, size and use wishes (\"compact SUV\", \"good for a family\") go in judged; you weigh them yourself. The profit target goes in minProfitUsd and is judged after the profit math, not a search filter. Title brands and accidents are separate: \"no title problems\" sets excludeTitleBrands only.",
  properties: {
    excludeTitleBrands: {
      type: "boolean",
      description: "True when the shopper rules out a branded title (salvage, rebuilt, flood, lemon, \"no title problems\", \"clean title\").",
    },
    excludeAccidents: {
      type: "boolean",
      description: "True only when the shopper rules out cars with a reported accident (\"no accidents\", \"accident-free\").",
    },
    makes: { type: "array", items: { type: "string" }, description: "Makes the shopper limited the search to, one per item; [] when any make is fine." },
    milesMax: { type: ["number", "null"] },
    yearMin: { type: ["number", "null"] },
    yearMax: { type: ["number", "null"] },
    radiusWidened: { type: "boolean", description: "True only when the shopper agreed to search beyond the radius." },
    judged: {
      type: "array",
      items: { type: "string" },
      description: "The shopper's own words for body, size and use wishes (e.g. \"compact SUV\"); [] when none.",
    },
    minProfitUsd: { type: ["number", "null"], description: "Flip only: the least profit after costs the shopper asked for, in dollars, or null. Judged after the profit math." },
  },
  required: ["excludeTitleBrands", "excludeAccidents", "makes", "milesMax", "yearMin", "yearMax", "radiusWidened", "judged", "minProfitUsd"],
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

function strings(raw: unknown, field: string, issues: Issue[], max: number): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    issues.push({ field: `limits.${field}`, message: `limits.${field} must be a list ([] for none).` });
    return [];
  }
  return [...new Set(raw.filter((m): m is string => typeof m === "string").map((m) => m.trim().slice(0, 80)).filter(Boolean))].slice(0, max);
}

/** Validate `limits` at the boundary. Missing = issue (the model must state every limit, even as none). */
export function parseBriefLimits(raw: unknown): { limits: ShopperBriefLimits | null; issues: Issue[] } {
  const issues: Issue[] = [];
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push({
      field: "limits",
      message: `limits is required: state every limit (${Object.keys(BRIEF_LIMIT_KIND).join(", ")}), using false / null / [] for none.`,
    });
    return { limits: null, issues };
  }
  const row = raw as Record<string, unknown>;
  const year = new Date().getFullYear() + 1;
  const limits: ShopperBriefLimits = {
    excludeTitleBrands: flag(row.excludeTitleBrands, "excludeTitleBrands", issues),
    excludeAccidents: flag(row.excludeAccidents, "excludeAccidents", issues),
    makes: strings(row.makes, "makes", issues, 12),
    milesMax: optionalNumber(row.milesMax, "milesMax", issues, [1, 1_000_000]),
    yearMin: optionalNumber(row.yearMin, "yearMin", issues, [1950, year]),
    yearMax: optionalNumber(row.yearMax, "yearMax", issues, [1950, year]),
    radiusWidened: flag(row.radiusWidened, "radiusWidened", issues),
    judged: strings(row.judged, "judged", issues, 8),
    minProfitUsd: optionalNumber(row.minProfitUsd, "minProfitUsd", issues, [1, 1_000_000]),
  };
  if (limits.yearMin != null && limits.yearMax != null && limits.yearMin > limits.yearMax) {
    issues.push({ field: "limits.yearMin", message: "limits.yearMin is after limits.yearMax." });
  }
  return { limits: issues.length ? null : limits, issues };
}

/**
 * The only limits a hard-eligibility check may read. Body fit is judged, never read here (a brief saved by #278
 * carried `bodyStyle`; it is shown to the screening model as judged words instead).
 */
export function objectiveLimits(limits: (Partial<ShopperBriefLimits> & { bodyStyle?: string | null }) | null | undefined): ObjectiveLimits {
  const out: ObjectiveLimits = {
    excludeTitleBrands: limits?.excludeTitleBrands === true,
    excludeAccidents: limits?.excludeAccidents === true,
    makes: Array.isArray(limits?.makes) ? limits!.makes : [],
    milesMax: limits?.milesMax ?? null,
    yearMin: limits?.yearMin ?? null,
    yearMax: limits?.yearMax ?? null,
    radiusWidened: limits?.radiusWidened === true,
  };
  return out;
}

/** True when any limit is set (a budget-only Resale brief has none). */
export function hasActiveLimits(limits: ShopperBriefLimits | null | undefined): boolean {
  if (!limits) return false;
  const o = objectiveLimits(limits);
  return (
    o.excludeTitleBrands ||
    o.excludeAccidents ||
    o.makes.length > 0 ||
    o.milesMax != null ||
    o.yearMin != null ||
    o.yearMax != null ||
    o.radiusWidened ||
    (limits.judged?.length ?? 0) > 0 ||
    limits.minProfitUsd != null
  );
}

const usd = (n: number) => `$${n.toLocaleString("en-US")}`;
/** What code filters on, in plain words. Always states both history limits. */
export function objectiveLimitLines(limits: ShopperBriefLimits | null | undefined): string[] {
  if (!limits) return [];
  const o = objectiveLimits(limits);
  const out: string[] = [];
  if (o.makes.length) out.push(`Makes: ${o.makes.join(", ")} only`);
  if (o.milesMax != null) out.push(`Mileage: at most ${o.milesMax.toLocaleString("en-US")} miles`);
  if (o.yearMin != null && o.yearMax != null) out.push(`Years: ${o.yearMin} to ${o.yearMax}`);
  else if (o.yearMin != null) out.push(`Years: ${o.yearMin} or newer`);
  else if (o.yearMax != null) out.push(`Years: ${o.yearMax} or older`);
  out.push(
    o.excludeTitleBrands
      ? "Title: cars whose title brand (salvage, rebuilt, flood, lemon) the listing or seller states are left out, and a title nobody states stays unknown (no VIN title report is run), weighed rather than assumed clean"
      : "Title: branded titles are not ruled out (shown when known)",
  );
  out.push(
    o.excludeAccidents
      ? "Accidents: cars with a reported accident are left out"
      : "Accidents: not ruled out; reported accidents are shown and weighed, not filtered",
  );
  if (o.radiusWidened) out.push("Radius: you agreed to search beyond it");
  return out;
}

/** What the screening model and the review graph weigh (never a code filter), in plain words. */
export function judgedLimitLines(limits: (ShopperBriefLimits & { bodyStyle?: string | null }) | null | undefined): string[] {
  if (!limits) return [];
  const legacyBody = typeof limits.bodyStyle === "string" && limits.bodyStyle.trim() ? [limits.bodyStyle.trim()] : [];
  const out = [...legacyBody, ...(limits.judged ?? [])].map((w) => w.trim()).filter(Boolean);
  if (limits.minProfitUsd != null) out.push(`profit of at least ${usd(limits.minProfitUsd)} after costs, judged after the profit math`);
  return out;
}

/** A full limits object from the fields that are set (the rest = none). */
export function briefLimits(set: Partial<ShopperBriefLimits> = {}): ShopperBriefLimits {
  return { ...NO_BRIEF_LIMITS, makes: [], judged: [], ...set };
}
