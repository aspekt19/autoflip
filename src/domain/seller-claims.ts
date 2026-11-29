/**
 * What a seller says about a car in the listing text, as read by the model.
 *
 * Nothing here interprets text: the SERV `listing_claims` step reads the seller's words and returns claims;
 * this module only checks them. A claim must quote the text exactly (a claim whose quote is not in the text
 * is dropped), it is always tagged seller-stated, and a contradiction with the car's own data is kept only
 * when it names one of the data fields we actually supplied. There are no keyword or regex lists.
 */

export const SELLER_CLAIM_KINDS = [
  "title_status",
  "accident_history",
  "owner_history",
  "condition",
  "maintenance",
  "tires",
  "modifications",
  "availability",
  "sale_terms",
  "odometer",
  "features",
  "other",
] as const;
export type SellerClaimKind = (typeof SELLER_CLAIM_KINDS)[number];

/** The data fields a claim may be compared against. */
export const SELLER_CLAIM_DATA_FIELDS = ["accident_count", "owner_count", "title_brand", "usage_type", "miles"] as const;
export type SellerClaimDataField = (typeof SELLER_CLAIM_DATA_FIELDS)[number];

export type SellerClaim = {
  kind: SellerClaimKind;
  /** The model's short restatement of what the seller said. */
  statement: string;
  /** Exact words from the seller's text. */
  quote: string;
  /** The model's judgment that a careful buyer should treat the claim as a risk. */
  concern: boolean;
  /** The supplied data field this claim contradicts, per the model. */
  conflictsWith: SellerClaimDataField | null;
  /** Always seller-stated: the seller's words, not verified by us. */
  source: "seller_stated";
};

/** The car's own data the model compares the seller's words against. Absent = not supplied. */
export type SellerClaimContext = Partial<Record<SellerClaimDataField, string | number | null>>;

const MAX_QUOTE = 200;
const MAX_STATEMENT = 160;
const MAX_CLAIMS_PER_CAR = 12;

const squash = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();

const kindSet = new Set<string>(SELLER_CLAIM_KINDS);
const fieldSet = new Set<string>(SELLER_CLAIM_DATA_FIELDS);

/**
 * Keep the claims whose quote really appears in `text`. Returns the kept claims and how many were dropped
 * (a nonzero count is journaled, never hidden).
 */
export function groundSellerClaims(
  raw: unknown,
  text: string,
  context: SellerClaimContext = {},
): { claims: SellerClaim[]; dropped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const haystack = squash(text);
  const claims: SellerClaim[] = [];
  let dropped = 0;
  for (const item of list) {
    if (!item || typeof item !== "object") {
      dropped += 1;
      continue;
    }
    const r = item as Record<string, unknown>;
    const quote = typeof r.quote === "string" ? r.quote.replace(/\s+/g, " ").trim().slice(0, MAX_QUOTE) : "";
    const statement = typeof r.statement === "string" ? r.statement.replace(/\s+/g, " ").trim().slice(0, MAX_STATEMENT) : "";
    const kind = typeof r.kind === "string" && kindSet.has(r.kind) ? (r.kind as SellerClaimKind) : "other";
    if (!quote || !statement || !haystack.includes(squash(quote))) {
      dropped += 1;
      continue;
    }
    const field = typeof r.conflictsWith === "string" && fieldSet.has(r.conflictsWith) ? (r.conflictsWith as SellerClaimDataField) : null;
    // A contradiction needs something to contradict: the field must have been supplied for this car.
    const suppliedValue = field ? context[field] : null;
    const conflictsWith = field && suppliedValue != null && suppliedValue !== "" ? field : null;
    if (claims.length >= MAX_CLAIMS_PER_CAR) {
      dropped += 1;
      continue;
    }
    claims.push({ kind, statement, quote, concern: r.concern === true, conflictsWith, source: "seller_stated" });
  }
  return { claims, dropped };
}

/** One car's seller text, as far as we got. */
export type SellerTextResult = {
  /** known: the page was read and interpreted. unknown: read, but it said nothing usable. not_checked: no text (reason says why). */
  state: "known" | "unknown" | "not_checked";
  reason: string | null;
  /** The page the text came from. */
  url: string | null;
  /** Bounded seller words (description and features), for the card and the graph. */
  text: string | null;
  claims: SellerClaim[];
  droppedClaims: number;
  checkedAt: string | null;
};

export function notChecked(reason: string, url: string | null = null): SellerTextResult {
  return { state: "not_checked", reason, url, text: null, claims: [], droppedClaims: 0, checkedAt: null };
}
