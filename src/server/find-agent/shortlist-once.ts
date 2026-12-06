/**
 * One bounded F_SHORTLIST run after F_TRIAGE, then the caller runs F_DECIDE.
 * Kept in the repo so the v4 path can be removed later. The live Find chain now
 * uses text-only F_SCREEN (`screen-once.ts`). This runner is not a fallback when
 * F_SCREEN is unset.
 *
 * This replaced the old Find select loop that started a new F_SHORTLIST run on
 * every missed submit_picks (Find#8: 24 new runs, growing request, no F_DECIDE).
 *
 * Request contract (Find#11): send `brief` as the same {facts, limits} object F_TRIAGE
 * already receives, plus `confirmed_brief` (JSON string of that object) and
 * `shopper_requirements` (the confirmed brief in plain words). Keep `cars`/`judgments`.
 *
 * Evidence contract: the graph chooses which checks to run in one pause; code runs
 * them in parallel and resumes once; then the graph submits. Bound: one evidence
 * round, at most two. Code does not choose checks or invent a shortlist.
 *
 * The live F_SHORTLIST v3 graph (gr_9c24e932adcc4789) was rebuilt submit-only after
 * v2 looped evidence tools and never submitted. A new v4 graph is required for the
 * batched evidence round (see docs/graphs/expansion/f-shortlist-v4.txt).
 */
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { F_SHORTLIST_ITEM_CAP } from "@/server/serv/graph-batch-caps";
import { withListingKey } from "@/server/serv/graph-loop-evidence";
import { CHAIN_SHORTLIST_REPLY_FORMAT } from "@/server/serv/graph-evidence-round";
import { confirmedBriefText } from "@/server/serv/search-triage-graph";
import {
  createFindAgentToolState,
  executeFindAgentTool,
  findAgentResponsesTools,
  type FindAgentShopperFacts,
  type FindAgentToolDeps,
  type FindAgentToolState,
} from "@/server/find-agent/tools";
import type { FindAgentJournalEntry } from "@/server/find-agent/loop";


/** The shortlist graph may name at most five cars. We enforce this because v4's submit_shortlist validation is weak. */
export const SHORTLIST_MAX_PICKS = 5;

export type FindShortlistOnceResult =
  | {
      ok: true;
      nothingFits: false;
      vins: string[];
      reasons: Record<string, string>;
      others: string;
      journal: FindAgentJournalEntry[];
    }
  | {
      ok: true;
      nothingFits: true;
      reason: string;
      journal: FindAgentJournalEntry[];
    }
  | { ok: false; error: string; message: string; journal: FindAgentJournalEntry[] };

/** One inventory row in the field names F_SHORTLIST v3 scripts read (`cars`, `key`, `asking_price`). */
export function shortlistCarRow(listing: Listing): Record<string, unknown> {
  const price = listing.priceUsd;
  return withListingKey({
    key: listing.vin.toUpperCase(),
    vin: listing.vin.toUpperCase(),
    year: listing.year,
    make: listing.make,
    model: listing.model,
    trim: listing.trim,
    price,
    price_usd: price,
    asking_price: price,
    miles: listing.miles,
    // Graph prompts name this field "distance"; keep the aliases the page and older rows use.
    distance: listing.distanceMiles ?? null,
    distance_mi: listing.distanceMiles ?? null,
    distanceMiles: listing.distanceMiles ?? null,
    accidents: listing.accidentCount ?? null,
    owners: listing.ownerCount ?? null,
    title: listing.titleBrand ?? null,
    body: listing.bodyStyle ?? null,
    bodyStyle: listing.bodyStyle ?? null,
    city: listing.city ?? null,
    state: listing.state ?? null,
    drivetrain: listing.drivetrain ?? null,
  });
}

/**
 * Structured brief in the same shape F_TRIAGE already receives ({facts, limits}).
 * Confirmed brief fields win; recorded shopper facts fill only what the brief omits.
 */
export function shortlistBriefObject(
  brief: ShopperBrief | null,
  shopperFacts?: FindAgentShopperFacts | null,
): { facts: Record<string, unknown>; limits: NonNullable<FindAgentShopperFacts["limits"]> | null } {
  const facts: Record<string, unknown> = { ...(shopperFacts ?? {}) };
  if (brief) {
    facts.budgetUsd = brief.budget.maxUsd ?? shopperFacts?.budgetUsd ?? null;
    facts.zip = brief.zip ?? shopperFacts?.zip ?? null;
    facts.radiusMi = brief.radiusMi ?? shopperFacts?.radiusMi ?? null;
    if (brief.summary) facts.summary = brief.summary;
    if (brief.budget.userQuote) facts.userQuote = brief.budget.userQuote;
    if (brief.notes) facts.notes = brief.notes;
    if (brief.hardConstraints) facts.hardConstraints = brief.hardConstraints;
    if (brief.softConstraints) facts.softConstraints = brief.softConstraints;
  }
  return { facts, limits: brief?.limits ?? shopperFacts?.limits ?? null };
}

