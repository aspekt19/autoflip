/**
 * SERV submit_brief payload + budget quote check.
 * Code does not parse shopper chat into fields — SERV extracts; quote check is structural.
 */
import { hasActiveLimits, judgedLimitLines, objectiveLimitLines, parseBriefLimits, type ShopperBriefLimits } from "./brief-limits";
import { REPAIR_ABILITIES, type RepairAbility } from "./need";

export type ShopperBriefBudget = {
  maxUsd: number | null;
  /** Verbatim shopper words that stated the budget — must appear in the chat transcript. */
  userQuote: string | null;
};

/** Structured constraint row SERV may emit on submit_brief (no chat parsing). */
export type ShopperBriefConstraint = {
  key: string;
  value: string;
};

/** SERV-stated risk for a user constraint (or brief-level risk). No chat parsing. */
export type ShopperBriefRiskNote = {
  key: string;
  risk: string;
};

export type ShopperBrief = {
  summary: string;
  budget: ShopperBriefBudget;
  zip: string | null;
  radiusMi: number | null;
  notes: string | null;
  /** Hard constraints SERV already structured on submit_brief: the shopper's words, for the model and graph. */
  hardConstraints?: ShopperBriefConstraint[];
  /** The limits code enforces (structured, confirmed on the brief card). Briefs saved before this field enforce none. */
  limits?: ShopperBriefLimits;
  /** Soft / preference constraints SERV already structured on submit_brief. */
  softConstraints?: ShopperBriefConstraint[];
  /** Relaxations the shopper already agreed to (from SERV, not code inference). */
  agreedRelaxations?: ShopperBriefConstraint[];
  /**
   * Risks of each user constraint (and brief-level risks). Resale profit-first:
   * required on the brief card when the shopper added optional constraints.
   */
  riskNotes?: ShopperBriefRiskNote[];
  /**
   * Resale: true when the shopper declined optional constraints — brief is
   * budget + location/radius only (broad profit search; invent no body/type).
   */
  budgetOnly?: boolean;
  /**
   * Resale: true when the shopper will not spend on repairs. Cost math uses $0 reconditioning.
   * Absent or false on briefs saved before this field.
   */
  asIs?: boolean;
  /** Resale: the shopper's stated repair skill, when they will do some work. */
  repairAbility?: RepairAbility;
  /** Resale: sell-by window in days, when the shopper set one. */
  sellWithinDays?: number | null;
};

export type BudgetQuoteCheckStatus = "valid" | "null" | "fabricated" | "mismatch";

export type BudgetQuoteCheck =
  | { ok: true; status: "valid" | "null" }
  | { ok: false; status: "fabricated" | "mismatch"; message: string };

/** Content-agnostic chat abuse limits (not topic classification). */
export const SERV_CHAT_MAX_MESSAGE_CHARS = 4_000;
export const SERV_CHAT_MAX_USER_TURNS = 40;

export const SERV_TOPIC_SCOPE_RULE =
  "Lemonless car scope only: finding, buying, flipping, or checking used cars and related dealer inventory. If the shopper asks about anything outside that scope, politely decline in chat, do not call tools, and do not call submit_brief.";

/** The quote is the shopper's words; ignore case and runs of whitespace so a copy with ordinary formatting still counts. */
function transcriptIncludesQuote(transcript: string, quote: string): boolean {
  if (transcript.includes(quote)) return true;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const needle = norm(quote);
  return Boolean(needle) && norm(transcript).includes(needle);
}

