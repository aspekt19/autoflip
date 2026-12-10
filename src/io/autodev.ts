import { parseAutoDevListings } from "./parsers";
import { TtlCache } from "./cache";
import { monthKey, reserveCall, type MonthlyCounter, type QuotaDecision } from "./quota";
import { ASSUMPTIONS } from "@/domain/assumptions";
import { MARKET_FEED_SORTS, MARKET_FEED_SORT_ONE, isCheapestFirstSort } from "@/domain/listing-feed-policy";
import { providerBodyStyleParam } from "@/domain/body-style";
import { PLACEHOLDER_PRICE_BELOW_USD, excludeImplausiblyPriced } from "@/domain/find-hard-eligibility";
import type { Listing, ListingSource } from "@/domain/types";
import type { ListingQuery } from "./marketcheck";
import { combineAbortSignals } from "./abort-signal";
import { currentRunTag, recordAutodev } from "./run-usage-ledger";
import { getKv, storageMode } from "./kv";
import { defaultVinIdentityResolver, stampListings, type VinIdentityResolver } from "./vin-identity";

/**
 * Default ownership timeout for a single Auto.dev attempt.
 * Generous within the Vercel 300s step budget — short 12s cuts caused upstream
 * timeouts mid-agent-loop while SERV still had request time left.
 */
export const AUTODEV_DEFAULT_TIMEOUT_MS = 60_000;

/** Max attempts including the first try (1 + retries). */
export const AUTODEV_MAX_ATTEMPTS = 3;

/** Base backoff before retry attempt n (n=1 → first retry). */
export const AUTODEV_RETRY_BASE_MS = 750;

// 429 is not retried: the provider's 429 can be its monthly quota (a retry is another billable request that fails).
const TRANSIENT_HTTP = new Set([408, 500, 502, 503, 504]);

export type AutodevDeps = {
  fetch: typeof fetch;
  cache: TtlCache<unknown>;
  counter: MonthlyCounter;
  apiKey: string;
  now?: Date;
  source?: ListingSource;
  /** When set, this replaces the sync counter. Used for the persistent monthly cap. */
  reserve?: () => Promise<QuotaDecision>;
  bypassCache?: boolean;
  /**
   * Caller mid-flight AbortSignal (e.g. Request.signal). Combined with ownership timeout.
   * Ambiguous abort after dispatch must not refund the monthly reservation.
   */
  signal?: AbortSignal | null;
  /** Ownership timeout ms per attempt (default {@link AUTODEV_DEFAULT_TIMEOUT_MS}). Tests may lower. */
  timeoutMs?: number;
  /** Override max attempts (tests). */
  maxAttempts?: number;
  /** Override backoff base ms (tests). */
  retryBaseMs?: number;
  /** Inject sleep for tests (default real setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The VIN decode stage every listing passes through on its way out (see {@link stampListings}). Omitted: a
   * default resolver (vPIC, KV by VIN when Upstash is configured). `null`: no decode stage.
   */
  identity?: VinIdentityResolver | null;
};

export type AutodevUpstreamCause =
  | "http_error"
  | "timeout"
  | "network"
  | "aborted"
  | "unknown";

export type AutodevResult =
  | {
      ok: true;
      listings: Listing[];
      quota: QuotaDecision & { ok: true };
      cached: boolean;
      /** Provider rows left out because the ask is a placeholder ($1, $220). Never replaced with a guess. */
      placeholderPricesDropped?: number;
      /** Provider sort orders that produced these rows (one call each). */
      searchedSorts?: string[];
    }
  | { ok: false; error: "demo_limit"; message: string; quota: QuotaDecision & { ok: false } }
  | {
      ok: false;
      error: "upstream";
      status: number;
      cause: AutodevUpstreamCause;
      message: string;
      attempts: number;
      quota: QuotaDecision & { ok: true };
    };

/** Override only for labelled local/CI stubs — production keeps api.auto.dev. */
export function autodevOrigin(env: Record<string, string | undefined> = process.env): string {
  const raw = env.AUTODEV_BASE_URL?.trim();
  if (raw) return raw.replace(/\/$/, "");
  return "https://api.auto.dev";
}

/**
 * The provider sorts and pages by price, so a `1-<max>` range fills the first page with
 * $1/$220 placeholder rows and leaves no room for real cars. Ask the provider for real prices only.
 * Accepts "min-max", "min-" and "-max"; anything else is passed through untouched.
 */