export function shortlistShopperRequirements(brief: ShopperBrief | null, transcript?: string | null): string {
  if (brief) {
    return `Shopper CONFIRMED the search brief:\n${formatShopperBriefForPeople(brief, { confirmed: true })}`;
  }
  return (transcript ?? "").trim();
}

/** Request body: `brief` is the field F_SHORTLIST scripts read; confirmed_brief matches F_TRIAGE. */
export function buildFindShortlistRequest(input: {
  brief: ShopperBrief | null;
  shopperFacts?: FindAgentShopperFacts | null;
  transcript?: string | null;
  cars: readonly Listing[];
}): { task: string; request: Record<string, unknown>; replyFormat: string } {
  const rows = input.cars.map(shortlistCarRow);
  const cap = F_SHORTLIST_ITEM_CAP.cap;
  const inThisRun = rows.slice(0, cap);
  const transcript = (input.transcript ?? "").trim();
  const brief = shortlistBriefObject(input.brief, input.shopperFacts);
  const shopperRequirements = shortlistShopperRequirements(input.brief, transcript);
  const request: Record<string, unknown> = {
    product: "find",
    brief,
    confirmed_brief: confirmedBriefText(brief),
    shopper_requirements: shopperRequirements,
    conversation: [shopperRequirements, transcript].filter((row, index, all) => row && all.indexOf(row) === index),
    inventory: inThisRun,
    cars: inThisRun,
    judgments: [],
    check_evidence: [],
    tool_history: [],
  };
  if (rows.length > cap) {
    request.shortlist_batch = {
      cars_total: rows.length,
      cars_in_this_run: cap,
      cars_not_in_this_run: rows.length - cap,
      order_rule:
        "Cars are sent in the order the triage graph named them. This cap is the shortlist graph's run budget, not a ranking.",
      reason: `F_SHORTLIST v4 reviews up to ${cap} cars in one run, so at most ${cap} of the ${rows.length} triage picks go into this run. The further ${rows.length - cap} cars still exist; they are not hidden.`,
    };
  }
  return {
    task: "find_shortlist",
    request,
    replyFormat: CHAIN_SHORTLIST_REPLY_FORMAT,
  };
}

function parseVin(raw: unknown): string | null {
  const text = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/^VIN:/, "");
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(text) ? text : null;
}

function pickReason(rec: Record<string, unknown>): string | null {
  for (const key of ["why", "reason"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Validation only: every submitted pick must be a VIN we actually sent, there may be at most
 * SHORTLIST_MAX_PICKS, and each pick needs a written reason. We do not drop, pad, rank, or invent
 * a reason. v4's own submit_shortlist check does not enforce this correspondence.
 */
export function validateShortlistPicks(
  items: unknown,
  allowed: ReadonlySet<string>,
): { ok: true; vins: string[]; reasons: Record<string, string> } | { ok: false; error: string } {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, error: "submit_picks must name at least one car from the cars actually sent." };
  }
  if (items.length > SHORTLIST_MAX_PICKS) {
    return { ok: false, error: `submit_picks may name at most ${SHORTLIST_MAX_PICKS} cars.` };
  }
  const vins: string[] = [];
  const reasons: Record<string, string> = {};
  for (const item of items) {
    const rec = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
    const vin = parseVin(rec.vin ?? rec.key);
    if (!vin) {
      return { ok: false, error: "submit_picks must name each car by the exact VIN from the cars array." };
    }
    if (!allowed.has(vin)) {
      return { ok: false, error: `submit_picks named ${vin}, which was not in the cars sent to this run.` };
    }
    if (vins.includes(vin)) {
      return { ok: false, error: `submit_picks named ${vin} more than once.` };
    }
    const reason = pickReason(rec);
    if (!reason) {
      return { ok: false, error: `submit_picks must include a written reason for ${vin}.` };
    }
    vins.push(vin);
    reasons[vin] = reason;
  }
  return { ok: true, vins, reasons };
}



