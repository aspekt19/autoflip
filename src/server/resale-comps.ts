/**
 * Resale market comps top-up.
 *
 * The scan behind a flip often holds fewer than 3 similar listings for a car, and the estimator
 * (correctly) refuses to value it from fewer. This module fetches same make/model, close-year listings
 * for a few top candidates through the existing `get_market_comps` tool path (same Auto.dev query, same
 * distance enrich), so code can compute a real resale value and profit. The rows it returns are PRICING
 * DATA ONLY: they are never added as candidates or alternatives.
 *
 * Cost is bounded three ways: at most `RESALE_COMPS_MAX_GROUPS` model groups per run (one search each),
 * a hard cap on billed Auto.dev calls per run (`RESALE_COMPS_MAX_CALLS`, searches plus a possible ZIP
 * lookup), and a cache keyed by make/model/year window/ZIP so repeat runs cost nothing. Every billed call
 * also reserves against the monthly Auto.dev stop.
 */
import { centroidForZip } from "@/domain/data/zip-centroids";
import { MARKET_FEED_SORT_ONE } from "@/domain/listing-feed-policy";
import type { Listing } from "@/domain/types";
import { identityKey } from "@/domain/vehicle-identity";
import { TtlCache } from "@/io/cache";
import type { Kv } from "@/io/kv";
import { reserveTotalCall } from "@/io/persistent-quota";
import type { VinIdentityResolver } from "@/io/vin-identity";
import { MemoryCounter, type MonthlyCounter, type QuotaDecision } from "@/io/quota";
import { createFindAgentToolState, executeFindAgentTool } from "@/server/find-agent/tools";

export const RESALE_COMPS_MAX_GROUPS = 4;
/** Billed Auto.dev calls per run: one search per group plus one spare for an unresolvable ZIP. */
export const RESALE_COMPS_MAX_CALLS = RESALE_COMPS_MAX_GROUPS + 1;
/** Rows requested per comps search. */
export const RESALE_COMPS_LIMIT = 30;
/** Model years either side of the candidate. */
export const RESALE_COMPS_YEAR_SPAN = 2;
export const RESALE_COMPS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Wall time reserved ahead of the graph for the comps step (the step is skipped below this). */
export const RESALE_COMPS_RESERVE_MS = 30_000;
export const RESALE_COMPS_MIN_MS = 10_000;

export type ResaleCompsGroup = {
  /** Provider query make: the listing's own spelling when it matches the decode, else the decoded make. */
  make: string;
  /** Provider query model: the decoded model (vPIC), never listing text. */
  model: string;
  /** Decoded identity key ({@link identityKey}) every comp must share. Cache key and match both use it. */
  identityKey: string;
  yearMin: number;
  yearMax: number;
  /** Candidate VINs this group's comps serve. */
  vins: string[];
  /**
   * Last widening step: a car already tried at the normal radius with no usable comparison is fetched
   * over a wider radius (see resaleCompsRadius). The match ladder then marks such comps as "beyond your radius".
   */
  wideRadius?: boolean;
  /**
   * Optional provider price ceiling, from already-held same-model asking prices (see inflatedAskPriceCap).
   * Stops a price.desc comps fetch with no cap from returning typo-high (~10×) asks.
   */
  priceMaxUsd?: number;
};

export type ResaleCompsGroupResult = {
  group: ResaleCompsGroup;
  listings: Listing[];
  source: "cache" | "live" | "failed";
  /** Billed Auto.dev calls this group used (0 for a cache hit). */
  calls: number;
  message?: string;
};

export type ResaleCompsFetcher = (
  groups: readonly ResaleCompsGroup[],
  opts: { budgetMs: number },
) => Promise<{ results: ResaleCompsGroupResult[]; calls: number }>;

/**
 * Search radius for a comps lookup. Normal: twice the watch radius, between 50 and 100 miles. Widened (the
 * last ladder step, only for a car already tried once): four times the watch radius, between 150 and 250.
 */