export function realPriceRangeParam(range: string | undefined): string | undefined {
  if (!range) return range;
  const m = /^\s*(\d+)?\s*-\s*(\d+)?\s*$/.exec(range);
  if (!m || (m[1] == null && m[2] == null)) return range;
  const min = Math.max(m[1] != null ? Number(m[1]) : 0, PLACEHOLDER_PRICE_BELOW_USD);
  const max = m[2] != null ? Number(m[2]) : null;
  if (max != null && max < min) return range;
  return `${min}-${max ?? ""}`;
}

export function listingsSearchUrl(query: ListingQuery): string {
  const params = new URLSearchParams();
  if (query.make) params.set("vehicle.make", query.make);
  if (query.model) params.set("vehicle.model", query.model);
  if (query.yearRange) params.set("vehicle.year", query.yearRange);
  else if (query.year) params.set("vehicle.year", String(query.year));
  const bodyStyle = providerBodyStyleParam(query.bodyStyle);
  if (bodyStyle) params.set("vehicle.bodyStyle", bodyStyle);
  if (query.priceRange) params.set("retailListing.price", realPriceRangeParam(query.priceRange) ?? query.priceRange);
  if (query.milesRange) params.set("retailListing.miles", query.milesRange);
  if (query.used) params.set("retailListing.used", "true");
  if (query.zip) params.set("zip", query.zip);
  if (query.distanceMiles) params.set("distance", String(query.distanceMiles));
  if (query.sort) params.set("sort", query.sort);
  if (query.page && query.page > 1) params.set("page", String(query.page));
  params.set("limit", String(query.limit ?? 20));
  return `${autodevOrigin()}/listings?${params.toString()}`;
}

export function listingByVinUrl(vin: string): string {
  return `${autodevOrigin()}/listings/${encodeURIComponent(vin)}`;
}

/**
 * Auto.dev ZIP → lat/lon/city lookup (buyer-center geocode).
 * Docs: https://docs.auto.dev/v1/reference/zip-lookup — route is `/api/zip/{zip}`
 * (bare `/zip/{zip}` 404s with "route does not exist").
 */
export function zipLookupUrl(zip: string): string {
  return `${autodevOrigin()}/api/zip/${encodeURIComponent(zip)}`;
}

export type AutodevZipLocation = {
  zip: string;
  city: string | null;
  state: string | null;
  latitude: number;
  longitude: number;
};

export type AutodevZipLookupResult =
  | {
      ok: true;
      location: AutodevZipLocation;
      status: number;
      url: string;
      raw: unknown;
    }
  | {
      ok: false;
      error: "location_not_recognized" | "upstream" | "demo_limit";
      status: number;
      cause?: AutodevUpstreamCause;
      message: string;
      url: string;
      raw: unknown;
      quota?: QuotaDecision;
    };

function readZipLookupPayload(raw: unknown): AutodevZipLocation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const payload =
    root.payload && typeof root.payload === "object" && !Array.isArray(root.payload)
      ? (root.payload as Record<string, unknown>)
      : root;
  const zipRaw = payload.zip ?? payload.postalCode ?? payload.postal;
  const zip = typeof zipRaw === "string" ? zipRaw.trim().slice(0, 5) : "";
  if (!/^\d{5}$/.test(zip)) return null;
  const lat = Number(payload.latitude ?? payload.lat);
  const lon = Number(payload.longitude ?? payload.lon ?? payload.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  // Reject null-island / missing geocode disguised as zeros.
  if (lat === 0 && lon === 0) return null;
  const city = typeof payload.city === "string" && payload.city.trim() ? payload.city.trim() : null;
  const state = typeof payload.state === "string" && payload.state.trim() ? payload.state.trim() : null;
  return { zip, city, state, latitude: lat, longitude: lon };
}

/**
 * Resolve a buyer-center ZIP via Auto.dev before radius search.
 * PO-box / unassigned ZIPs often fail geocode — callers must not treat that as empty inventory.
 */
