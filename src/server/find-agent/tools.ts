/**
 * Find-agent application tools — server-side keys only; args validated at the boundary.
 */
import { isUsableShopperFacingText } from "@/server/serv/first-turn-reply";
import { buildCarDossier, dossierPromptText } from "@/domain/car-dossier";
import type { ShopperBriefLimits } from "@/domain/brief-limits";
import { BRIEF_LIMITS_JSON_SCHEMA } from "@/domain/brief-limits";
import { searchCoverageNote, searchStrategyNote } from "@/domain/search-coverage-note";
import { listingFactsFromListing } from "@/domain/car-dossier-inputs";
import { runVinIdentityResolver, type VinIdentityResolver } from "@/io/vin-identity";
import { bodyFamily, bodyStyleMatches, providerBodyStyleParam } from "@/domain/body-style";
import { FIND_AGENT_RESULT_SCHEMA } from "@/domain/find-agent";
import {
  buyerDistanceText,
  enrichListingDistanceFromCenter,
  enrichListingDistanceFromCentroidTable,
  enrichListingDistanceFromCityState,
  enrichListingDistanceFromDealerZip,
  stampRadiusCheck,
  type GeoPoint,
} from "@/domain/geo";
import { MARKET_FEED_SORT_ONE } from "@/domain/listing-feed-policy";
import { isPassengerOrLightTruck } from "@/domain/passenger-vehicle";
import {
  classifySearchConstraints,
  duplicateSearchInfo,
  fingerprintSearchFilters,
  type SearchFilterKey,
} from "@/domain/search-listings-feedback";
import {
  assertThinSearchProxyDidNotDropProductRows,
  buildThinSearchProxyResult,
  mapBodyStyleForProvider,
} from "@/domain/serv-boundary";
import {
  agentLoopMayStartAutodevCall,
  AGENT_LOOP_BUDGET_CONTINUE,
  type AgentLoopDeadline,
} from "@/domain/agent-loop-deadline";
import {
  autodevSearch,
  autodevSearchCoverage,
  autodevZipLookup,
  SEARCH_MAX_PROVIDER_CALLS,
  listingsSearchUrl,
  type AutodevDeps,
} from "@/io/autodev";
import { complaintsFor, decodeVin, geocodeZipCity, recallsFor, type GovDeps } from "@/io/gov";
import { safetyRatingsFor } from "@/io/nhtsa-safety";
import {
  enrichListingWithVpic,
  normalizedListingUrl,
} from "@/domain/normalized-vehicle";
import {
  fuelFactFromFindEvidence,
  lookupFindFuelEvidence,
} from "@/domain/find-fuel-match";
import type { Listing } from "@/domain/types";
import type { ListingQuery } from "@/io/marketcheck";
import {
  briefLostStatedLimits,
  checkBudgetUserQuote,
  formatShopperBriefCard,
  parseShopperBrief,
  type ShopperBrief,
} from "@/domain/shopper-brief";

export const FIND_AGENT_TOOL_NAMES = [
  "ask_shopper",
  "record_shopper_facts",
  "submit_brief",
  "search_listings",
  "get_recalls_complaints",
  "get_safety_ratings",
  "get_vin_decode",
  "get_fuel_economy",
  "get_market_comps",
  "submit_picks",
  "submit_nothing_fits",
] as const;
export type FindAgentToolName = (typeof FIND_AGENT_TOOL_NAMES)[number];

/**
 * Provider price ceiling vs the shopper's max: 5% above it. Every gate enforces the budget exactly; the headroom
 * is there so same-model asks just over the budget come back as similar listings for the fair value, and so the
 * price-descending view is not all rows sitting on the cap (dealers price at round numbers: the stored Find runs
 * had 16 and 19 pooled cars at exactly the ceiling, and the dealers' own pages show those same prices).
 */
export const SEARCH_LISTINGS_PRICE_SOFT_FACTOR = 1.05;

export type SearchListingsArgs = {
  make?: string;
  model?: string;
  /** Legacy free-form body (Sedan, SUV, …). Never sent as Sedan to Auto.dev. */
  bodyStyle?: string;
  /** Preferred: car | suv | truck | van — filter after fetch; car-family omitted on provider. */
  bodyFamily?: "car" | "suv" | "truck" | "van";
  priceMaxUsd?: number;
  milesMax?: number;
  yearMin?: number;
  yearMax?: number;
  zip?: string;
  /** null / omitted = nationwide (do not invent 100). */
  radiusMi?: number;
  /** Post-filter only (automatic | manual | …). */
  transmission?: string;
  fuel?: string;
  drivetrain?: string;
  sort?: string;
  /** Provider page size for this call (SERV-chosen; capped by LIMIT_MAX). */
  limit?: number;
  /** 1-based provider page — SERV paginates so no inventory page stays hidden. */
  page?: number;
};

export type SearchFunnelStep = {
  step:
    | "provider_raw"
    | "normalized_vin_ymm"
    | "passenger_gate"
    | "transmission"
    | "body_family"
    | "price"
    | "miles"
    | "radius";
  count: number;
};

export type SearchRelaxHint =
  | "omit_body"
  | "widen_radius"
  | "raise_price"
  | "drop_transmission"
  | "drop_fuel"
  | "drop_drivetrain"
  | "next_model"
  | "widen_miles";

export type MakeModelYearArgs = {
  make: string;
  model: string;
  year: number;
};

export type MarketCompsArgs = {
  make: string;
  model: string;
  yearMin?: number;
  yearMax?: number;
  priceMaxUsd?: number;
  zip?: string;
  radiusMi?: number;
  limit?: number;
  /** Provider sort. Comps default to the shared non-bait single-call sort. */
  sort?: string;
};

export type ToolArgIssue = { field: string; message: string };

export type ToolArgResult<T> = { ok: true; value: T } | { ok: false; issues: ToolArgIssue[] };

export type ListingCard = {
  vin: string;
  /** Same as vin — ids a later graph step can cite as car_id. */
  id: string;
  /** Same as vin. */
  key: string;
  /** Same as vin. The R_SEARCH check-request script names this field car_id. */
  car_id: string;
  year: number;
  make: string;
  model: string;
  price: number | null;
  miles: number | null;
  drivetrain: string | null;
  transmission: string | null;
  fuel: string | null;
  bodyStyle: string | null;
  style: string | null;
  distanceMiles: number | null;
  /** Alias of distanceMiles for older prompts. */
  distance: number | null;
  /** "unverified" when miles could not be computed. Buyers must see this text. */
  radiusCheck: "unverified" | "known";
  distanceLabel: string;
  city: string | null;
  state: string | null;
  createdAt: string | null;
  /**
   * What the free sources say about this car, each fact with its source and what is unknown or not checked
   * (the free part of the car dossier: listing, VIN decode, history flags, photo count, days listed). The seller's
   * own words are read later, for the shortlist only.
   */
  record: string | null;
  /** Listing detail-page URL from stored auto.dev data when present. */
  listingUrl: string | null;
};

export type FindAgentShopperFacts = {
  /** SERV-extracted budget from chat — used for offer ≤ budget anti-fab. */
  budgetUsd: number | null;
  zip: string | null;
  radiusMi: number | null;
  /** Resale: confirmed brief is budget + location only (broad profit search). */
  budgetOnly?: boolean;
  /** Confirmed brief hard rows: the shopper's words, for the model. Code enforces only `limits`. */
  hardConstraints?: Array<{ key: string; value: string }>;
  /** Confirmed brief structured limits (the only limits code enforces). */
  limits?: ShopperBriefLimits;
};

export type FindAgentToolState = {
  /** VINs returned by any tool this run (uppercase). */
  knownVins: Set<string>;
  /** Full listings keyed by VIN for comps / finish mapping. */
  listingsByVin: Map<string, Listing>;
  /** Prior search_listings fingerprints this run (for duplicate detection). */
  searchFingerprints: string[];
  /**
   * Search filter keys the shopper set (origin=user on the form bag).
   * Drives constraintRoles — never a hardcoded HARD_KEYS list.
   */
  userHardKeys: Set<SearchFilterKey>;
  /** Facts SERV recorded from the chat (budget / ZIP / radius). */
  shopperFacts: FindAgentShopperFacts;
  /** When true, search / comps / submit_picks run only after brief confirm. */
  requireBriefConfirm: boolean;
  /** Shopper confirmed the pending submit_brief card. */
  briefConfirmed: boolean;
  /** Shopper agreed (via brief.agreedRelaxations) to widen beyond confirmed radius. */
  radiusWidenAgreed: boolean;
  /** Last search_listings / comps ZIP lookup returned location_not_recognized. */
  zipGeocodeFailed: boolean;
  /** Resolved buyer-center lat/lon from the last successful ZIP lookup (for distanceMiles). */
  searchCenter: { latitude: number; longitude: number; zip: string } | null;
  /** VINs that received a successful vPIC decode this run (strict fuel match). */
  vpicEnrichedVins: Set<string>;
  /** This run's VIN decode stage (50 VINs per POST, 6 POSTs), created on the first provider call. */
  vinIdentity?: VinIdentityResolver;
  /** Dealer ZIP → point, resolved once per run so later searches never lose a distance. */
  zipPoints: Map<string, Promise<{ latitude: number; longitude: number } | null>>;
  /** City+state → point, resolved once per run when a listing has no usable ZIP. */
  placePoints: Map<string, Promise<{ latitude: number; longitude: number } | null>>;
  /** Provider listing calls search_listings made in this request (bounded by SEARCH_REQUEST_MAX_PROVIDER_CALLS). */
  providerSearchCalls?: number;
  /**
   * VINs from the latest search_listings call, in that call's arrival order.
   * Used as information for the search desk (market_summary / review_capacity). Null means no search has been recorded yet.
   * An empty array means the latest search returned no VINs.
   */
  latestSearchVins: string[] | null;
  /**
   * Cars the review desk (F_SHORTLIST) may inspect: triage picks, or every eligible car when the set already
   * fits capacity. Null means triage has not run yet. An empty array means triage chose none.
   */
  triageVins: string[] | null;
  /**
   * Public-record checks the triage graph named for each review VIN.
   * An empty array means none were named for that car. Null means triage has not run.
   */
  triageChecks: Record<string, string[]> | null;
};