export function resaleCompsRadius(watchRadiusMi: number | null | undefined, wide: boolean): number {
  const base = Number.isFinite(watchRadiusMi) && (watchRadiusMi as number) > 0 ? (watchRadiusMi as number) : 50;
  return wide ? Math.min(250, Math.max(150, Math.round(base * 4))) : Math.min(100, Math.max(50, Math.round(base * 2)));
}

/** The key carries the radius: a normal and a widened lookup for the same model never share a cache entry. */
export function compsCacheKey(
  group: Pick<ResaleCompsGroup, "identityKey" | "yearMin" | "yearMax" | "priceMaxUsd">,
  zip: string,
  radiusMi: number,
): string {
  const cap =
    group.priceMaxUsd != null && Number.isFinite(group.priceMaxUsd) && group.priceMaxUsd > 0
      ? `p${Math.round(group.priceMaxUsd)}`
      : "popen";
  return `resale:comps:v4:${group.identityKey}|${group.yearMin}-${group.yearMax}|${zip.trim()}|r${radiusMi}|${cap}`;
}

type CachedComps = { at: string; listings: Listing[] };

async function readCache(kv: Kv | null | undefined, key: string, now: number): Promise<Listing[] | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedComps;
    const at = Date.parse(parsed.at);
    if (!Array.isArray(parsed.listings) || !Number.isFinite(at) || now - at > RESALE_COMPS_CACHE_TTL_MS) return null;
    return parsed.listings;
  } catch {
    return null;
  }
}

async function writeCache(kv: Kv | null | undefined, key: string, listings: Listing[], now: number): Promise<void> {
  if (!kv) return;
  try {
    await kv.set(key, JSON.stringify({ at: new Date(now).toISOString(), listings } satisfies CachedComps));
  } catch {
    /* A cache write never blocks a run. */
  }
}

/**
 * Production comps fetcher. `zip` and `radiusMi` come from the shopper's search; `kv` caches comps and
 * enforces the persistent monthly Auto.dev stop. Without a ZIP there is no local market to price against,
 * so nothing is fetched.
 */