export async function autodevZipLookup(
  zip: string,
  deps: AutodevDeps,
): Promise<AutodevZipLookupResult> {
  const normalized = zip.trim().slice(0, 5);
  const url = zipLookupUrl(normalized);
  const quota = deps.reserve ? await deps.reserve() : reserveCall(deps.counter, deps.now);
  if (!quota.ok) {
    return {
      ok: false,
      error: "demo_limit",
      status: 0,
      message: quota.message,
      url,
      raw: null,
      quota,
    };
  }

  const timeoutMs = deps.timeoutMs ?? AUTODEV_DEFAULT_TIMEOUT_MS;
  try {
    const signal = combineAbortSignals(deps.signal, timeoutMs);
    const response = await deps.fetch(url, {
      headers: {
        Authorization: `Bearer ${deps.apiKey}`,
        Accept: "application/json",
      },
      signal,
    });
    const raw: unknown = await response.json().catch(() => null);
    recordAutodev("zipLookups");
    console.info(
      `[autodev] zip_lookup runId=${currentRunTag()} zip=${normalized} url=${url} status=${response.status} body=${JSON.stringify(raw)?.slice(0, 800) ?? "null"}`,
    );

    if (!response.ok) {
      const unrecognized = response.status === 404 || response.status === 422;
      return {
        ok: false,
        error: unrecognized ? "location_not_recognized" : "upstream",
        status: response.status,
        cause: "http_error",
        message: unrecognized
          ? `Location not recognized for ZIP ${normalized}.`
          : upstreamMessage(response.status, "http_error"),
        url,
        raw,
      };
    }

    const location = readZipLookupPayload(raw);
    if (!location) {
      return {
        ok: false,
        error: "location_not_recognized",
        status: response.status,
        message: `Location not recognized for ZIP ${normalized}.`,
        url,
        raw,
      };
    }
    return { ok: true, location, status: response.status, url, raw };
  } catch (error) {
    const cause = classifyFetchError(error);
    const finalCause = cause === "aborted" && !deps.signal?.aborted ? "timeout" : cause;
    recordAutodev("zipLookups");
    console.info(
      `[autodev] zip_lookup runId=${currentRunTag()} zip=${normalized} url=${url} status=0 cause=${finalCause}`,
    );
    return {
      ok: false,
      error: "upstream",
      status: 0,
      cause: finalCause,
      message: upstreamMessage(0, finalCause),
      url,
      raw: null,
    };
  }
}

/** Normalize a VDP URL for exact equality checks (no guessing). */
export function normalizeVdpUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = "";
    url.hostname = url.hostname.replace(/^www\./i, "").toLowerCase();
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString().toLowerCase();
  } catch {
    return raw.trim().toLowerCase().replace(/\/+$/, "");
  }
}

/**
 * Attempt a direct Auto.dev filter by retailListing.vdp.
 * Many feeds index the seller VDP; if the API rejects the filter, callers fall back.
 */
export function listingByVdpUrl(vdp: string): string {
  const params = new URLSearchParams();
  params.set("retailListing.vdp", vdp);
  params.set("limit", "10");
  return `${autodevOrigin()}/listings?${params.toString()}`;
}

export function findExactVdpMatch(listings: readonly Listing[], vdp: string): Listing | null {
  const want = normalizeVdpUrl(vdp);
  for (const row of listings) {
    if (row.vdp && normalizeVdpUrl(row.vdp) === want) return row;
  }
  return null;
}

/**
 * Legitimate VDP / listing-URL lookup via Auto.dev only.
 * Never scrapes past anti-bot walls. Requires an exact retailListing.vdp match —
 * listing-site internal ids alone are not an Auto.dev query key.
 *
 * Autotrader (and similar) listing ids in the URL path (e.g. …/756212296) cannot be
 * looked up by id on Auto.dev — there is no “source listing id” search. When the
 * seller site walls the fetch and Auto.dev has no exact VDP match, refuse honestly
 * and keep the URL tab (paste / VIN inline). Do not invent a listing from the id.
 */
export async function autodevByVdp(
  vdp: string,
  hints: { year?: number | null; make?: string | null; model?: string | null },
  deps: AutodevDeps,
): Promise<
  | { ok: true; listing: Listing; cached: boolean; via: "vdp_filter" | "ymm_exact_vdp" }
  | { ok: false; reason: "no_match" | "upstream" | "demo_limit"; message: string; status?: number; cause?: AutodevUpstreamCause }