/**
 * Provider listing calls all search_listings calls of one request may make together. With the per-call cap this keeps
 * the searching to a few seconds of the 285 s step, so the review graph's rounds keep their time.
 */
export const SEARCH_REQUEST_MAX_PROVIDER_CALLS = 2 * SEARCH_MAX_PROVIDER_CALLS;

export type FindAgentToolDeps = {
  fetch: typeof fetch;
  autodevKey: string;
  autodev: Pick<
    AutodevDeps,
    "cache" | "counter" | "reserve" | "timeoutMs" | "maxAttempts" | "retryBaseMs" | "sleep" | "identity"
  >;
  /** Optional seed inventory already in hand (match pool). */
  seedListings?: readonly Listing[];
  /** Full shopper chat transcript for budget.userQuote verbatim checks. */
  chatTranscript?: string | null;
  /**
   * Per-hop wall budget. Checked before every Auto.dev call — if not enough
   * time remains for a full attempt, tools return request_budget (no fetch).
   */
  deadline?: AgentLoopDeadline | null;
};

/** Default page size when SERV omits limit — not a silent hide-rows cap. */
const LISTING_DEFAULT = 20;
/** Sane max rows per provider call; SERV paginates via `page` for the rest. */
const LIMIT_MAX = 50;

function asTrimmed(value: unknown, max = 80): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!t) return null;
  return t.slice(0, max);
}

function asPositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const n = Math.round(value);
    return n > 0 ? n : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return n > 0 ? n : null;
  }
  return null;
}

function asYear(value: unknown): number | null {
  const n = asPositiveInt(value);
  if (n == null) return null;
  if (n < 1980 || n > 2100) return null;
  return n;
}

/** US ZIP: 5 digits, optional +4. */
export function parseZipArg(value: unknown): ToolArgResult<string | undefined> {
  if (value == null || value === "") return { ok: true, value: undefined };
  const raw = asTrimmed(value, 20);
  if (!raw) return { ok: true, value: undefined };
  if (!/^\d{5}(-\d{4})?$/.test(raw)) {
    return { ok: false, issues: [{ field: "zip", message: "zip must be a 5-digit US ZIP (optional +4)." }] };
  }
  return { ok: true, value: raw.slice(0, 5) };
}

export function parseLimitArg(value: unknown): ToolArgResult<number> {
  if (value == null || value === "") return { ok: true, value: LISTING_DEFAULT };
  const n = asPositiveInt(value);
  if (n == null) {
    return {
      ok: false,
      issues: [{ field: "limit", message: `limit must be a positive integer ≤ ${LIMIT_MAX}.` }],
    };
  }
  if (n > LIMIT_MAX) {
    return { ok: false, issues: [{ field: "limit", message: `limit must be ≤ ${LIMIT_MAX}.` }] };
  }
  return { ok: true, value: n };
}

export function parsePageArg(value: unknown): ToolArgResult<number | undefined> {
  if (value == null || value === "") return { ok: true, value: undefined };
  const n = asPositiveInt(value);
  if (n == null) {
    return { ok: false, issues: [{ field: "page", message: "page must be a positive integer ≥ 1." }] };
  }
  return { ok: true, value: n };
}

export function parseSearchListingsArgs(raw: unknown): ToolArgResult<SearchListingsArgs> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "search_listings args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const issues: ToolArgIssue[] = [];
  const zip = parseZipArg(row.zip);
  if (!zip.ok) issues.push(...zip.issues);
  const limit = parseLimitArg(row.limit);
  if (!limit.ok) issues.push(...limit.issues);
  const page = parsePageArg(row.page);
  if (!page.ok) issues.push(...page.issues);

  const yearMin = row.yearMin == null || row.yearMin === "" ? undefined : asYear(row.yearMin);
  const yearMax = row.yearMax == null || row.yearMax === "" ? undefined : asYear(row.yearMax);
  if (row.yearMin != null && row.yearMin !== "" && yearMin == null) {
    issues.push({ field: "yearMin", message: "yearMin must be a plausible model year." });
  }
  if (row.yearMax != null && row.yearMax !== "" && yearMax == null) {
    issues.push({ field: "yearMax", message: "yearMax must be a plausible model year." });
  }
  if (yearMin != null && yearMax != null && yearMin > yearMax) {
    issues.push({ field: "yearMin", message: "yearMin must be ≤ yearMax." });
  }

  const priceMaxUsd =
    row.priceMaxUsd == null || row.priceMaxUsd === "" ? undefined : asPositiveInt(row.priceMaxUsd);
  if (row.priceMaxUsd != null && row.priceMaxUsd !== "" && priceMaxUsd == null) {
    issues.push({ field: "priceMaxUsd", message: "priceMaxUsd must be a positive number." });
  }
  const milesMax = row.milesMax == null || row.milesMax === "" ? undefined : asPositiveInt(row.milesMax);
  if (row.milesMax != null && row.milesMax !== "" && milesMax == null) {
    issues.push({ field: "milesMax", message: "milesMax must be a positive number." });
  }
  const radiusMi = row.radiusMi == null || row.radiusMi === "" ? undefined : asPositiveInt(row.radiusMi);
  if (row.radiusMi != null && row.radiusMi !== "" && radiusMi == null) {
    issues.push({ field: "radiusMi", message: "radiusMi must be a positive number." });
  }

  if (issues.length > 0) return { ok: false, issues };

  const bodyFamilyRaw = asTrimmed(row.bodyFamily, 20)?.toLowerCase();
  const bodyFamilyArg =
    bodyFamilyRaw === "car" || bodyFamilyRaw === "suv" || bodyFamilyRaw === "truck" || bodyFamilyRaw === "van"
      ? bodyFamilyRaw
      : undefined;

  return {
    ok: true,
    value: {
      make: asTrimmed(row.make, 40) ?? undefined,
      model: asTrimmed(row.model, 40) ?? undefined,
      bodyStyle: asTrimmed(row.bodyStyle, 40) ?? undefined,
      bodyFamily: bodyFamilyArg,
      priceMaxUsd: priceMaxUsd ?? undefined,
      milesMax: milesMax ?? undefined,
      yearMin: yearMin ?? undefined,
      yearMax: yearMax ?? undefined,
      zip: zip.ok ? zip.value : undefined,
      radiusMi: radiusMi ?? undefined,
      transmission: asTrimmed(row.transmission, 40) ?? undefined,
      fuel: asTrimmed(row.fuel, 40) ?? undefined,
      drivetrain: asTrimmed(row.drivetrain, 40) ?? undefined,
      sort: asTrimmed(row.sort, 40) ?? undefined,
      limit: limit.ok ? limit.value : LISTING_DEFAULT,
      page: page.ok ? page.value : undefined,
    },
  };
}

export function parseMakeModelYearArgs(raw: unknown): ToolArgResult<MakeModelYearArgs> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const make = asTrimmed(row.make, 40);
  const model = asTrimmed(row.model, 40);
  const year = asYear(row.year);
  const issues: ToolArgIssue[] = [];
  if (!make) issues.push({ field: "make", message: "make is required." });
  if (!model) issues.push({ field: "model", message: "model is required." });
  if (year == null) issues.push({ field: "year", message: "year must be a plausible model year." });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { make: make!, model: model!, year: year! } };
}

/** Batch VIN list for get_vin_decode / get_fuel_economy (≤20). */
export function parseVinListArgs(raw: unknown): ToolArgResult<{ vins: string[] }> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "args must be an object with vins[]." }] };
  }
  const row = raw as Record<string, unknown>;
  if (!Array.isArray(row.vins)) {
    return { ok: false, issues: [{ field: "vins", message: "vins must be an array of VIN strings." }] };
  }
  const vins: string[] = [];
  for (const item of row.vins) {
    if (typeof item !== "string") continue;
    const vin = item.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (vin.length >= 11 && vin.length <= 17) vins.push(vin);
  }
  if (vins.length === 0) {
    return { ok: false, issues: [{ field: "vins", message: "vins must include at least one plausible VIN." }] };
  }
  return { ok: true, value: { vins: [...new Set(vins)].slice(0, 20) } };
}

export function parseMarketCompsArgs(raw: unknown): ToolArgResult<MarketCompsArgs> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "get_market_comps args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const make = asTrimmed(row.make, 40);
  const model = asTrimmed(row.model, 40);
  const issues: ToolArgIssue[] = [];
  if (!make) issues.push({ field: "make", message: "make is required." });
  if (!model) issues.push({ field: "model", message: "model is required." });
  const zip = parseZipArg(row.zip);
  if (!zip.ok) issues.push(...zip.issues);
  const limit = parseLimitArg(row.limit);
  if (!limit.ok) issues.push(...limit.issues);
  if (issues.length > 0) return { ok: false, issues };
  const yearMin = row.yearMin == null || row.yearMin === "" ? undefined : asYear(row.yearMin) ?? undefined;
  const yearMax = row.yearMax == null || row.yearMax === "" ? undefined : asYear(row.yearMax) ?? undefined;
  const priceMaxUsd =
    row.priceMaxUsd == null || row.priceMaxUsd === "" ? undefined : asPositiveInt(row.priceMaxUsd) ?? undefined;
  const radiusMi =
    row.radiusMi == null || row.radiusMi === "" ? undefined : asPositiveInt(row.radiusMi) ?? undefined;
  return {
    ok: true,
    value: {
      make: make!,
      model: model!,
      yearMin,
      yearMax,
      priceMaxUsd,
      zip: zip.ok ? zip.value : undefined,
      radiusMi,
      limit: limit.ok ? limit.value : LISTING_DEFAULT,
      sort: asTrimmed(row.sort, 40) ?? MARKET_FEED_SORT_ONE,
    },
  };
}