export function createResaleCompsFetcher(input: {
  fetch?: typeof fetch;
  autodevKey: string;
  zip: string | null | undefined;
  radiusMi?: number | null;
  kv?: Kv | null;
  /** Base Auto.dev deps (cache, counter, reserve) when the caller already has them. */
  autodev?: {
    cache?: TtlCache<unknown>;
    counter?: MonthlyCounter;
    reserve?: () => Promise<QuotaDecision>;
    timeoutMs?: number;
    maxAttempts?: number;
    retryBaseMs?: number;
    sleep?: (ms: number) => Promise<void>;
  };
  /**
   * VIN identity resolver. Returned rows are kept only when their own VIN decodes to the group's identity;
   * a row whose VIN does not decode is dropped (never guessed from its text).
   */
  identity: VinIdentityResolver;
  maxCalls?: number;
  now?: () => number;
}): ResaleCompsFetcher {
  const zip = input.zip?.trim().match(/^\d{5}/)?.[0] ?? null;
  const maxCalls = input.maxCalls ?? RESALE_COMPS_MAX_CALLS;
  const clock = input.now ?? Date.now;
  // One counter for the whole run: parallel groups share the cap.
  let used = 0;
  const base = input.autodev;
  const reserveFor = (onCall: () => void) => async (): Promise<QuotaDecision> => {
    if (used >= maxCalls) {
      return { ok: false, used, limit: maxCalls, message: "The per-run Auto.dev comps limit was reached." };
    }
    used += 1;
    onCall();
    if (base?.reserve) return base.reserve();
    if (input.kv) return reserveTotalCall(input.kv);
    return { ok: true, used, limit: maxCalls };
  };
  return async (groups, opts) => {
    const results: ResaleCompsGroupResult[] = [];
    if (!zip) {
      return {
        results: groups.map((group) => ({ group, listings: [], source: "failed" as const, calls: 0, message: "no search ZIP" })),
        calls: 0,
      };
    }
    const perCallMs = Math.max(5_000, Math.min(25_000, opts.budgetMs - 2_000));
    const point = centroidForZip(zip);
    const cache = base?.cache ?? new TtlCache<unknown>();
    const counter = base?.counter ?? new MemoryCounter();
    const depsFor = (reserve: () => Promise<QuotaDecision>) => ({
      cache,
      counter,
      reserve,
      timeoutMs: base?.timeoutMs ?? perCallMs,
      maxAttempts: base?.maxAttempts ?? 1,
      retryBaseMs: base?.retryBaseMs,
      sleep: base?.sleep,
    });
    const one = async (group: ResaleCompsGroup): Promise<ResaleCompsGroupResult> => {
      const radiusMi = resaleCompsRadius(input.radiusMi, group.wideRadius === true);
      const key = compsCacheKey(group, zip, radiusMi);
      const cached = await readCache(input.kv, key, clock());
      if (cached) return { group, listings: cached, source: "cache", calls: 0 };
      let groupCalls = 0;
      const autodevDeps = { ...depsFor(reserveFor(() => (groupCalls += 1))), identity: input.identity };
      const failedBefore = input.identity.stats().failed;
      // A fresh state per group: no in-hand shortcut, so the tool always fetches this model's market.
      const state = createFindAgentToolState();
      if (point) state.searchCenter = { zip, latitude: point.latitude, longitude: point.longitude };
      let outcome;
      try {
        outcome = await executeFindAgentTool(
          "get_market_comps",
          {
            make: group.make,
            model: group.model,
            yearMin: group.yearMin,
            yearMax: group.yearMax,
            zip,
            radiusMi,
            limit: RESALE_COMPS_LIMIT,
            sort: MARKET_FEED_SORT_ONE,
            ...(group.priceMaxUsd != null && group.priceMaxUsd > 0 ? { priceMaxUsd: group.priceMaxUsd } : {}),
          },
          {
            fetch: input.fetch ?? fetch,
            autodevKey: input.autodevKey,
            autodev: autodevDeps,
            deadline: null,
          },
          state,
        );
      } catch (error) {
        return { group, listings: [], source: "failed", calls: groupCalls, message: error instanceof Error ? error.message : "comps lookup failed" };
      }
      const calls = groupCalls;
      // A refused reservation or a failed search leaves nothing in hand (the state started empty): that is a
      // failure, not an empty market, and is never cached. An empty market reports a fresh search.
      if (!outcome.ok || (outcome.result as { source?: string })?.source === "in_hand") {
        const message = typeof (outcome.result as { message?: unknown })?.message === "string" ? String((outcome.result as { message: string }).message) : "Auto.dev did not return comps (limit or upstream error).";
        return { group, listings: [], source: "failed", calls, message };
      }
      const returned = [...state.listingsByVin.values()];
      const identities = await input.identity.resolve(returned.map((row) => row.vin));
      const cap = group.priceMaxUsd != null && Number.isFinite(group.priceMaxUsd) && group.priceMaxUsd > 0 ? group.priceMaxUsd : null;
      const listings = returned
        .map((row) => ({ row, identity: identities.get(row.vin.trim().toUpperCase()) ?? null }))
        .filter(({ identity }) => identity != null && identityKey(identity) === group.identityKey)
        .filter(({ row }) => cap == null || (typeof row.priceUsd === "number" && row.priceUsd > 0 && row.priceUsd <= cap))
        .map(({ row, identity }) => ({ ...row, vehicleIdentity: identity }));
      // A decode that failed in transit (or hit the per-run cap) is retried next run, so the partial set is not cached.
      if (input.identity.stats().failed === failedBefore) await writeCache(input.kv, key, listings, clock());
      return { group, listings, source: "live", calls };
    };
    results.push(...(await Promise.all(groups.map(one))));
    return { results, calls: results.reduce((n, r) => n + r.calls, 0) };
  };
}