> {
  const direct = await withDecodedIdentity(await cachedGet(listingByVdpUrl(vdp), deps), deps);
  if (direct.ok) {
    const hit = findExactVdpMatch(direct.listings, vdp);
    if (hit) return { ok: true, listing: hit, cached: direct.cached, via: "vdp_filter" };
  } else if (direct.error === "demo_limit") {
    return { ok: false, reason: "demo_limit", message: direct.message };
  } else if (direct.error === "upstream") {
    // Continue to YMM fallback only when the filter itself is missing/unsupported (404),
    // not when the provider is out (5xx/timeout) — those should surface honestly.
    if (direct.status !== 404) {
      return {
        ok: false,
        reason: "upstream",
        message: direct.message,
        status: direct.status,
        cause: direct.cause,
      };
    }
  }
  // Filter unsupported / empty: only continue when URL slug exposed YMM we can search honestly.
  const year = hints.year ?? null;
  const make = hints.make?.trim() || null;
  const model = hints.model?.trim() || null;
  if (!year || !make || !model) {
    return {
      ok: false,
      reason: "no_match",
      message: "Auto.dev has no listing matching this VDP URL (no year/make/model in the URL to search).",
    };
  }
  const search = await autodevSearch(
    { year, make, model, used: true, limit: 50 },
    deps,
  );
  if (!search.ok) {
    if (search.error === "demo_limit") {
      return { ok: false, reason: "demo_limit", message: search.message };
    }
    return {
      ok: false,
      reason: "upstream",
      message: search.message,
      status: search.status,
      cause: search.cause,
    };
  }
  const hit = findExactVdpMatch(search.listings, vdp);
  if (!hit) {
    return {
      ok: false,
      reason: "no_match",
      message: "Auto.dev returned same-YMM listings, but none matched this VDP URL exactly.",
    };
  }
  return { ok: true, listing: hit, cached: search.cached, via: "ymm_exact_vdp" };
}

function classifyFetchError(error: unknown): AutodevUpstreamCause {
  if (!error || typeof error !== "object") return "network";
  const name = "name" in error ? String((error as { name: unknown }).name) : "";
  if (name === "TimeoutError") return "timeout";
  if (name === "AbortError") return "aborted";
  return "network";
}

function upstreamMessage(status: number, cause: AutodevUpstreamCause): string {
  if (cause === "timeout") return "The listing lookup timed out.";
  if (cause === "aborted") return "The listing lookup was cancelled.";
  if (cause === "network") return "The listing lookup network failed.";
  if (status === 404) return "No current listing was found for that VIN.";
  if (status === 401 || status === 403) return "The listing lookup rejected the key.";
  if (status === 429) return "The listing lookup rate-limited the request (HTTP 429).";
  if (status >= 500) return `The listing lookup returned HTTP ${status}.`;
  if (status > 0) return `The listing lookup returned HTTP ${status}.`;
  return "The listing lookup returned an error.";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attemptIndex: number, baseMs: number): number {
  // attemptIndex 0 = first retry after failure → base, then 2x, 4x…
  const exp = Math.max(0, attemptIndex);
  return baseMs * 2 ** exp;
}

async function cachedGet(url: string, deps: AutodevDeps): Promise<AutodevResult> {
  const hit = deps.bypassCache ? undefined : deps.cache.get(url);
  if (hit !== undefined) {
    const used = deps.counter.get(monthKey(deps.now ?? new Date()));
    return {
      ok: true,
      listings: parseAutoDevListings(hit, deps.source ?? "autodev"),
      cached: true,
      quota: { ok: true, used, limit: ASSUMPTIONS.autodevMonthlyStop },
    };
  }

  const quota = deps.reserve ? await deps.reserve() : reserveCall(deps.counter, deps.now);
  if (!quota.ok) return { ok: false, error: "demo_limit", message: quota.message, quota };

  const timeoutMs = deps.timeoutMs ?? AUTODEV_DEFAULT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, deps.maxAttempts ?? AUTODEV_MAX_ATTEMPTS);
  const retryBase = deps.retryBaseMs ?? AUTODEV_RETRY_BASE_MS;
  const sleep = deps.sleep ?? defaultSleep;

  let lastStatus = 0;
  let lastCause: AutodevUpstreamCause = "unknown";
  let attempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    attempts = attempt + 1;
    if (deps.signal?.aborted) {
      return {
        ok: false,
        error: "upstream",
        status: 0,
        cause: "aborted",
        message: upstreamMessage(0, "aborted"),
        attempts,
        quota,
      };
    }
    if (attempt > 0) {
      // Every retry is another real provider request, so it is counted against the monthly stop.
      const retryQuota = deps.reserve ? await deps.reserve() : reserveCall(deps.counter, deps.now);
      if (!retryQuota.ok) break;
    }

    try {
      const signal = combineAbortSignals(deps.signal, timeoutMs);
      const response = await deps.fetch(url, {
        headers: {
          Authorization: `Bearer ${deps.apiKey}`,
          Accept: "application/json",
        },
        signal,
      });

      if (!response.ok) {
        lastStatus = response.status;
        lastCause = "http_error";
        const retryable = TRANSIENT_HTTP.has(response.status);
        if (retryable && attempt < maxAttempts - 1) {
          await sleep(backoffMs(attempt, retryBase));
          continue;
        }
        return {
          ok: false,
          error: "upstream",
          status: response.status,
          cause: "http_error",
          message: upstreamMessage(response.status, "http_error"),
          attempts,
          quota,
        };
      }

      const json: unknown = await response.json();
      deps.cache.set(url, json);
      return {
        ok: true,
        listings: parseAutoDevListings(json, deps.source ?? "autodev"),
        cached: false,
        quota,
      };
    } catch (error) {
      const cause = classifyFetchError(error);
      lastStatus = 0;
      lastCause = cause;
      // Caller abort: do not retry. Ownership timeout / network: retry with backoff.
      if (cause === "aborted" && deps.signal?.aborted) {
        return {
          ok: false,
          error: "upstream",
          status: 0,
          cause: "aborted",
          message: upstreamMessage(0, "aborted"),
          attempts,
          quota,
        };
      }
      if (attempt < maxAttempts - 1 && (cause === "timeout" || cause === "network" || cause === "aborted")) {
        // Ownership timeout surfaces as AbortError without caller abort — retry.
        if (cause === "aborted" && !deps.signal?.aborted) {
          lastCause = "timeout";
        }
        await sleep(backoffMs(attempt, retryBase));
        continue;
      }
      const finalCause = cause === "aborted" && !deps.signal?.aborted ? "timeout" : cause;
      return {
        ok: false,
        error: "upstream",
        status: 0,
        cause: finalCause,
        message: upstreamMessage(0, finalCause),
        attempts,
        quota,
      };
    }
  }

  return {
    ok: false,
    error: "upstream",
    status: lastStatus,
    cause: lastCause,
    message: upstreamMessage(lastStatus, lastCause),
    attempts,
    quota,
  };
}