/** OpenAI/SERV chat tool definitions (strict function parameters). */
export function findAgentChatTools(): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  const searchParams = {
    type: "object",
    additionalProperties: false,
    properties: {
      make: { type: ["string", "null"] },
      model: { type: ["string", "null"] },
      bodyStyle: { type: ["string", "null"] },
      bodyFamily: { type: ["string", "null"], description: "car|suv|truck|van — one family per call, a post-filter; never send Sedan to Auto.dev. When the brief accepts two body families (for example SUV or minivan), run one search per family." },
      priceMaxUsd: { type: ["number", "null"] },
      milesMax: { type: ["number", "null"] },
      yearMin: { type: ["number", "null"] },
      yearMax: { type: ["number", "null"] },
      zip: { type: ["string", "null"] },
      radiusMi: { type: ["number", "null"] },
      transmission: { type: ["string", "null"] },
      fuel: { type: ["string", "null"] },
      drivetrain: { type: ["string", "null"] },
      sort: {
        type: ["string", "null"],
        description:
          "Optional: newest | price_high. Omit it for the default, which covers both newest model years and the highest asks within budget. Cheapest-first is not available: that end of the feed is placeholder, down-payment and bait prices.",
      },
      limit: {
        type: ["number", "null"],
        description: `Page size for this call (max ${LIMIT_MAX}). Omit for default ${LISTING_DEFAULT}.`,
      },
      page: {
        type: ["number", "null"],
        description: "1-based provider page. Request page+1 when truncated is true so nothing stays hidden.",
      },
    },
    required: [
      "make",
      "model",
      "bodyStyle",
      "bodyFamily",
      "priceMaxUsd",
      "milesMax",
      "yearMin",
      "yearMax",
      "zip",
      "radiusMi",
      "transmission",
      "fuel",
      "drivetrain",
      "sort",
      "limit",
      "page",
    ],
  };
  const mmyParams = {
    type: "object",
    additionalProperties: false,
    properties: {
      make: { type: "string" },
      model: { type: "string" },
      year: { type: "number" },
    },
    required: ["make", "model", "year"],
  };
  const compsParams = {
    type: "object",
    additionalProperties: false,
    properties: {
      make: { type: "string" },
      model: { type: "string" },
      yearMin: { type: ["number", "null"] },
      yearMax: { type: ["number", "null"] },
      priceMaxUsd: { type: ["number", "null"] },
      zip: { type: ["string", "null"] },
      radiusMi: { type: ["number", "null"] },
      limit: { type: ["number", "null"] },
    },
    required: ["make", "model", "yearMin", "yearMax", "priceMaxUsd", "zip", "radiusMi", "limit"],
  };
  return [
    {
      type: "function",
      function: {
        name: "ask_shopper",
        description:
          "Ask the shopper one clarifying question in the same chat before searching. Use when budget, location, or other material facts are missing. Code pauses for the shopper's reply — do not invent answers. Call again for further questions if needed. When enough, call record_shopper_facts (if applicable) then search_listings / submit_picks.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            question: { type: "string", description: "One clear English question for the shopper." },
          },
          required: ["question"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "record_shopper_facts",
        description:
          "Record budget / ZIP / radius the shopper stated in chat (SERV-extracted). Call before or while searching so offer ≤ budget anti-fab uses the stated budget. Omit unknown fields as null.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            budgetUsd: { type: ["number", "null"] },
            zip: { type: ["string", "null"] },
            radiusMi: { type: ["number", "null"], description: "Miles radius, or null for nationwide." },
          },
          required: ["budgetUsd", "zip", "radiusMi"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "submit_brief",
        description:
          "When you have enough facts, submit a compact search brief for the shopper to confirm before any search_listings. budget.userQuote must be verbatim shopper words from chat (with maxUsd). Code pauses for Confirm/Correct — do not search until confirmed. After the shopper confirms, do not call submit_brief again — search starts immediately. Optional hardConstraints / softConstraints / agreedRelaxations are structured rows you already know (never invent from silent parsing). limits is required: the hard limits code enforces, exactly as the shopper stated them (shown on the card they confirm); title brands and accidents are separate limits.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string", description: "One short English summary of what you will search for." },
            budget: {
              type: "object",
              additionalProperties: false,
              properties: {
                maxUsd: { type: ["number", "null"] },
                userQuote: {
                  type: ["string", "null"],
                  description: "Verbatim shopper words for the budget from chat, or null if none stated.",
                },
              },
              required: ["maxUsd", "userQuote"],
            },
            zip: { type: ["string", "null"] },
            radiusMi: {
              type: ["number", "null"],
              description:
                "Required. Miles search radius — pick a sensible default when the shopper named a city/ZIP and state it on the brief card. Null only when the shopper asked for nationwide (no city).",
            },
            notes: { type: ["string", "null"] },
            hardConstraints: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                },
                required: ["key", "value"],
              },
            },
            softConstraints: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                },
                required: ["key", "value"],
              },
            },
            agreedRelaxations: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                },
                required: ["key", "value"],
              },
            },
            limits: BRIEF_LIMITS_JSON_SCHEMA,
          },
          required: ["summary", "budget", "zip", "radiusMi", "notes", "limits"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_listings",
        description:
          "Search live dealer listings (asking prices). One call covers only the exact filters you send: a list of makes (e.g. \"Honda,Toyota\") is searched make by make, and unless you name a sort, both market sorts (newest and highest ask still in budget) are paged while the provider returns full pages. It does not search other makes, body types, or price bands you did not ask for. Emit every distinct search_listings you still need in the same pause. limit (max 50) is how many cars you see in this result; every row found is kept for the decision. When truncated=true (coverage.pageLimitHit) more cars may exist: call again with nextPage or a narrower filter. The result separates in-budget inventory from a comparison band just over the price limit (those over-budget rows are not inventory). Returns unfiltered provider rows plus an observational funnel, constraintRoles (hard = shopper origin=user; relaxable = SERV-chosen), and duplicateSearch when filters match a prior call — change a relaxable filter; code never auto-relaxes or forces filter changes. Never send Sedan/Coupe/Hatch as provider body — use bodyFamily=car. Sell-window and profit are NOT inventory filters. If provider_raw=0 with a car body requested, retry without body before raising budget.",
        parameters: searchParams,
      },
    },
    {
      type: "function",
      function: {
        name: "get_recalls_complaints",
        description: "NHTSA recalls and complaint count for a make/model/year (not VIN-specific open status).",
        parameters: mmyParams,
      },
    },
    {
      type: "function",
      function: {
        name: "get_safety_ratings",
        description: "NHTSA safety / NCAP star ratings for a make/model/year when available.",
        parameters: mmyParams,
      },
    },
    {
      type: "function",
      function: {
        name: "get_vin_decode",
        description:
          "Batch vPIC VIN decode for finalist VINs (≤20). One call per VIN set. Empty/error still counts as attempted evidence.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            vins: { type: "array", items: { type: "string" } },
          },
          required: ["vins"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_fuel_economy",
        description:
          "Batch FuelEconomy.gov lookup for finalist VINs (≤20) using listing year/make/model. One call per VIN set. Empty/error still counts as attempted evidence.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            vins: { type: "array", items: { type: "string" } },
          },
          required: ["vins"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_market_comps",
        description:
          "Same-model asking-price comps and a rough price band from listings already in hand or a fresh narrow search. Not true sold prices.",
        parameters: compsParams,
      },
    },
    {
      type: "function",
      function: {
        name: "submit_picks",
        description:
          "Submit the final find verdict with chosen cars. Before submit, attempt evidence tools for each finalist (recalls/complaints, safety, VIN decode, fuel economy, market comps) — empty/error/unavailable still count. Set openingOffer and walkAway (offerUsd mirrors openingOffer). Code validates real VINs, offer ≤ budget/asking, confirmed radius when distanceMiles is known, and the confirmed brief limits (excludeAccidents against accidentCount, excludeTitleBrands against a title brand; each only when the shopper confirmed it). Unknown history is allowed; accident history the brief does not rule out is a fact to weigh, not a ban. Picks are the review graph's comparison set: list your best car first, then up to 4 alternatives that best fit the shopper's own words and priorities (for example reliability, fuel economy, intended use), each with its own why; code fills empty comparison slots by price and mileage only when you list fewer. At least one buy|negotiate|inspect_first action is required here; for a reasoned no-buy result use submit_nothing_fits with a summary and candidate-specific rejection reasons. Cite sources in why. On validation failure fix and call submit_picks again. Do not invent cars.",
        parameters: FIND_AGENT_RESULT_SCHEMA as unknown as Record<string, unknown>,
      },
    },
    {
      type: "function",
      function: {
        name: "submit_nothing_fits",
        description:
          "Terminal: no car fits after searching. Provide a concise overall reason plus rejectedCandidates. For every real inventory candidate you considered and rejected, include its exact tool-returned VIN and a specific reason (for example, wrong drivetrain, over budget, excessive mileage, outside the radius, or unverified history). Use an empty rejectedCandidates array only when every journaled search returned zero listings. Code attaches search filters, counts, and provider status automatically — do not re-document them.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            reason: {
              type: "string",
              description:
                "Overall explanation of why no returned vehicle meets the confirmed brief.",
            },
            rejectedCandidates: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  vin: { type: "string", minLength: 11, maxLength: 17 },
                  reason: { type: "string", minLength: 2 },
                },
                required: ["vin", "reason"],
              },
              description:
                "One row per returned candidate you considered but rejected. Use the exact VIN from tool output and a concrete reason. Empty only if all searches returned zero listings.",
            },
          },
          required: ["reason", "rejectedCandidates"],
        },
      },
    },
  ];
}