export function checkBudgetUserQuote(
  budget: ShopperBriefBudget,
  transcript: string,
): BudgetQuoteCheck {
  const maxUsd = budget.maxUsd;
  const quote = typeof budget.userQuote === "string" ? budget.userQuote.trim() : "";
  if ((maxUsd == null || !Number.isFinite(maxUsd)) && !quote) {
    return { ok: true, status: "null" };
  }
  if (!quote) {
    return {
      ok: false,
      status: "fabricated",
      message: "budget.userQuote is required when budget.maxUsd is set — quote the shopper's words.",
    };
  }
  if (!transcriptIncludesQuote(transcript, quote)) {
    return {
      ok: false,
      status: "fabricated",
      message: "budget.userQuote must be verbatim text from the shopper chat transcript.",
    };
  }
  if (maxUsd == null || !Number.isFinite(maxUsd)) {
    return { ok: true, status: "valid" };
  }
  const digits = String(Math.round(maxUsd));
  const quoteDigits = quote.replace(/[^\d]/g, "");
  // Objective check only (live Find 19: "around 15 grand" was rejected twice for 15000): a number in the quote must
  // be the amount or the amount in thousands. A quote with no digits ("fifteen grand") is the shopper's own words,
  // verbatim; reading it is SERV's job, and the shopper confirms the number on the brief card.
  const numbers = (quote.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, "")));
  const readsAsAmount = numbers.some((n) => n === Math.round(maxUsd) || Math.round(n * 1000) === Math.round(maxUsd));
  if (numbers.length > 0 && !readsAsAmount && !quoteDigits.includes(digits) && !digitsIncludesLoose(quote, Math.round(maxUsd))) {
    return {
      ok: false,
      status: "mismatch",
      message: `budget.maxUsd ${digits} does not match numbers in budget.userQuote.`,
    };
  }
  return { ok: true, status: "valid" };
}

/** Accept "$15k" / "15,000" / "15k" style quotes for a dollar ceiling. */
function digitsIncludesLoose(quote: string, maxUsd: number): boolean {
  const lower = quote.toLowerCase();
  if (maxUsd >= 1000 && maxUsd % 1000 === 0) {
    const k = String(maxUsd / 1000);
    if (new RegExp(`\\b${k}\\s*k\\b`).test(lower)) return true;
  }
  const withCommas = maxUsd.toLocaleString("en-US");
  if (quote.includes(withCommas) || quote.includes(String(maxUsd))) return true;
  return false;
}