/** The shared decode stage: every listing leaving this module carries its VIN-decoded identity. */
async function withDecodedIdentity(result: AutodevResult, deps: AutodevDeps): Promise<AutodevResult> {
  if (!result.ok || deps.identity === null || result.listings.length === 0) return result;
  const resolver = deps.identity ?? defaultVinIdentityResolver(deps.fetch, storageMode() === "upstash" ? getKv() : null);
  return { ...result, listings: await stampListings(result.listings, resolver) };
}

function withoutPlaceholderPrices(fetched: AutodevResult & { ok: true }): AutodevResult & { ok: true } {
  const listings = excludeImplausiblyPriced(fetched.listings);
  return { ...fetched, listings, placeholderPricesDropped: fetched.listings.length - listings.length };
}

export async function autodevSearch(query: ListingQuery, deps: AutodevDeps): Promise<AutodevResult> {
  const url = listingsSearchUrl(query);
  console.info(`[autodev] listings_search runId=${currentRunTag()} url=${url}`);
  const fetched = await cachedGet(url, deps);
  // Placeholder asks ($1, $220) never enter the shopping pool: one choke point for Find, Resale, Radar and MCP.
  const result = await withDecodedIdentity(fetched.ok ? withoutPlaceholderPrices(fetched) : fetched, deps);
  recordAutodev(result.ok ? (result.cached ? "listingsSearchCached" : "listingsSearchLive") : "listingsSearchFailed");
  if (result.ok) {
    console.info(
      `[autodev] listings_search ok runId=${currentRunTag()} cached=${result.cached} count=${result.listings.length} placeholder_prices_dropped=${result.placeholderPricesDropped ?? 0} url=${url}`,
    );
  } else if (result.error === "upstream") {
    console.info(
      `[autodev] listings_search upstream runId=${currentRunTag()} status=${result.status} cause=${result.cause} attempts=${result.attempts} url=${url}`,
    );
  } else {
    console.info(`[autodev] listings_search error=${result.error} runId=${currentRunTag()} url=${url}`);
  }
  return result;
}

/** The provider only pages by one sort at a time, and every single sort shows a biased slice. */
export const REPRESENTATIVE_SORTS = MARKET_FEED_SORTS;

/**
 * Which provider sort orders a Find search runs.
 * Cheapest-first is never used: the cheap end of a used-car feed is placeholders, bait, down-payment
 * figures and salvage, so a search that only sees it never sees the market. Without an explicit
 * "newest" or "price_high" the search covers both ends of the budget: newest model years and the
 * highest asks still within budget (where late-model cars near the budget sit).
 */