/** Flat Responses tool defs (name/description/parameters at top level). */
export function findAgentResponsesTools(): Array<{
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> {
  return findAgentChatTools().map((tool) => ({
    type: "function" as const,
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));
}


async function enrichFindListingDistances<T extends {
  distanceMiles?: number | null;
  zip?: string | null;
  city?: string | null;
  state?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}>(input: {
  listings: readonly T[];
  center: { latitude?: number | null; longitude?: number | null; zip?: string | null } | null | undefined;
  buyerZip: string | null | undefined;
  state: FindAgentToolState;
  autodevDeps: AutodevDeps;
  govDeps: GovDeps;
  deadline: AgentLoopDeadline | null | undefined;
}): Promise<T[]> {
  const afterCoords = enrichListingDistanceFromCenter(input.listings, input.center);
  // Local Census ZCTA centroids first — no Auto.dev budget, works for every US ZIP in the table.
  const afterCentroids = enrichListingDistanceFromCentroidTable(afterCoords, input.buyerZip, input.center);
  const afterZip = await enrichListingDistanceFromDealerZip(afterCentroids, input.center, async (zip) => {
    const cached = input.state.zipPoints.get(zip);
    if (cached) return cached;
    if (!agentLoopMayStartAutodevCall(input.deadline)) {
      return null;
    }
    const pending = autodevZipLookup(zip, input.autodevDeps).then((dealerLookup) =>
      dealerLookup.ok
        ? { latitude: dealerLookup.location.latitude, longitude: dealerLookup.location.longitude }
        : null,
    );
    input.state.zipPoints.set(zip, pending);
    const point = await pending;
    if (!point) input.state.zipPoints.delete(zip);
    return point;
  });
  return enrichListingDistanceFromCityState(afterZip, input.center, async (city, stateCode) => {
    const key = `${city.toLowerCase()}|${stateCode.toLowerCase()}`;
    const cached = input.state.placePoints.get(key);
    if (cached) return cached;
    const pending: Promise<GeoPoint | null> = geocodeZipCity({ city, state: stateCode }, input.govDeps).then((point) =>
      point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude) ? point : null,
    );
    input.state.placePoints.set(key, pending);
    const point = await pending;
    if (!point) input.state.placePoints.delete(key);
    return point;
  });
}

export function listingToCard(listing: Listing): ListingCard | null {
  const vin = listing.vin?.trim().toUpperCase();
  if (!vin) return null;
  const distance = listing.distanceMiles ?? null;
  const radiusCheck = listing.radiusCheck === "unverified" || distance == null ? "unverified" : "known";
  // Prefer the feed's own detail-page URL (vdp); fall back to dealerUrl when present.
  // Auto.dev fragment ids (#9000…) never become a listing link.
  const listingUrl = normalizedListingUrl(listing.vdp, listing.dealerUrl).value;
  return {
    vin,
    id: vin,
    key: vin,
    car_id: vin,
    year: listing.year,
    make: listing.make,
    model: listing.model,
    price: listing.priceUsd,
    miles: listing.miles,
    drivetrain: listing.drivetrain ?? null,
    transmission: listing.transmission ?? null,
    fuel: listing.fuel ?? null,
    bodyStyle: listing.bodyStyle ?? null,
    style: listing.style ?? null,
    distanceMiles: distance,
    distance,
    radiusCheck,
    distanceLabel: buyerDistanceText({ distanceMiles: distance, radiusCheck }),
    city: listing.city,
    state: listing.state,
    createdAt: listing.createdAt ?? null,
    record: dossierPromptText(buildCarDossier({ key: vin, listing: listingFactsFromListing(listing) }), 700) || null,
    listingUrl,
  };
}

/** Map listings → cards for the SERV-requested page size (not a silent hide-rows cap). */
export function capListingCards(listings: readonly Listing[], limit = LISTING_DEFAULT): ListingCard[] {
  const out: ListingCard[] = [];
  const max = Math.min(Math.max(1, limit), LIMIT_MAX);
  for (const row of listings) {
    if (out.length >= max) break;
    const card = listingToCard(row);
    if (card) out.push(card);
  }
  return out;
}

function rememberListings(state: FindAgentToolState, listings: readonly Listing[]): void {
  const buyerZip = state.shopperFacts.zip ?? state.searchCenter?.zip ?? null;
  // Sync fallback so a path that skipped the async enrich still gets miles from coords or dealer ZIP.
  const stamped = stampRadiusCheck(
    enrichListingDistanceFromCentroidTable(
      enrichListingDistanceFromCenter(listings, state.searchCenter),
      buyerZip,
      state.searchCenter,
    ),
  );
  for (const row of stamped) {
    const vin = row.vin?.trim().toUpperCase();
    if (!vin) continue;
    state.knownVins.add(vin);
    const prior = state.listingsByVin.get(vin);
    // A later search that could not place the car must not erase a distance an earlier one computed.
    const keepPriorDistance =
      prior != null &&
      prior.distanceMiles != null &&
      Number.isFinite(prior.distanceMiles) &&
      (row.distanceMiles == null || !Number.isFinite(row.distanceMiles));
    // Same for the VIN decode: a copy that was never looked up must not erase one that was.
    const keepPriorIdentity = prior != null && prior.vehicleIdentity !== undefined && row.vehicleIdentity === undefined;
    const next = keepPriorDistance ? { ...row, distanceMiles: prior.distanceMiles, radiusCheck: "known" as const } : row;
    state.listingsByVin.set(vin, keepPriorIdentity ? { ...next, vehicleIdentity: prior.vehicleIdentity } : next);
  }
}

function resolveBodyIntent(args: SearchListingsArgs): string | undefined {
  if (args.bodyFamily) return args.bodyFamily;
  return args.bodyStyle?.trim() || undefined;
}

function toListingQuery(args: SearchListingsArgs): ListingQuery {
  const yearRange =
    args.yearMin != null && args.yearMax != null
      ? `${args.yearMin}-${args.yearMax}`
      : args.yearMin != null
        ? `${args.yearMin}-2100`
        : args.yearMax != null
          ? `1980-${args.yearMax}`
          : undefined;
  // Soft ceiling so borderline asks still arrive for local price filter.
  const providerPriceMax =
    args.priceMaxUsd != null ? Math.round(args.priceMaxUsd * SEARCH_LISTINGS_PRICE_SOFT_FACTOR) : undefined;
  const priceRange = providerPriceMax != null ? `1-${providerPriceMax}` : undefined;
  const milesRange = args.milesMax != null ? `0-${args.milesMax}` : undefined;
  return {
    make: args.make,
    model: args.model,
    // listingsSearchUrl applies providerBodyStyleParam (omits Sedan/car-family).
    bodyStyle: resolveBodyIntent(args),
    yearRange,
    priceRange,
    milesRange,
    used: true,
    zip: args.zip,
    distanceMiles: args.radiusMi,
    sort: args.sort,
    limit: Math.min(args.limit ?? LISTING_DEFAULT, LIMIT_MAX),
    page: args.page != null && args.page > 1 ? args.page : undefined,
  };
}

function transmissionMatches(want: string, listing: Listing): boolean {
  const have = (listing.transmission ?? "").trim().toLowerCase();
  if (!have) return true; // unknown is not a hard reject
  const w = want.trim().toLowerCase();
  if (!w) return true;
  if (w === "automatic" || w === "auto") {
    return /auto|cvt|dct|dual.?clutch|amt/.test(have) && !/manual/.test(have);
  }
  if (w === "manual") return /manual|stick|mt\b/.test(have);
  return have.includes(w);
}

function bodyIntentMatches(intent: string | undefined, listing: Listing): boolean {
  if (!intent?.trim()) return true;
  // A specific class ("sedan") is a hard match on the canonical class; only the generic family words
  // ("car", "suv", "truck", "van") keep the broad family check below.
  return bodyStyleMatches(intent, listing);
}

/**
 * Apply inventory filters in documented funnel order and return step counts.
 * Sell-window / profit are intentionally absent (ranking/verdict only).
 */
export function applySearchListingsFunnel(
  listings: readonly Listing[],
  args: SearchListingsArgs,
): { listings: Listing[]; funnel: SearchFunnelStep[] } {
  const funnel: SearchFunnelStep[] = [{ step: "provider_raw", count: listings.length }];

  let cur = listings.filter((row) => Boolean(row.vin?.trim()) && row.year > 0 && Boolean(row.make) && Boolean(row.model));
  funnel.push({ step: "normalized_vin_ymm", count: cur.length });

  cur = cur.filter((row) => isPassengerOrLightTruck(row));
  funnel.push({ step: "passenger_gate", count: cur.length });

  if (args.transmission?.trim()) {
    cur = cur.filter((row) => transmissionMatches(args.transmission!, row));
  }
  funnel.push({ step: "transmission", count: cur.length });

  const bodyIntent = resolveBodyIntent(args);
  if (bodyIntent) {
    cur = cur.filter((row) => bodyIntentMatches(bodyIntent, row));
  }
  funnel.push({ step: "body_family", count: cur.length });

  if (args.priceMaxUsd != null) {
    const ceiling = Math.round(args.priceMaxUsd * SEARCH_LISTINGS_PRICE_SOFT_FACTOR);
    cur = cur.filter((row) => row.priceUsd != null && row.priceUsd > 0 && row.priceUsd <= ceiling);
  }
  funnel.push({ step: "price", count: cur.length });

  if (args.milesMax != null) {
    cur = cur.filter((row) => row.miles == null || row.miles <= args.milesMax!);
  }
  funnel.push({ step: "miles", count: cur.length });

  if (args.radiusMi != null && args.zip) {
    cur = cur.filter(
      (row) => row.distanceMiles == null || (Number.isFinite(row.distanceMiles) && row.distanceMiles <= args.radiusMi!),
    );
  }
  funnel.push({ step: "radius", count: cur.length });

  // Soft post-filters that are not separate funnel steps in the doc, but still applied.
  if (args.fuel?.trim()) {
    const want = args.fuel.trim().toLowerCase();
    cur = cur.filter((row) => (row.fuel ?? "").toLowerCase().includes(want));
  }
  if (args.drivetrain?.trim()) {
    const want = args.drivetrain.trim().toLowerCase();
    cur = cur.filter((row) => (row.drivetrain ?? "").toLowerCase().includes(want));
  }

  return { listings: cur, funnel };
}

export function relaxHintsFromFunnel(
  funnel: readonly SearchFunnelStep[],
  args: SearchListingsArgs,
): SearchRelaxHint[] {
  const hints: SearchRelaxHint[] = [];
  const byStep = Object.fromEntries(funnel.map((s) => [s.step, s.count])) as Record<string, number>;
  const bodyIntent = resolveBodyIntent(args);
  const carBody =
    Boolean(bodyIntent) &&
    (bodyFamily(bodyIntent) === "car" || /sedan|coupe|hatch|convertible|car/i.test(bodyIntent ?? ""));

  if ((byStep.provider_raw ?? 0) === 0) {
    if (carBody || Boolean(args.bodyStyle) || args.bodyFamily === "car") hints.push("omit_body");
    hints.push("next_model");
    if (args.radiusMi != null) hints.push("widen_radius");
    if (args.priceMaxUsd != null) hints.push("raise_price");
    return hints;
  }

  const ordered: Array<{ step: SearchFunnelStep["step"]; hint: SearchRelaxHint }> = [
    { step: "transmission", hint: "drop_transmission" },
    { step: "body_family", hint: "omit_body" },
    { step: "price", hint: "raise_price" },
    { step: "miles", hint: "widen_miles" },
    { step: "radius", hint: "widen_radius" },
  ];
  for (const { step, hint } of ordered) {
    const idx = funnel.findIndex((s) => s.step === step);
    if (idx <= 0) continue;
    const prev = funnel[idx - 1]!.count;
    const cur = funnel[idx]!.count;
    if (prev > 0 && cur === 0) hints.push(hint);
  }
  if (args.fuel?.trim() && (byStep.radius ?? byStep.miles ?? 0) > 0 && hints.length === 0) {
    // Fuel filtered after radius; if we ended at 0 with prior >0, suggest drop_fuel.
    const last = funnel[funnel.length - 1]?.count ?? 0;
    if (last === 0) hints.push("drop_fuel");
  }
  if (args.drivetrain?.trim() && hints.includes("drop_fuel") === false) {
    const last = funnel[funnel.length - 1]?.count ?? 0;
    if (last === 0 && (byStep.radius ?? 0) > 0) hints.push("drop_drivetrain");
  }
  return [...new Set(hints)];
}

function priceBand(prices: number[]): {
  count: number;
  lowUsd: number | null;
  medianUsd: number | null;
  highUsd: number | null;
  honesty: string;
} {
  if (prices.length === 0) {
    return {
      count: 0,
      lowUsd: null,
      medianUsd: null,
      highUsd: null,
      honesty: "No asking-price comps available. These are not sold prices.",
    };
  }
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
  return {
    count: sorted.length,
    lowUsd: sorted[0]!,
    medianUsd: median,
    highUsd: sorted[sorted.length - 1]!,
    honesty: "Asking-price comps from live listings — not true sold/transaction prices.",
  };
}

export type ExecuteToolResult = {
  name: FindAgentToolName;
  ok: boolean;
  result: Record<string, unknown>;
  summary: string;
};

function autodevBudgetDeferred(name: FindAgentToolName): ExecuteToolResult {
  return {
    name,
    ok: false,
    result: {
      error: AGENT_LOOP_BUDGET_CONTINUE,
      message:
        "Request time budget too low to start Auto.dev; continue on the next hop before searching again.",
    },
    summary: `${name} deferred: request_budget (Auto.dev not started)`,
  };
}

/** True when a tool refused to start Auto.dev under the hop budget. */
export function toolResultIsRequestBudget(result: ExecuteToolResult): boolean {
  return result.result?.error === AGENT_LOOP_BUDGET_CONTINUE;
}

export function createFindAgentToolState(
  seed?: readonly Listing[],
  userHardKeys?: Iterable<SearchFilterKey> | null,
): FindAgentToolState {
  const state: FindAgentToolState = {
    knownVins: new Set(),
    listingsByVin: new Map(),
    searchFingerprints: [],
    userHardKeys: new Set(userHardKeys ?? []),
    shopperFacts: { budgetUsd: null, zip: null, radiusMi: null },
    requireBriefConfirm: false,
    briefConfirmed: false,
    radiusWidenAgreed: false,
    zipGeocodeFailed: false,
    searchCenter: null,
    vpicEnrichedVins: new Set(),
    zipPoints: new Map(),
    placePoints: new Map(),
    latestSearchVins: null,
    triageVins: null,
    triageChecks: null,
  };
  if (seed?.length) {
    rememberListings(state, seed);
    state.latestSearchVins = [...state.listingsByVin.keys()];
  }
  return state;
}


export function parseAskShopperArgs(raw: unknown): ToolArgResult<{ question: string }> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "ask_shopper args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const question = typeof row.question === "string" ? row.question.trim() : "";
  if (!question) {
    return { ok: false, issues: [{ field: "question", message: "question is required." }] };
  }
  if (!isUsableShopperFacingText(question)) {
    return {
      ok: false,
      issues: [{ field: "question", message: "question must be a real question for the shopper, not a placeholder." }],
    };
  }
  return { ok: true, value: { question: question.slice(0, 500) } };
}