export function parseShopperBrief(raw: unknown):
  | { ok: true; brief: ShopperBrief }
  | { ok: false; issues: Array<{ field: string; message: string }> } {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "submit_brief args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const issues: Array<{ field: string; message: string }> = [];
  const summary = typeof row.summary === "string" ? row.summary.trim().slice(0, 400) : "";
  if (!summary) issues.push({ field: "summary", message: "summary is required." });
  else if (isPlaceholderShopperText(summary)) {
    issues.push({
      field: "summary",
      message: "summary must be a real brief, not a placeholder such as redacted.",
    });
  }

  const budgetRaw =
    row.budget && typeof row.budget === "object" && !Array.isArray(row.budget)
      ? (row.budget as Record<string, unknown>)
      : null;
  if (!budgetRaw) {
    issues.push({ field: "budget", message: "budget { maxUsd, userQuote } is required." });
  }
  let maxUsd: number | null = null;
  if (budgetRaw && budgetRaw.maxUsd != null && budgetRaw.maxUsd !== "") {
    const n = typeof budgetRaw.maxUsd === "number" ? budgetRaw.maxUsd : Number(budgetRaw.maxUsd);
    if (!Number.isFinite(n) || n < 1000 || n > 500_000) {
      issues.push({ field: "budget.maxUsd", message: "budget.maxUsd must be a dollar amount or null." });
    } else {
      maxUsd = Math.round(n);
    }
  }
  const userQuote =
    budgetRaw && typeof budgetRaw.userQuote === "string" ? budgetRaw.userQuote.trim().slice(0, 200) : null;

  let zip: string | null = null;
  if (row.zip != null && row.zip !== "") {
    const z = String(row.zip).trim();
    if (!/^\d{5}$/.test(z)) issues.push({ field: "zip", message: "zip takes only the five digits (for example 30122), no words, or null. Put a distance in radiusMi. If the shopper already gave a ZIP, fix this yourself; do not ask them again." });
    else zip = z;
  }
  let radiusMi: number | null = null;
  const hasRadiusKey = Object.prototype.hasOwnProperty.call(row, "radiusMi");
  if (!hasRadiusKey) {
    issues.push({
      field: "radiusMi",
      message:
        "radiusMi is required. Pick a sensible miles default when the shopper named a city/ZIP; use null only when they asked for nationwide.",
    });
  } else if (row.radiusMi != null && row.radiusMi !== "") {
    const n = typeof row.radiusMi === "number" ? row.radiusMi : Number(row.radiusMi);
    if (!Number.isFinite(n) || n < 1 || n > 3000) {
      issues.push({ field: "radiusMi", message: "radiusMi must be miles or null for nationwide." });
    } else radiusMi = Math.round(n);
  } else if (row.radiusMi === null) {
    radiusMi = null;
  } else {
    issues.push({
      field: "radiusMi",
      message:
        "radiusMi is required. Pick a sensible miles default when the shopper named a city/ZIP; use null only when they asked for nationwide.",
    });
  }
  // City/ZIP searches must carry a miles radius — nationwide only when the shopper said so (null + no ZIP).
  if (zip && radiusMi == null && !issues.some((i) => i.field === "radiusMi")) {
    issues.push({
      field: "radiusMi",
      message:
        "radiusMi must be a positive miles value when zip is set. Nationwide (null) is only allowed when the shopper asked for nationwide (no city/ZIP).",
    });
  }
  const notes = typeof row.notes === "string" ? row.notes.trim().slice(0, 400) || null : null;
  const hardConstraints = parseBriefConstraintList(row.hardConstraints);
  const softConstraints = parseBriefConstraintList(row.softConstraints);
  const agreedRelaxations = parseBriefConstraintList(row.agreedRelaxations);
  const riskNotes = parseBriefRiskNotes(row.riskNotes);
  const parsedLimits = parseBriefLimits(row.limits);
  issues.push(...parsedLimits.issues);
  let budgetOnly: boolean | undefined;
  if (Object.prototype.hasOwnProperty.call(row, "budgetOnly")) {
    if (typeof row.budgetOnly === "boolean") budgetOnly = row.budgetOnly;
    else {
      issues.push({ field: "budgetOnly", message: "budgetOnly must be a boolean when set." });
    }
  }
  let asIs: boolean | undefined;
  if (Object.prototype.hasOwnProperty.call(row, "asIs")) {
    if (typeof row.asIs === "boolean") asIs = row.asIs;
    else issues.push({ field: "asIs", message: "asIs must be true or false when set." });
  }
  let repairAbility: RepairAbility | undefined;
  if (Object.prototype.hasOwnProperty.call(row, "repairAbility")) {
    if (typeof row.repairAbility === "string" && REPAIR_ABILITIES.includes(row.repairAbility as RepairAbility)) {
      repairAbility = row.repairAbility as RepairAbility;
    } else {
      issues.push({ field: "repairAbility", message: "repairAbility must be none, minor, major, or unknown when set." });
    }
  }
  let sellWithinDays: number | null | undefined;
  if (Object.prototype.hasOwnProperty.call(row, "sellWithinDays")) {
    if (row.sellWithinDays == null || row.sellWithinDays === "") sellWithinDays = null;
    else {
      const n = typeof row.sellWithinDays === "number" ? row.sellWithinDays : Number(row.sellWithinDays);
      if (!Number.isFinite(n) || n < 1 || n > 365) {
        issues.push({ field: "sellWithinDays", message: "sellWithinDays must be days between 1 and 365, or null." });
      } else sellWithinDays = Math.round(n);
    }
  }
  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    brief: {
      summary,
      budget: { maxUsd, userQuote: userQuote || null },
      zip,
      radiusMi,
      notes,
      ...(hardConstraints.length ? { hardConstraints } : {}),
      ...(parsedLimits.limits ? { limits: parsedLimits.limits } : {}),
      ...(softConstraints.length ? { softConstraints } : {}),
      ...(agreedRelaxations.length ? { agreedRelaxations } : {}),
      ...(riskNotes.length ? { riskNotes } : {}),
      ...(budgetOnly !== undefined ? { budgetOnly } : {}),
      ...(asIs !== undefined ? { asIs } : {}),
      ...(repairAbility ? { repairAbility } : {}),
      ...(sellWithinDays !== undefined ? { sellWithinDays } : {}),
    },
  };
}

/**
 * Stand-alone platform placeholders. SERV sometimes returns the literal word
 * "redacted" when a tool argument or message was filtered or withheld (live Find #3
 * and Find #9, Dec 2 2026). That must never become a confirmable brief summary.
 */
export const SHOPPER_PLACEHOLDER_TEXT = /^(redacted|\[redacted\]|n\/a|na|none|tbd|todo|\.+|unknown)$/i;

export function isPlaceholderShopperText(text: string | null | undefined): boolean {
  return SHOPPER_PLACEHOLDER_TEXT.test((text ?? "").trim());
}