export function representativeSortsFor(sort: string | null | undefined): string[] {
  const key = (sort ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (["newest", "newestfirst", "latest", "year", "yeardesc", "vehicleyeardesc"].includes(key)) {
    return ["vehicle.year.desc"];
  }
  if (["pricehigh", "pricedesc", "highestprice", "retaillistingpricedesc", "pricehighest"].includes(key)) {
    return ["retailListing.price.desc"];
  }
  // price.asc / cheapest — and any unrecognised sort — fall through to the shared market-feed policy.
  if (isCheapestFirstSort(sort)) return [...REPRESENTATIVE_SORTS];
  return [...REPRESENTATIVE_SORTS];
}

function interleaveByVin(lists: readonly Listing[][]): Listing[] {
  const seen = new Set<string>();
  const out: Listing[] = [];
  const longest = Math.max(0, ...lists.map((rows) => rows.length));
  for (let i = 0; i < longest; i += 1) {
    for (const rows of lists) {
      const row = rows[i];
      if (!row) continue;
      const id = row.vin?.trim().toUpperCase() || `row:${out.length}:${i}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(row);
    }
  }
  return out;
}

/** One Find search over a representative slice of the market (see representativeSortsFor). */
export async function autodevSearchRepresentative(
  query: ListingQuery,
  deps: AutodevDeps,
): Promise<AutodevResult> {
  const sorts = representativeSortsFor(query.sort);
  const results = await Promise.all(sorts.map((sort) => autodevSearch({ ...query, sort }, deps)));
  const oks = results.flatMap((row, index) => (row.ok ? [{ row, sort: sorts[index]! }] : []));
  if (oks.length === 0) return results[0]!;
  const last = oks[oks.length - 1]!.row;
  return {
    ok: true,
    listings: interleaveByVin(oks.map((entry) => entry.row.listings)),
    quota: last.quota,
    cached: oks.every((entry) => entry.row.cached),
    placeholderPricesDropped: oks.reduce((sum, entry) => sum + (entry.row.placeholderPricesDropped ?? 0), 0),
    searchedSorts: oks.map((entry) => entry.sort),
  };
}

/**
 * The provider returns at most this many rows per call, whatever `limit` asks for (prod logs, Nov 2026: every
 * `limit=50` search answered 20 rows). A page with this many rows may have more behind it.
 */
export const PROVIDER_PAGE_ROWS = 20;
/** Pages read per make and sort before the search stops and says the page limit was hit. */
export const SEARCH_MAX_PAGES_PER_SLICE = 3;
/** Provider listing calls one search_listings call may make (pages × makes × sorts, comps band included). */
export const SEARCH_MAX_PROVIDER_CALLS = 24;
/** Provider listing calls started together. */
const SEARCH_WAVE_CONCURRENCY = 8;

/**
 * The makes in one `make` filter. The provider accepts a comma list, but a comma list shares one page of rows
 * across every make, so the search reads each make on its own. General: splits on list separators only.
 */
export function splitMakes(make: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of (make ?? "").split(/\s*(?:,|;|\||\/|\s+or\s+|\s+and\s+)\s*/i)) {
    const name = part.trim();
    if (name && !out.some((m) => m.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

export type SearchCoverageSlice = {
  make: string | null;
  sort: string;
  /** "inventory" rows are inside the buyer's price limit; "comps" rows are the band just above it (similar listings). */
  band: "inventory" | "comps";
  pages: number;
  rows: number;
  newRows: number;
  /** Why this slice stopped: a short page or no new cars means the slice is complete. */
  stoppedBy: "short_page" | "no_new_rows" | "page_cap" | "call_cap" | "time" | "error";
  error: string | null;
};

export type SearchCoverage = {
  makes: string[];
  providerCalls: number;
  pageRows: number;
  slices: SearchCoverageSlice[];
  /** True when a slice stopped on a full page (more rows may exist behind it). */
  pageLimitHit: boolean;
  inventoryRows: number;
  compRows: number;
  /** Highest page read across inventory slices (the next call can continue from the page after it). */
  lastPage: number;
};

type SliceState = SearchCoverageSlice & { query: ListingQuery; nextPage: number; maxPages: number; done: boolean; found: Listing[] };

/**
 * A search that does not depend on how its filters were phrased: each make is read on its own, both market sorts,
 * page after page while the provider returns full pages (bounded by calls, pages and the caller's time check), and
 * the band just above the price limit is read separately so over-budget similar listings never take inventory rows.
 */
export async function autodevSearchCoverage(
  query: ListingQuery,
  deps: AutodevDeps,
  opts: {
    /** Provider price range for the similar-listings band above the limit (e.g. "18001-18900"); omit to skip it. */
    compPriceRange?: string | null;
    /** Reserve one provider call (false = out of calls). Called once per call, before it starts. */
    takeCall?: () => boolean;
    /** False when the request has no time for another provider call. */
    mayStart?: () => boolean;
    maxCalls?: number;
    maxPages?: number;
  } = {},
): Promise<AutodevResult & { coverage?: SearchCoverage }> {
  const makes = splitMakes(query.make);
  const sorts = representativeSortsFor(query.sort);
  const firstPage = query.page && query.page > 1 ? query.page : 1;
  const maxPages = Math.max(1, opts.maxPages ?? SEARCH_MAX_PAGES_PER_SLICE);
  const maxCalls = Math.max(1, opts.maxCalls ?? SEARCH_MAX_PROVIDER_CALLS);
  const slice = (make: string | null, sort: string, band: SliceState["band"], q: ListingQuery, pages: number): SliceState => ({
    make,
    sort,
    band,
    pages: 0,
    rows: 0,
    newRows: 0,
    stoppedBy: "short_page",
    error: null,
    query: { ...q, make: make ?? undefined, sort, limit: PROVIDER_PAGE_ROWS, page: undefined },
    nextPage: firstPage,
    maxPages: pages,
    done: false,
    found: [],
  });
  const forMakes: (string | null)[] = makes.length ? makes : [null];
  const slices: SliceState[] = [];
  for (const make of forMakes) for (const sort of sorts) slices.push(slice(make, sort, "inventory", query, maxPages));
  if (opts.compPriceRange && firstPage === 1) {
    for (const make of forMakes) slices.push(slice(make, MARKET_FEED_SORT_ONE, "comps", { ...query, priceRange: opts.compPriceRange }, 1));
  }
  const seen = new Set<string>();
  let calls = 0;
  let firstFailure: AutodevResult | null = null;
  let lastOk: (AutodevResult & { ok: true }) | null = null;
  let anyOk = false;
  let allCached = true;
  let placeholders = 0;
  for (;;) {
    const active = slices.filter((s) => !s.done);
    if (!active.length) break;
    // Inventory first, then the comps band; a wave never exceeds the call cap.
    const wave: SliceState[] = [];
    for (const s of [...active.filter((a) => a.band === "inventory"), ...active.filter((a) => a.band === "comps")]) {
      if (wave.length >= SEARCH_WAVE_CONCURRENCY) break;
      if (calls >= maxCalls || (opts.takeCall && !opts.takeCall())) {
        s.done = true;
        s.stoppedBy = "call_cap";
        continue;
      }
      if (opts.mayStart && !opts.mayStart()) {
        for (const rest of active) if (!rest.done) {
          rest.done = true;
          rest.stoppedBy = "time";
        }
        break;
      }
      calls += 1;
      wave.push(s);
    }
    if (!wave.length) break;
    const results = await Promise.all(
      wave.map((s) => autodevSearch({ ...s.query, page: s.nextPage > 1 ? s.nextPage : undefined }, deps)),
    );
    results.forEach((res, i) => {
      const s = wave[i]!;
      s.pages += 1;
      if (!res.ok) {
        firstFailure ??= res;
        s.done = true;
        s.stoppedBy = "error";
        s.error = res.message;
        return;
      }
      anyOk = true;
      lastOk = res;
      allCached &&= res.cached;
      placeholders += res.placeholderPricesDropped ?? 0;
      const raw = res.listings.length + (res.placeholderPricesDropped ?? 0);
      s.rows += res.listings.length;
      let fresh = 0;
      for (const row of res.listings) {
        const id = row.vin?.trim().toUpperCase();
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        fresh += 1;
        s.found.push(row);
      }
      s.newRows += fresh;
      if (raw < PROVIDER_PAGE_ROWS) {
        s.done = true;
        s.stoppedBy = "short_page";
      } else if (fresh === 0) {
        s.done = true;
        s.stoppedBy = "no_new_rows";
      } else if (s.pages >= s.maxPages) {
        s.done = true;
        s.stoppedBy = "page_cap";
      } else {
        s.nextPage += 1;
      }
    });
  }
  if (!anyOk) {
    return (firstFailure ?? (await autodevSearch(query, deps))) as AutodevResult;
  }
  const inventory = interleaveByVin(slices.filter((s) => s.band === "inventory").map((s) => s.found));
  const comps = slices.filter((s) => s.band === "comps").flatMap((s) => s.found);
  const ok = lastOk as unknown as AutodevResult & { ok: true };
  const inventorySlices = slices.filter((s) => s.band === "inventory");
  const coverage: SearchCoverage = {
    makes,
    providerCalls: calls,
    pageRows: PROVIDER_PAGE_ROWS,
    slices: slices.map(({ make, sort, band, pages, rows, newRows, stoppedBy, error }) => ({ make, sort, band, pages, rows, newRows, stoppedBy, error })),
    pageLimitHit: inventorySlices.some((s) => s.stoppedBy === "page_cap" || s.stoppedBy === "call_cap" || s.stoppedBy === "time"),
    inventoryRows: inventory.length,
    compRows: comps.length,
    lastPage: Math.max(firstPage, ...inventorySlices.map((s) => firstPage + s.pages - 1)),
  };
  console.info(
    `[autodev] search_coverage runId=${currentRunTag()} makes=${makes.length || "any"} calls=${calls} inventory=${inventory.length} comps=${comps.length} page_limit_hit=${coverage.pageLimitHit}`,
  );
  return {
    ok: true,
    listings: [
      ...inventory.map((row) => ({ ...row, marketBand: "inventory" as const })),
      ...comps.map((row) => ({ ...row, marketBand: "comps" as const })),
    ],
    quota: ok.quota,
    cached: allCached,
    placeholderPricesDropped: placeholders,
    searchedSorts: [...new Set(inventorySlices.filter((s) => s.pages > 0).map((s) => s.sort))],
    coverage,
  };
}

export async function autodevByVin(vin: string, deps: AutodevDeps): Promise<AutodevResult> {
  return withDecodedIdentity(await cachedGet(listingByVinUrl(vin), deps), deps);
}

/**
 * Every row the feed holds for one VIN, read live (never from the 6-hour cache: a check's ask must not be older
 * than the check). `/listings/{vin}` answers with ONE row, which may be another site's row than the lowest current
 * one (live Check 3 Dec: $20,651 there, $19,453 on the search row for the same VIN), so the VIN-filtered search
 * is read as well and only rows whose own VIN matches are kept. The caller picks among them with
 * `currentListingForVin`. When one read fails the other still answers; both failing returns the by-VIN failure.
 */
export async function autodevRowsForVin(vin: string, deps: AutodevDeps): Promise<AutodevResult> {
  const key = vin.trim().toUpperCase();
  const live = { ...deps, bypassCache: true };
  // `/listings?vin=` is not read: it answered HTTP 400 on every live Check (3 Dec) and the path form above is the
  // same read; one wasted provider call per Check.
  const single = await cachedGet(listingByVinUrl(key), live);
  // The feed the Find search reads: the car's own year, make and model near its dealer, cheapest first, the rows
  // with this VIN kept (live Check 3 Dec: the by-VIN row said $20,651 while Find's search row said $19,453). Needs
  // only the identity and ZIP the by-VIN row carries. The provider returns at most 20 rows per page on this plan.
  const first = single.ok ? single.listings.find((row) => row.vin?.trim().toUpperCase() === key) : undefined;
  const zip = first?.zip?.trim() || null;
  const search =
    first?.make && first.model && typeof first.year === "number" && zip
      ? await cachedGet(
          listingsSearchUrl({ make: first.make, model: first.model, year: first.year, zip, distanceMiles: 50, used: first.used ?? undefined, sort: "retailListing.price.asc", limit: 100 }),
          live,
        )
      : null;
  if (!single.ok && !search?.ok) return single;
  const seen = new Set<string>();
  const rows = [...(single.ok ? single.listings : []), ...(search?.ok ? search.listings : [])].filter((row) => {
    if (row.vin?.trim().toUpperCase() !== key) return false;
    const id = `${row.vdp ?? ""}|${row.dealer ?? ""}|${row.priceUsd ?? ""}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const state = (r: AutodevResult | null) =>
    r == null ? "skipped" : r.ok ? String(r.listings.length) : `failed(${r.error === "upstream" ? `${r.cause}:${r.status}` : r.error})`;
  console.info(
    `[autodev] vin_rows runId=${currentRunTag()} vin=${key} by_vin=${state(single)} search=${state(search)} search_rows_of_vin=${search?.ok ? search.listings.filter((r) => r.vin?.trim().toUpperCase() === key).length : 0} merged=${rows.length} prices=${rows.map((r) => r.priceUsd ?? "none").join(",")}`,
  );
  const ok = (single.ok ? single : search) as AutodevResult & { ok: true };
  return withDecodedIdentity({ ...ok, listings: rows, cached: false }, deps);
}