export function parseRecordShopperFactsArgs(raw: unknown): ToolArgResult<{
  budgetUsd: number | null;
  zip: string | null;
  radiusMi: number | null;
}> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ field: "args", message: "record_shopper_facts args must be an object." }] };
  }
  const row = raw as Record<string, unknown>;
  const issues: ToolArgIssue[] = [];
  let budgetUsd: number | null = null;
  if (row.budgetUsd != null && row.budgetUsd !== "") {
    const n = asPositiveInt(row.budgetUsd);
    if (n == null || n > 500_000) {
      issues.push({ field: "budgetUsd", message: "budgetUsd must be a positive dollar amount." });
    } else {
      budgetUsd = n;
    }
  }
  let zip: string | null = null;
  if (row.zip != null && row.zip !== "") {
    const parsed = parseZipArg(row.zip);
    if (!parsed.ok) issues.push(...parsed.issues);
    else zip = parsed.value ?? null;
  }
  let radiusMi: number | null = null;
  if (row.radiusMi != null && row.radiusMi !== "") {
    const n = asPositiveInt(row.radiusMi);
    if (n == null || n > 3000) {
      issues.push({ field: "radiusMi", message: "radiusMi must be a positive miles value or null for nationwide." });
    } else {
      radiusMi = n;
    }
  } else if (row.radiusMi === null) {
    radiusMi = null;
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { budgetUsd, zip, radiusMi } };
}

/**
 * A question that only asks the shopper to confirm ("Please confirm: …? Any additional constraints, or
 * should I proceed?"). The brief card with its CONFIRM button is the confirmation, so a second text round
 * is noise. A question that asks for a missing fact ("provide a ZIP", "which city?") is not matched.
 */