export type IntakeStatedFacts = {
  budgetUsd?: number | null;
  zip?: string | null;
  radiusMi?: number | null;
  milesMax?: number | null;
};

function shopperStatedZip(transcript: string): boolean {
  return /\b\d{5}\b/.test(transcript);
}

function shopperStatedBudgetCap(transcript: string): boolean {
  if (/\b(no budget|without a budget|don['’]t have a budget|no price limit|no max(imum)? price)\b/i.test(transcript)) {
    return false;
  }
  return /\$\s*\d|\b\d[\d,]*\s*(k|dollars)\b|\bbudget\b/i.test(transcript);
}

function shopperStatedRadius(transcript: string): boolean {
  return /\b(within|inside)\s+\d{1,4}\s*(miles|mi)\b/i.test(transcript) || /\b\d{1,4}\s*(miles|mi)\s+of\b/i.test(transcript);
}

function shopperStatedMilesCap(transcript: string): boolean {
  return /\b(under|at most|less than|below|no more than)\s+[\d,]+\s*miles\b/i.test(transcript);
}

/**
 * Validation only: the graph still chooses the values. A brief that dropped hard
 * limits already stated in intake tool calls (or clearly in the shopper's words
 * the way budget.userQuote is checked) must not be shown as confirmable.
 */
export function briefLostStatedLimits(input: {
  brief: ShopperBrief;
  stated?: IntakeStatedFacts | null;
  transcript?: string | null;
}): Array<{ field: string; message: string }> {
  const issues: Array<{ field: string; message: string }> = [];
  const brief = input.brief;
  const stated = input.stated ?? {};
  const transcript = input.transcript ?? "";

  if (stated.budgetUsd != null && (brief.budget.maxUsd == null || !Number.isFinite(brief.budget.maxUsd))) {
    issues.push({
      field: "budget.maxUsd",
      message: "The intake tools already recorded a budget. Include budget.maxUsd and budget.userQuote; do not drop it.",
    });
  } else if (shopperStatedBudgetCap(transcript) && (brief.budget.maxUsd == null || !Number.isFinite(brief.budget.maxUsd))) {
    issues.push({
      field: "budget.maxUsd",
      message: "The shopper stated a budget. Include budget.maxUsd and a verbatim budget.userQuote; do not leave the budget empty.",
    });
  }

  if (stated.zip && !brief.zip) {
    issues.push({
      field: "zip",
      message: "The intake tools already recorded a ZIP. Include it; do not replace it with a nationwide search.",
    });
  } else if (shopperStatedZip(transcript) && !brief.zip) {
    issues.push({
      field: "zip",
      message: "The shopper stated a ZIP code. Include zip and radiusMi; do not replace them with a nationwide search.",
    });
  }

  if (stated.radiusMi != null && brief.radiusMi == null) {
    issues.push({
      field: "radiusMi",
      message: "The intake tools already recorded a search radius. Include radiusMi; do not drop it.",
    });
  } else if (shopperStatedRadius(transcript) && brief.radiusMi == null) {
    issues.push({
      field: "radiusMi",
      message: "The shopper stated a search radius. Include radiusMi; do not drop it.",
    });
  }

  if (stated.milesMax != null && brief.limits?.milesMax == null) {
    issues.push({
      field: "limits.milesMax",
      message: "The intake tools already recorded a mileage cap. Include limits.milesMax; do not drop it.",
    });
  } else if (shopperStatedMilesCap(transcript) && brief.limits?.milesMax == null) {
    issues.push({
      field: "limits.milesMax",
      message: "The shopper stated a mileage cap. Include limits.milesMax; do not drop it.",
    });
  }

  return issues;
}


function parseBriefConstraintList(raw: unknown): ShopperBriefConstraint[] {
  if (!Array.isArray(raw)) return [];
  const out: ShopperBriefConstraint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key.trim().slice(0, 80) : "";
    const value = typeof row.value === "string" ? row.value.trim().slice(0, 200) : "";
    if (key && value) out.push({ key, value });
  }
  return out.slice(0, 24);
}

function parseBriefRiskNotes(raw: unknown): ShopperBriefRiskNote[] {
  if (!Array.isArray(raw)) return [];
  const out: ShopperBriefRiskNote[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key.trim().slice(0, 80) : "";
    const risk = typeof row.risk === "string" ? row.risk.trim().slice(0, 280) : "";
    if (key && risk) out.push({ key, risk });
  }
  return out.slice(0, 24);
}

/** Body/type keys SERV must not invent on a budget-only Resale brief. */
export const RESALE_INVENTED_BODY_KEYS = new Set([
  "body",
  "bodyStyle",
  "bodyFamily",
  "body_type",
  "type",
  "vehicleType",
]);

/** search_listings fields that slice inventory by vehicle, not budget/location. */
export const RESALE_BUDGET_ONLY_SEARCH_STRIP_KEYS = [
  "bodyStyle",
  "bodyFamily",
  "make",
  "model",
  "yearMin",
  "yearMax",
  "milesMax",
] as const;

/**
 * Budget-only Resale: keep budget + ZIP/radius filters; drop invented vehicle
 * slice filters. Code does not parse chat — it enforces the confirmed brief.
 */
export function stripBudgetOnlySearchArgs(raw: unknown): {
  args: unknown;
  dropped: string[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { args: raw, dropped: [] };
  }
  const row = { ...(raw as Record<string, unknown>) };
  const dropped: string[] = [];
  for (const key of RESALE_BUDGET_ONLY_SEARCH_STRIP_KEYS) {
    const value = row[key];
    if (value != null && value !== "") {
      dropped.push(key);
      delete row[key];
    }
  }
  return { args: row, dropped };
}

/**
 * Resale profit-first structural checks on a parsed brief (no chat parsing).
 * Budget + quote required; budget-only → no invented body/type hard constraints.
 */
export function validateResaleProfitFirstBrief(
  brief: ShopperBrief,
): { ok: true } | { ok: false; issues: Array<{ field: string; message: string }> } {
  const issues: Array<{ field: string; message: string }> = [];
  if (brief.budget.maxUsd == null || !Number.isFinite(brief.budget.maxUsd)) {
    issues.push({
      field: "budget.maxUsd",
      message: "Resale requires budget.maxUsd — ask for budget first (profit within budget).",
    });
  }
  if (!brief.budget.userQuote?.trim()) {
    issues.push({
      field: "budget.userQuote",
      message: "Resale requires budget.userQuote — verbatim shopper words for the budget.",
    });
  }
  const hard = brief.hardConstraints ?? [];
  const budgetOnly = brief.budgetOnly === true || hard.length === 0;
  if (brief.budgetOnly === true && hasActiveLimits(brief.limits)) {
    issues.push({
      field: "limits",
      message: "Budget-only Resale brief must not set limits — invent none; search broadly by expected profit.",
    });
  }
  if (brief.budgetOnly === true && hard.length > 0) {
    // Budget-only = budget + location/radius only — no invented body/type/make filters.
    for (const row of hard) {
      const inventedBody =
        RESALE_INVENTED_BODY_KEYS.has(row.key) ||
        RESALE_INVENTED_BODY_KEYS.has(row.key.toLowerCase()) ||
        ["body", "bodystyle", "bodyfamily", "bodytype", "type", "vehicletype"].includes(
          row.key.toLowerCase().replace(/[^a-z0-9]+/g, ""),
        );
      issues.push({
        field: "hardConstraints",
        message: inventedBody
          ? `Budget-only Resale brief must not invent body/type constraint "${row.key}". Search broadly by expected profit.`
          : `Budget-only Resale brief must not include hard constraint "${row.key}" — invent none; search broadly by expected profit.`,
      });
    }
  } else if (!budgetOnly) {
    // User-added constraints are hard — each needs a risk note on the brief card.
    const riskKeys = new Set((brief.riskNotes ?? []).map((r) => r.key));
    for (const row of hard) {
      if (!riskKeys.has(row.key)) {
        issues.push({
          field: "riskNotes",
          message: `Missing risk note for hard constraint "${row.key}" — highlight the risk on the brief card.`,
        });
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true };
}

const PENDING_BRIEF_CLARIFICATION =
  /(?:please\s+confirm\b)|(?:please\s+(?:provide|share|enter|give|send)\b)|(?:\bprovide a\b[\s\S]{0,60}\b(?:zip|radius|budget)\b)|(?:\bconfirm this\s+(?:radius|zip|budget|location|brief)\b)/i;

function isPendingBriefClarification(sentence: string): boolean {
  const text = sentence.trim();
  if (!text) return false;
  if (PENDING_BRIEF_CLARIFICATION.test(text)) return true;
  if (/\?\s*$/.test(text) && /\b(?:zip|radius|budget|confirm|provide)\b/i.test(text)) return true;
  return false;
}

/** Drop leftover shopper questions from notes once the brief is confirmed. Keep factual sentences. */
export function stripPendingBriefClarifications(notes: string | null | undefined): string | null {
  if (!notes?.trim()) return null;
  const parts = notes
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !isPendingBriefClarification(part));
  const kept = parts.join(" ").trim();
  return kept || null;
}

export function briefForConfirmation(brief: ShopperBrief): ShopperBrief {
  return { ...brief, notes: stripPendingBriefClarifications(brief.notes) };
}

export function formatShopperBriefCard(
  brief: ShopperBrief,
  options: { confirmed?: boolean } = {},
): string {
  const lines = [brief.summary];
  if (brief.budget.maxUsd != null) {
    const q = brief.budget.userQuote ? ` (“${brief.budget.userQuote}”)` : "";
    lines.push(`Budget: $${brief.budget.maxUsd.toLocaleString("en-US")}${q}`);
  } else if (brief.budget.userQuote) {
    lines.push(`Budget: ${brief.budget.userQuote}`);
  }
  if (brief.zip) {
    const r =
      brief.radiusMi != null
        ? ` · ${brief.radiusMi} mi`
        : " · radius required (nationwide only if shopper asked)";
    lines.push(`Location: ${brief.zip}${r}`);
  } else if (brief.radiusMi != null) {
    lines.push(`Radius: ${brief.radiusMi} mi`);
  } else {
    lines.push("Location: nationwide");
  }
  if (brief.budgetOnly === true) {
    lines.push("Scope: budget + location only — broad search by expected profit (no body/type invented).");
  }
  if (brief.asIs === true) lines.push("Cost math: reconditioning is $0 (as-is).");
  if (brief.repairAbility && brief.repairAbility !== "unknown") lines.push(`Repair skill: ${brief.repairAbility}.`);
  if (brief.sellWithinDays != null) lines.push(`Sell within ${brief.sellWithinDays} days.`);
  if (brief.hardConstraints?.length) {
    lines.push(
      `Hard: ${brief.hardConstraints.map((c) => `${c.key}=${c.value}`).join("; ")}`,
    );
  }
  const objective = objectiveLimitLines(brief.limits);
  if (objective.length) lines.push(`Checked by code (objective limits): ${objective.join("; ")}`);
  const judged = judgedLimitLines(brief.limits);
  if (judged.length) lines.push(`Weighed by the screening model and review graph, never a code filter: ${judged.join("; ")}`);
  if (brief.softConstraints?.length) {
    lines.push(
      `Soft: ${brief.softConstraints.map((c) => `${c.key}=${c.value}`).join("; ")}`,
    );
  }
  if (brief.agreedRelaxations?.length) {
    lines.push(
      `Agreed relaxations: ${brief.agreedRelaxations.map((c) => `${c.key}=${c.value}`).join("; ")}`,
    );
  }
  if (brief.riskNotes?.length) {
    lines.push(
      `Risks: ${brief.riskNotes.map((r) => `${r.key} — ${r.risk}`).join("; ")}`,
    );
  }
  const notes = options.confirmed ? stripPendingBriefClarifications(brief.notes) : brief.notes;
  if (notes) lines.push(notes);
  return lines.join("\n");
}

/** "vehicle_type" → "Vehicle type". Keys come from SERV's brief; no list of known keys. */
function readableKey(key: string): string {
  const words = key.replace(/[_\-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

/** Plain words for a bare number limit, by its key (formatting only; the value is the brief's own). */
const NUMBER_LIMIT_WORDS: Record<string, (n: string) => string> = {
  yearmin: (n) => `${n} or newer`,
  yearmax: (n) => `${n} or older`,
  milesmax: (n) => `under ${Number(n).toLocaleString("en-US")} miles`,
};

/**
 * One brief constraint as people read it (chat card and run page, live Find 19: the run page showed
 * "Hard yearMin=2015"). The shopper's own words, not field names: a value that says what it is ("clean title only")
 * stands alone; a bare number gets plain words for its key, else a readable label.
 */
export function shopperConstraintText(c: ShopperBriefConstraint): string {
  const value = c.value.trim();
  if (!value) return "";
  if (/[a-z]{3,}/i.test(value)) return value;
  const words = NUMBER_LIMIT_WORDS[c.key.replace(/[^a-z]/gi, "").toLowerCase()];
  if (words && /^\d[\d,]*$/.test(value)) return words(value.replace(/,/g, ""));
  return `${readableKey(c.key).toLowerCase()} ${value}`;
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const head = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(head) ? head : `${head}.`;
}

/**
 * The confirmed brief as people read it (chat card, run page). Same facts as {@link formatShopperBriefCard}, which
 * stays the compact form SERV reads; this one never shows raw `key=value` pairs.
 */
export function formatShopperBriefForPeople(
  brief: ShopperBrief,
  options: { confirmed?: boolean } = {},
): string {
  const lines = [brief.summary.trim()];
  if (brief.budget.maxUsd != null) {
    lines.push(`Budget: up to $${brief.budget.maxUsd.toLocaleString("en-US")}.`);
  } else if (brief.budget.userQuote) {
    lines.push(`Budget: ${sentence(brief.budget.userQuote)}`);
  }
  if (brief.zip) {
    lines.push(brief.radiusMi != null ? `Where: within ${brief.radiusMi} miles of ${brief.zip}.` : `Where: near ${brief.zip} (no radius set yet).`);
  } else if (brief.radiusMi != null) {
    lines.push(`Where: within ${brief.radiusMi} miles.`);
  } else {
    lines.push("Where: anywhere in the US.");
  }
  if (brief.budgetOnly === true) lines.push("Scope: budget and location only, ranked by expected profit.");
  if (brief.asIs === true) lines.push("Cost math: reconditioning is $0 (as-is).");
  if (brief.repairAbility && brief.repairAbility !== "unknown") lines.push(`Repair skill: ${brief.repairAbility}.`);
  if (brief.sellWithinDays != null) lines.push(`Sell within ${brief.sellWithinDays} days.`);
  const list = (rows: ShopperBriefConstraint[] | undefined) =>
    (rows ?? []).map(shopperConstraintText).filter(Boolean).join("; ");
  if (brief.hardConstraints?.length) lines.push(`You asked for: ${list(brief.hardConstraints)}.`);
  const objective = objectiveLimitLines(brief.limits);
  if (objective.length) lines.push(`Checked by code on every car: ${objective.join("; ")}.`);
  const judged = judgedLimitLines(brief.limits);
  if (judged.length) lines.push(`Weighed by the screening model and the review graph (not a filter): ${judged.join("; ")}.`);
  if (brief.softConstraints?.length) lines.push(`Nice to have: ${list(brief.softConstraints)}.`);
  if (brief.agreedRelaxations?.length) lines.push(`You agreed to relax: ${list(brief.agreedRelaxations)}.`);
  if (brief.riskNotes?.length) {
    lines.push(`Things to know: ${brief.riskNotes.map((r) => sentence(r.risk)).filter(Boolean).join(" ")}`);
  }
  const notes = options.confirmed ? stripPendingBriefClarifications(brief.notes) : brief.notes;
  if (notes?.trim()) lines.push(sentence(notes));
  // A line the card already shows (the same text twice) is shown once; only exact repeats are dropped.
  return lines.filter((line, i) => line !== "" && lines.indexOf(line) === i).join("\n");
}

export function countUserTurns(messages: ReadonlyArray<{ role: string }>): number {
  let n = 0;
  for (const row of messages) {
    if (row.role === "user") n += 1;
  }
  return n;
}

export function chatLimitViolation(input: {
  message: string | null | undefined;
  messages: ReadonlyArray<{ role: string }>;
  addingUserMessage: boolean;
}): { ok: true } | { ok: false; message: string } {
  const text = typeof input.message === "string" ? input.message : "";
  if (text.length > SERV_CHAT_MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      message: `That message is too long (max ${SERV_CHAT_MAX_MESSAGE_CHARS} characters). Shorten it and try again.`,
    };
  }
  const turns = countUserTurns(input.messages) + (input.addingUserMessage && text.trim() ? 1 : 0);
  if (turns > SERV_CHAT_MAX_USER_TURNS) {
    return {
      ok: false,
      message: `This chat hit the turn limit (${SERV_CHAT_MAX_USER_TURNS}). Start a new chat to continue.`,
    };
  }
  return { ok: true };
}
