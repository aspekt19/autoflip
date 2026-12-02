const INTERNAL =
  /upstash|af_uid|auth\.js|firebase|email-link|sk_live|sk_test_|node_env|\bvercel\b|money_store|providerAccount|anonymousUserId|\buserId\b|https?:\/\//i;

/** Raw SERV / graph transport text that must never reach a shopper. */
const SERV_INTERNAL =
  /SERV graph\b|server_error|Graph run failed|tool rounds without finishing|already started \d+ search runs|previous_response_id|function_call|\bgr_[0-9a-f]+|\bresp_[0-9a-f-]+|\brunId=|HTTP \d{3}/i;

export function looksLikeInternalServError(text: string | null | undefined): boolean {
  const value = (text ?? "").trim();
  return !value ? false : SERV_INTERNAL.test(value);
}

/**
 * Copy that can be shown on a buyer page. Auth and storage failures stay plain.
 * Raw JSON, internal ids, provider names, and SERV graph errors fall back to the supplied sentence.
 */
export function buyerFacingFailure(
  error: string | null | undefined,
  message: string | null | undefined,
  fallback: string,
): string {
  if (error === "auth_unconfigured" || error === "money_store_unconfigured") {
    return "Sign-in is not available yet.";
  }
  if (error === "auth_required") return "Sign in to continue.";
  if (error === "email_required" || error === "email_unverified") {
    return "Use a verified email to continue.";
  }
  const text = message?.trim() ?? "";
  if (!text || text.startsWith("{") || text.startsWith("[") || INTERNAL.test(text) || looksLikeInternalServError(text)) {
    return fallback;
  }
  return text;
}

/** Honest shopper copy when the latest search field is too broad for the review to finish. */
export const SEARCH_FIELD_TOO_BROAD_MESSAGE =
  "This search found more matching cars than we can review in time. Try adding a preference such as a body size, a few models, or a year range. Nothing was charged.";

export const SEARCH_TRIAGE_FAILED_MESSAGE =
  "I couldn't finish choosing which matching cars to review just now. Please try again. Nothing was charged.";

const GRAPH_DIRECTED_CAPACITY =
  /review can only finish|Refine your own search filters|review_capacity|Call search_listings with your refined filters|Code does not rank or drop cars|latest eligible set is at most|say that you cannot narrow further|This count is the latest search only|from the latest search meet the brief's hard limits|The latest search returned no cars that meet the brief's hard limits|later triage desk/i;

/** True when a string is an internal graph instruction, not shopper copy. */
export function isGraphDirectedCapacityText(text: string | null | undefined): boolean {
  return GRAPH_DIRECTED_CAPACITY.test((text ?? "").trim());
}

/**
 * Map a search-loop failure to shopper copy. Graph-facing capacity notes never pass through.
 * Timeout / HTTP wording is handled by the product chat helper that calls this.
 */
export function buyerFacingSearchFailure(
  message: string | null | undefined,
  error?: string | null,
  fallback = "We couldn't finish this search. Nothing was charged; please try again.",
): string {
  if (error === "search_triage_failed") return SEARCH_TRIAGE_FAILED_MESSAGE;
  if (error === "review_capacity_exceeded" || isGraphDirectedCapacityText(message)) {
    return SEARCH_FIELD_TOO_BROAD_MESSAGE;
  }
  const text = message?.trim() ?? "";
  if (!text || looksLikeInternalServError(text)) return fallback;
  return text;
}