export function isConfirmOnlyQuestion(question: string): boolean {
  const q = question.trim();
  if (!q) return false;
  const confirmish = /\b(please confirm|confirm (that|these|this|the)|proceed|go ahead|should i (start|search|go|begin)|shall i|is that (right|correct)|sound(s)? good|any (additional|other|more) (constraints|requirements|preferences)|anything (else|more) to add)\b/i;
  const asksForFact = /\b(provide|share|tell me|enter|give me|what (is|are|'?s) your|which (city|zip|area|state)|how much|what (budget|zip|city))\b/i;
  return confirmish.test(q) && !asksForFact.test(q);
}

const PRE_BRIEF_TOOLS = new Set(["ask_shopper", "record_shopper_facts", "submit_brief"]);

export async function executeFindAgentTool(
  name: string,
  rawArgs: unknown,
  deps: FindAgentToolDeps,
  state: FindAgentToolState,
): Promise<ExecuteToolResult> {
  if (state.requireBriefConfirm && !state.briefConfirmed && !PRE_BRIEF_TOOLS.has(name)) {
    return {
      name: name as FindAgentToolName,
      ok: false,
      result: {
        error: "brief_not_confirmed",
        message: "Search and verdict tools run only after the shopper confirms the brief.",
      },
      summary: `${name} rejected: brief not confirmed`,
    };
  }
  const govDeps: GovDeps = { fetch: deps.fetch };
  const autodevDeps: AutodevDeps = {
    fetch: deps.fetch,
    apiKey: deps.autodevKey,
    cache: deps.autodev.cache,
    counter: deps.autodev.counter,
    reserve: deps.autodev.reserve,
    timeoutMs: deps.autodev.timeoutMs,
    maxAttempts: deps.autodev.maxAttempts,
    retryBaseMs: deps.autodev.retryBaseMs,
    sleep: deps.autodev.sleep,
    // One decode stage per Find run (same caps as Resale): the caller's, else the run's own, kept on the state.
    identity: deps.autodev.identity ?? (state.vinIdentity ??= runVinIdentityResolver(deps.fetch)),
    source: "autodev",
  };

  if (name === "ask_shopper") {
    const parsed = parseAskShopperArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name: "ask_shopper",
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `ask_shopper rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    if (!state.briefConfirmed && isConfirmOnlyQuestion(parsed.value.question)) {
      return {
        name: "ask_shopper",
        ok: false,
        result: {
          error: "confirm_in_chat_not_allowed",
          message:
            "Do not ask the shopper to confirm in chat or ask for extra constraints they did not mention. Call submit_brief now with everything they stated; the brief card's CONFIRM button is the confirmation.",
        },
        summary: "ask_shopper rejected: confirmation question (use submit_brief)",
      };
    }
    if (state.briefConfirmed && !state.zipGeocodeFailed) {
      return {
        name: "ask_shopper",
        ok: false,
        result: {
          error: "brief_confirmed_search_now",
          message:
            "The shopper already confirmed the search brief. Do not ask again — call search_listings, then submit_picks or submit_nothing_fits. ask_shopper is allowed after confirm only when ZIP geocode failed.",
        },
        summary: "ask_shopper rejected: brief already confirmed",
      };
    }
    if (state.briefConfirmed && state.zipGeocodeFailed) {
      // One residential-ZIP repair question, then search.
      state.zipGeocodeFailed = false;
    }
    return {
      name: "ask_shopper",
      ok: true,
      result: { ok: true, paused: true, question: parsed.value.question },
      summary: `ask_shopper: ${parsed.value.question.slice(0, 80)}`,
    };
  }

  if (name === "record_shopper_facts") {
    const parsed = parseRecordShopperFactsArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name: "record_shopper_facts",
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `record_shopper_facts rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    if (parsed.value.budgetUsd != null) state.shopperFacts.budgetUsd = parsed.value.budgetUsd;
    if (parsed.value.zip != null) state.shopperFacts.zip = parsed.value.zip;
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) && Object.prototype.hasOwnProperty.call(rawArgs, "radiusMi")) {
      state.shopperFacts.radiusMi = parsed.value.radiusMi;
    }
    return {
      name: "record_shopper_facts",
      ok: true,
      result: { ok: true, facts: { ...state.shopperFacts } },
      summary: `record_shopper_facts budget=${state.shopperFacts.budgetUsd ?? "—"} zip=${state.shopperFacts.zip ?? "—"}`,
    };
  }

  if (name === "submit_brief") {
    if (state.briefConfirmed) {
      return {
        name: "submit_brief",
        ok: false,
        result: {
          error: "brief_already_confirmed",
          message:
            "The shopper already confirmed the search brief. Do not call submit_brief again — call search_listings now, then submit_picks or submit_nothing_fits.",
        },
        summary: "submit_brief rejected: brief already confirmed",
      };
    }
    const parsed = parseShopperBrief(rawArgs);
    if (!parsed.ok) {
      return {
        name: "submit_brief",
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `submit_brief rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const quoteCheck = checkBudgetUserQuote(parsed.brief.budget, deps.chatTranscript ?? "");
    if (!quoteCheck.ok) {
      return {
        name: "submit_brief",
        ok: false,
        result: { error: "budget_quote", status: quoteCheck.status, issues: [{ field: "budget", message: quoteCheck.message }] },
        summary: `submit_brief rejected: ${quoteCheck.status}`,
      };
    }
    const lost = briefLostStatedLimits({
      brief: parsed.brief,
      stated: {
        budgetUsd: state.shopperFacts.budgetUsd,
        zip: state.shopperFacts.zip,
        radiusMi: state.shopperFacts.radiusMi,
        milesMax: state.shopperFacts.limits?.milesMax ?? null,
      },
      transcript: deps.chatTranscript ?? "",
    });
    if (lost.length) {
      console.info(
        `[serv_graph] submit_brief_rejected product=find reason=lost_limits fields=${lost.map((i) => i.field).join(",")}`,
      );
      return {
        name: "submit_brief",
        ok: false,
        result: { error: "lost_stated_limits", issues: lost },
        summary: `submit_brief rejected: ${lost.map((i) => i.message).join("; ")}`,
      };
    }
    const card = formatShopperBriefCard(parsed.brief);
    return {
      name: "submit_brief",
      ok: true,
      result: { ok: true, paused: true, brief: parsed.brief as ShopperBrief, card, quoteStatus: quoteCheck.status },
      summary: `submit_brief: ${parsed.brief.summary.slice(0, 80)}`,
    };
  }

  if (name === "search_listings") {
    const parsed = parseSearchListingsArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `search_listings rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    // Confirmed brief location is authoritative — never silently drop ZIP / go nationwide.
    if (state.briefConfirmed) {
      const briefZip = state.shopperFacts.zip;
      const briefRadius = state.shopperFacts.radiusMi;
      if (briefZip && !parsed.value.zip) {
        return {
          name,
          ok: false,
          result: {
            error: "location_required",
            message: `Confirmed brief ZIP is ${briefZip}. Pass that ZIP (or a shopper-agreed residential substitute) — do not search nationwide.`,
            confirmedZip: briefZip,
            confirmedRadiusMi: briefRadius,
          },
          summary: `search_listings rejected: missing confirmed ZIP ${briefZip}`,
        };
      }
      if (briefRadius != null && parsed.value.radiusMi == null) {
        return {
          name,
          ok: false,
          result: {
            error: "radius_required",
            message: `Confirmed brief radius is ${briefRadius} mi. Do not silently widen to nationwide — ask the shopper first if a wider search is needed.`,
            confirmedZip: briefZip,
            confirmedRadiusMi: briefRadius,
          },
          summary: `search_listings rejected: nationwide widen blocked (brief ${briefRadius} mi)`,
        };
      }
    }
    if (!agentLoopMayStartAutodevCall(deps.deadline)) {
      return autodevBudgetDeferred("search_listings");
    }
    const bodyIntent = resolveBodyIntent(parsed.value);
    const providerBody =
      mapBodyStyleForProvider(bodyIntent) ?? providerBodyStyleParam(bodyIntent) ?? null;

    let resolvedZip = parsed.value.zip;
    let locationResolution: Record<string, unknown> | null = null;
    if (parsed.value.zip) {
      const lookup = await autodevZipLookup(parsed.value.zip, autodevDeps);
      if (!lookup.ok) {
        if (lookup.error === "location_not_recognized") {
          state.zipGeocodeFailed = true;
          return {
            name,
            ok: false,
            result: {
              error: "location_not_recognized",
              message: lookup.message,
              zip: parsed.value.zip,
              providerStatus: lookup.status,
              providerUrl: lookup.url,
              providerResponse: lookup.raw,
              honesty:
                "Provider did not geocode this ZIP (common for PO-box / non-delivery ZIPs). This is not an empty market — ask_shopper once for a nearby residential / street-delivery ZIP, then re-search with that ZIP and the confirmed radius. Never silently widen to nationwide or claim zero inventory.",
            },
            summary: `search_listings location_not_recognized zip=${parsed.value.zip} status=${lookup.status}`,
          };
        }
        if (lookup.error === "demo_limit") {
          return {
            name,
            ok: false,
            result: { error: lookup.error, message: lookup.message, providerUrl: lookup.url },
            summary: `search_listings failed: ${lookup.message}`,
          };
        }
        return {
          name,
          ok: false,
          result: {
            error: "upstream",
            message: lookup.message,
            status: lookup.status,
            cause: lookup.cause,
            providerUrl: lookup.url,
            providerResponse: lookup.raw,
          },
          summary: `search_listings zip_lookup failed: ${lookup.message}`,
        };
      }
      resolvedZip = lookup.location.zip;
      state.zipGeocodeFailed = false;
      state.searchCenter = {
        zip: lookup.location.zip,
        latitude: lookup.location.latitude,
        longitude: lookup.location.longitude,
      };
      locationResolution = {
        requestedZip: parsed.value.zip,
        resolvedZip: lookup.location.zip,
        city: lookup.location.city,
        state: lookup.location.state,
        latitude: lookup.location.latitude,
        longitude: lookup.location.longitude,
        providerUrl: lookup.url,
        providerStatus: lookup.status,
      };
      // Re-check budget after zip lookup before the listings call.
      if (!agentLoopMayStartAutodevCall(deps.deadline)) {
        return autodevBudgetDeferred("search_listings");
      }
    }

    const baseQuery = toListingQuery({ ...parsed.value, zip: resolvedZip });
    // Inventory rows inside the price limit; the band just above it (similar listings for resale values) is read
    // separately so it never takes inventory rows. The hard limits downstream are unchanged.
    const priceMax = parsed.value.priceMaxUsd != null ? Math.round(parsed.value.priceMaxUsd) : null;
    const softMax = priceMax != null ? Math.round(priceMax * SEARCH_LISTINGS_PRICE_SOFT_FACTOR) : null;
    const query = priceMax != null ? { ...baseQuery, priceRange: `1-${priceMax}` } : baseQuery;
    const providerUrl = listingsSearchUrl(query);
    // Coverage that does not depend on how the filters were phrased: each make on its own, both market sorts
    // (never cheapest-first), page after page while the provider returns full pages, within call and time caps.
    const search = await autodevSearchCoverage(query, autodevDeps, {
      compPriceRange: priceMax != null && softMax != null && softMax > priceMax ? `${priceMax + 1}-${softMax}` : null,
      takeCall: () => {
        const used = state.providerSearchCalls ?? 0;
        if (used >= SEARCH_REQUEST_MAX_PROVIDER_CALLS) return false;
        state.providerSearchCalls = used + 1;
        return true;
      },
      mayStart: () => agentLoopMayStartAutodevCall(deps.deadline),
    });
    if (!search.ok) {
      if (search.error === "upstream") {
        return {
          name,
          ok: false,
          result: {
            error: search.error,
            message: search.message,
            status: search.status,
            cause: search.cause,
            attempts: search.attempts,
            locationResolution,
          },
          summary: `search_listings failed: ${search.message} (status=${search.status} cause=${search.cause} attempts=${search.attempts})`,
        };
      }
      return {
        name,
        ok: false,
        result: { error: search.error, message: search.message, locationResolution },
        summary: `search_listings failed: ${search.message}`,
      };
    }
    // Code distance: listing coords, then local ZIP centroids (no provider call),
    // then a live ZIP lookup only for leftovers, then city/state when ZIP is missing.
    const center = state.searchCenter ?? locationResolution;
    const listingsWithDistance = stampRadiusCheck(
      await enrichFindListingDistances({
        listings: search.listings,
        center,
        buyerZip: resolvedZip ?? state.shopperFacts.zip,
        state,
        autodevDeps,
        govDeps,
        deadline: deps.deadline,
      }),
    );
    // Observational funnel for SERV's eyes — product filters must not drop returned rows.
    const { listings: funnelKept, funnel } = applySearchListingsFunnel(listingsWithDistance, parsed.value);
    const proxy = buildThinSearchProxyResult({
      providerListings: listingsWithDistance,
      params: parsed.value,
      funnel,
    });
    const dropGate = assertThinSearchProxyDidNotDropProductRows({
      providerListings: listingsWithDistance,
      returnedListings: proxy.listings,
    });
    if (!dropGate.ok) {
      return {
        name,
        ok: false,
        result: { error: "thin_proxy_violation", message: dropGate.detail },
        summary: `search_listings architecture violation: ${dropGate.detail}`,
      };
    }
    rememberListings(state, proxy.listings);
    const latestVins: string[] = [];
    const seenLatest = new Set<string>();
    for (const row of proxy.listings) {
      const vin = row.vin?.trim().toUpperCase();
      if (!vin || seenLatest.has(vin)) continue;
      seenLatest.add(vin);
      latestVins.push(vin);
    }
    state.latestSearchVins = latestVins;
    // Honor SERV page size (≤ LIMIT_MAX). Do not shrink below the requested page.
    const pageLimit = Math.min(parsed.value.limit ?? LISTING_DEFAULT, LIMIT_MAX);
    const cars = capListingCards(proxy.listings, pageLimit);
    const relaxHints = relaxHintsFromFunnel(funnel, parsed.value);
    const totalReturned = proxy.listings.length;
    const coverage = search.coverage ?? null;
    const truncated = coverage ? coverage.pageLimitHit : search.listings.length >= pageLimit;
    const zeroStep = [...funnel].reverse().find((s) => s.count === 0);
    const funnelKeptCount = funnelKept.length;
    const argsRecord = parsed.value as unknown as Record<string, unknown>;
    const fingerprint = fingerprintSearchFilters(argsRecord);
    const duplicate = duplicateSearchInfo(fingerprint, state.searchFingerprints);
    state.searchFingerprints.push(fingerprint);
    const constraintInfo = classifySearchConstraints(argsRecord, state.userHardKeys);
    const summary =
      duplicate != null
        ? `search_listings → DUPLICATE of call #${duplicate.priorCallIndex}; change a relaxable filter (raw=${funnel[0]?.count ?? 0})`
        : totalReturned === 0
          ? `search_listings → 0 usable (raw=${funnel[0]?.count ?? 0}; zero_at=${zeroStep?.step ?? "unknown"}${(search.placeholderPricesDropped ?? 0) > 0 ? `; placeholder_price_rows_ignored=${search.placeholderPricesDropped}` : ""}); hints=${relaxHints.join(",") || "—"}`
          : `search_listings → ${coverage ? `${coverage.inventoryRows} in-budget listings, ${coverage.compRows} similar listings just over the budget (comparison only)` : `${totalReturned} provider hits`} (funnel would keep ${funnelKeptCount}), returning ${cars.length}${coverage ? `; provider_calls=${coverage.providerCalls}; makes=${coverage.makes.length || "any"}${coverage.pageLimitHit ? "; page_limit_hit" : ""}` : ""}`;
    return {
      name,
      ok: true,
      result: {
        query: {
          ...parsed.value,
          zip: resolvedZip,
          requestedZip: parsed.value.zip ?? null,
          providerBodyStyle: providerBody,
          providerPriceMaxUsd: priceMax,
          compsPriceRange:
            priceMax != null && softMax != null && softMax > priceMax ? `${priceMax + 1}-${softMax}` : null,
          providerUrl,
        },
        locationResolution,
        /** Exact filters SERV asked for on this call. */
        searched: constraintInfo.searched,
        /** Per-filter hard vs relaxable roles — SERV decides; code never auto-relaxes. */
        constraintRoles: constraintInfo.roles,
        hardKeys: constraintInfo.hardKeys,
        relaxableKeys: constraintInfo.relaxableKeys,
        fingerprint,
        callIndex: state.searchFingerprints.length,
        duplicateSearch: duplicate,
        totalReturned,
        /** Provider rows with a placeholder ask ($1, $220) that were left out; not real offers. */
        placeholderPriceRowsIgnored: search.placeholderPricesDropped ?? 0,
        /** Which slices of the market this search covered; cheapest-first is never used. */
        searchStrategy: {
          sorts: search.searchedSorts ?? [],
          note: searchStrategyNote(search.searchedSorts ?? []),
        },
        inventoryCount: coverage?.inventoryRows ?? null,
        compCount: coverage?.compRows ?? null,
        providerPriceMaxUsd: priceMax,
        compsPriceRange:
          priceMax != null && softMax != null && softMax > priceMax ? `${priceMax + 1}-${softMax}` : null,
        /**
         * How much of the market this call read. Each make is searched on its own and each sort is paged while the
         * provider returns full pages (it returns at most `pageRows` rows per call); `pageLimitHit` means a slice
         * stopped on a full page, so more cars may exist than were read.
         */
        coverage: coverage
          ? {
              ...coverage,
              note: searchCoverageNote({
                pageLimitHit: coverage.pageLimitHit,
                providerCalls: coverage.providerCalls,
                pageRows: coverage.pageRows,
                lastPage: coverage.lastPage,
                sorts: search.searchedSorts ?? coverage.slices.filter((s) => s.band === "inventory" && s.pages > 0).map((s) => s.sort),
                makes: coverage.makes,
              }),
            }
          : null,
        funnel,
        funnelWouldKeep: funnelKeptCount,
        productFiltersWouldDrop: proxy.productFiltersWouldDrop,
        listings: cars,
        // Back-compat aliases for earlier agent prompts / tests.
        count: totalReturned,
        providerRawCount: funnel[0]?.count ?? 0,
        returned: cars.length,
        cars,
        relaxHints,
        truncated,
        nextPage: truncated ? (coverage ? coverage.lastPage + 1 : (parsed.value.page ?? 1) + 1) : null,
        cached: search.cached,
        honesty:
          "Asking prices only. Thin proxy: unfiltered provider rows + observational funnel — code does not drop rows for product decisions. Paginate with page/limit when truncated=true. Sell-window and profit floor are ranking/verdict, never silent deletes. If duplicateSearch is set, change a relaxable filter before re-searching — code never auto-relaxes. If provider_raw=0 with a car body, retry omit_body before raise_price. A pass/nothing-fits must explain what you tried and why nothing fit.",
      },
      summary,
    };
  }

  if (name === "get_recalls_complaints") {
    const parsed = parseMakeModelYearArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `get_recalls_complaints rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const { make, model, year } = parsed.value;
    const [recalls, complaints] = await Promise.all([
      recallsFor(make, model, year, govDeps),
      complaintsFor(make, model, year, govDeps),
    ]);
    const recallRows = recalls.records.slice(0, 8).map((r) => ({
      campaign: r.campaignNumber || null,
      component: r.component || null,
      summary: (r.summary ?? "").slice(0, 240),
      parkIt: Boolean(r.parkIt),
      parkOutSide: Boolean(r.parkOutSide),
    }));
    return {
      name,
      ok: recalls.available || complaints.available,
      result: {
        make,
        model,
        year,
        recallsAvailable: recalls.available,
        recallCount: recalls.records.length,
        recalls: recallRows,
        // Over every campaign, not only the first eight listed above.
        parkItAny: recalls.records.some((r) => Boolean(r.parkIt)),
        parkOutsideAny: recalls.records.some((r) => Boolean(r.parkOutSide)),
        recallsError: recalls.error ?? null,
        complaintsAvailable: complaints.available,
        complaintCount: complaints.count,
        complaintsUrl: complaints.url,
      },
      summary: `recalls+complaints ${year} ${make} ${model}: recalls=${recalls.records.length} complaints=${complaints.count ?? "n/a"}`,
    };
  }

  if (name === "get_safety_ratings") {
    const parsed = parseMakeModelYearArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `get_safety_ratings rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const { make, model, year } = parsed.value;
    const ratings = await safetyRatingsFor(make, model, year, govDeps);
    return {
      name,
      ok: ratings.available,
      result: {
        make,
        model,
        year,
        available: ratings.available,
        variants: ratings.variants.slice(0, 3).map((v) => ({
          vehicleId: v.vehicleId,
          description: v.description,
          overallRating: v.overallRating,
          frontRating: v.frontRating,
          sideRating: v.sideRating,
          rolloverRating: v.rolloverRating,
          ratingStatus: v.ratingStatus,
        })),
        indexUrl: ratings.indexUrl,
        detailUrl: ratings.detailUrl,
      },
      summary: `safety ${year} ${make} ${model}: available=${ratings.available} variants=${ratings.variants.length}`,
    };
  }

  if (name === "get_vin_decode") {
    const parsed = parseVinListArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `get_vin_decode rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const decodes: Array<Record<string, unknown>> = [];
    let okCount = 0;
    let emptyCount = 0;
    let errorCount = 0;
    for (const vin of parsed.value.vins) {
      try {
        const decoded = await decodeVin(vin, govDeps);
        if (!decoded) {
          emptyCount += 1;
          decodes.push({ vin, available: false, empty: true, decode: null });
          continue;
        }
        okCount += 1;
        // Merge vPIC onto the per-VIN listing so later fuel/comps use drivetrain/fuel type.
        const prior = state.listingsByVin.get(vin);
        if (prior) {
          state.listingsByVin.set(vin, enrichListingWithVpic(prior, decoded));
        }
        state.vpicEnrichedVins.add(vin);
        decodes.push({
          vin,
          available: true,
          decode: {
            year: decoded.year,
            make: decoded.make,
            model: decoded.model,
            trim: decoded.trim ?? null,
            driveType: decoded.driveType ?? null,
            engine: decoded.engine ?? null,
            fuel: decoded.fuel ?? null,
            bodyClass: decoded.bodyClass ?? null,
            errorCode: decoded.errorCode,
            errorText: decoded.errorText ?? null,
          },
        });
      } catch {
        errorCount += 1;
        decodes.push({ vin, available: false, error: "vin_decode_failed", decode: null });
      }
    }
    return {
      name,
      ok: true,
      result: {
        decodes,
        empty: okCount === 0,
        honesty: "vPIC DecodeVinValues. Empty/error still counts as an attempted evidence source.",
      },
      summary: `get_vin_decode → ${parsed.value.vins.length} vins ok=${okCount} empty=${emptyCount} error=${errorCount}`,
    };
  }

  if (name === "get_fuel_economy") {
    const parsed = parseVinListArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `get_fuel_economy rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const vehicles: Array<Record<string, unknown>> = [];
    let okCount = 0;
    let emptyCount = 0;
    let missingListing = 0;
    for (const vin of parsed.value.vins) {
      const listing = state.listingsByVin.get(vin);
      if (!listing) {
        missingListing += 1;
        vehicles.push({
          vin,
          available: false,
          error: "vin_not_in_search_results",
          fuel: null,
        });
        continue;
      }
      try {
        // Match fuel using merged powertrain identity (vPIC electrification + trim/title)
        // and drivetrain — mismatch stays unknown; never guess gas for a hybrid.
        const evidence = await lookupFindFuelEvidence(
          {
            year: listing.year,
            make: listing.make,
            model: listing.model,
            trim: listing.trim ?? null,
            engine: listing.engine ?? null,
            drivetrain: listing.drivetrain ?? null,
            fuelType: listing.fuel ?? null,
            fuelTypeSecondary: listing.fuelTypeSecondary ?? null,
            electrificationLevel: listing.electrificationLevel ?? null,
            title: [listing.year, listing.make, listing.model, listing.trim]
              .filter(Boolean)
              .join(" "),
            strictVpicMatch: state.vpicEnrichedVins.has(vin),
          },
          { deps: { fetch: govDeps.fetch } },
        );
        const fuel = fuelFactFromFindEvidence(evidence);
        if (!fuel) {
          emptyCount += 1;
          vehicles.push({
            vin,
            year: listing.year,
            make: listing.make,
            model: listing.model,
            available: false,
            empty: true,
            match: evidence.match,
            fuel: null,
          });
          continue;
        }
        okCount += 1;
        vehicles.push({
          vin,
          year: listing.year,
          make: listing.make,
          model: listing.model,
          available: true,
          fuel: {
            source: fuel.source,
            match: fuel.match,
            combMpg: fuel.combMpg,
            combMpgLow: evidence.combMpgLow,
            combMpgHigh: evidence.combMpgHigh,
            annualFuelCostUsd: fuel.annualFuelCostUsd,
            annualFuelCostLowUsd: fuel.annualFuelCostLowUsd,
            annualFuelCostHighUsd: fuel.annualFuelCostHighUsd,
            vehicleClass: fuel.vehicleClass,
            configsConsidered: fuel.configsConsidered,
            costBasis: fuel.costBasis ?? null,
          },
        });
      } catch {
        vehicles.push({
          vin,
          year: listing.year,
          make: listing.make,
          model: listing.model,
          available: false,
          error: "fuel_economy_failed",
          fuel: null,
        });
      }
    }
    return {
      name,
      ok: true,
      result: {
        vehicles,
        empty: okCount === 0,
        honesty:
          "FuelEconomy.gov matched on year/make/model plus vPIC fuel type/drivetrain/trim when known. Mismatch → unknown (never guessed). Empty/error still counts as an attempted evidence source.",
      },
      summary: `get_fuel_economy → ${parsed.value.vins.length} vins ok=${okCount} empty=${emptyCount} missing=${missingListing}`,
    };
  }

  if (name === "get_market_comps") {
    const parsed = parseMarketCompsArgs(rawArgs);
    if (!parsed.ok) {
      return {
        name,
        ok: false,
        result: { error: "invalid_args", issues: parsed.issues },
        summary: `get_market_comps rejected: ${parsed.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const args = parsed.value;
    const makeLc = args.make.toLowerCase();
    const modelLc = args.model.toLowerCase();
    const inHand = [...state.listingsByVin.values(), ...(deps.seedListings ?? [])].filter((row) => {
      if (row.make.toLowerCase() !== makeLc) return false;
      if (row.model.toLowerCase() !== modelLc) return false;
      if (args.yearMin != null && row.year < args.yearMin) return false;
      if (args.yearMax != null && row.year > args.yearMax) return false;
      if (args.priceMaxUsd != null && (row.priceUsd == null || row.priceUsd > args.priceMaxUsd)) return false;
      return true;
    });

    let source: "in_hand" | "fresh_search" | "mixed" = "in_hand";
    let listings = inHand;
    if (listings.length < 3) {
      if (!agentLoopMayStartAutodevCall(deps.deadline)) {
        return autodevBudgetDeferred("get_market_comps");
      }
      let compsZip = args.zip;
      // The search center is already known for this ZIP: skip the billed ZIP lookup.
      if (args.zip && state.searchCenter?.zip !== args.zip) {
        const lookup = await autodevZipLookup(args.zip, autodevDeps);
        if (!lookup.ok) {
          if (lookup.error === "location_not_recognized") {
            state.zipGeocodeFailed = true;
            return {
              name,
              ok: false,
              result: {
                error: "location_not_recognized",
                message: lookup.message,
                zip: args.zip,
                providerStatus: lookup.status,
                providerUrl: lookup.url,
                providerResponse: lookup.raw,
                honesty:
                  "Provider did not geocode this ZIP. This is not an empty comps market — ask for a resolvable street/residential ZIP.",
              },
              summary: `get_market_comps location_not_recognized zip=${args.zip}`,
            };
          }
          return {
            name,
            ok: false,
            result: {
              error: lookup.error === "demo_limit" ? lookup.error : "upstream",
              message: lookup.message,
              status: lookup.status,
              cause: lookup.error === "upstream" ? lookup.cause : undefined,
              providerUrl: lookup.url,
              providerResponse: lookup.raw,
            },
            summary: `get_market_comps zip_lookup failed: ${lookup.message}`,
          };
        }
        compsZip = lookup.location.zip;
        if (!state.searchCenter) {
          state.searchCenter = {
            zip: lookup.location.zip,
            latitude: lookup.location.latitude,
            longitude: lookup.location.longitude,
          };
        }
        if (!agentLoopMayStartAutodevCall(deps.deadline)) {
          return autodevBudgetDeferred("get_market_comps");
        }
      }
      const search = await autodevSearch(
        toListingQuery({
          make: args.make,
          model: args.model,
          yearMin: args.yearMin,
          yearMax: args.yearMax,
          priceMaxUsd: args.priceMaxUsd,
          zip: compsZip,
          radiusMi: args.radiusMi,
          limit: args.limit,
          sort: args.sort ?? MARKET_FEED_SORT_ONE,
        }),
        autodevDeps,
      );
      if (search.ok) {
        // Same distance enrich as search_listings. Comps used to remember raw provider
        // rows (coords/ZIP present, distanceMiles unset, no radiusCheck), which is why
        // later shortlist cards showed "distance unknown" for cars found only here.
        const listingsWithDistance = stampRadiusCheck(
          await enrichFindListingDistances({
            listings: search.listings,
            center: state.searchCenter,
            buyerZip: compsZip ?? state.shopperFacts.zip,
            state,
            autodevDeps,
            govDeps,
            deadline: deps.deadline,
          }),
        );
        rememberListings(state, listingsWithDistance);
        const merged = new Map<string, Listing>();
        for (const row of [...inHand, ...listingsWithDistance]) {
          const vin = row.vin?.trim().toUpperCase();
          if (vin) merged.set(vin, row);
        }
        listings = [...merged.values()];
        source = inHand.length > 0 ? "mixed" : "fresh_search";
      }
    }

    const cars = capListingCards(listings, Math.min(args.limit ?? LISTING_DEFAULT, LIMIT_MAX));
    const prices = cars.map((c) => c.price).filter((p): p is number => typeof p === "number" && p > 0);
    const band = priceBand(prices);
    return {
      name,
      ok: true,
      result: {
        make: args.make,
        model: args.model,
        source,
        cars,
        band,
      },
      summary: `market_comps ${args.make} ${args.model}: n=${band.count} median=${band.medianUsd ?? "n/a"} (${source})`,
    };
  }

  return {
    name: name as FindAgentToolName,
    ok: false,
    result: { error: "unknown_tool", name },
    summary: `unknown tool: ${name}`,
  };
}
