/**
 * VIN identity resolver: make and model for a VIN, from the NHTSA vPIC batch decoder, cached in KV.
 *
 * Cost: vPIC is a free government API (no Auto.dev credit, no monthly quota). One POST decodes up to
 * {@link VIN_DECODE_BATCH} VINs. A decode never changes (a VIN names one car for life), so it is cached in
 * KV by VIN with no expiry; a VIN vPIC could not decode is cached for {@link VIN_UNKNOWN_TTL_MS} so a bad
 * VIN is not asked again every run. A transport failure is never cached. Per run, at most `maxBatches`
 * POSTs are made; VINs left without a decode stay unknown (no comps-based profit), never guessed.
 */
import { identityFromVpicRow, isDecodableVin, normalizeVinKey, type VehicleIdentity } from "@/domain/vehicle-identity";
import { getKv, storageMode, type Kv } from "./kv";

export const VIN_DECODE_BATCH = 50;
/** Per-run ceiling on vPIC POSTs (each up to 50 VINs). */
export const VIN_DECODE_MAX_BATCHES = 6;
/**
 * A Flip run's ceiling (live Flip 16): the whole scan is decoded, not the first 300 VINs. 831 eligible cars came
 * back and only the ones that fit in 6 POSTs (or were cached) got an identity; every other car had no comps at all
 * (identity-only matching), so the pick showed "0 similar listings" next to same-model cars in the same scan.
 * 40 POSTs = 2,000 VINs, sent 4 at a time inside {@link FLIP_VIN_DECODE_BUDGET_MS}; vPIC is free (no Auto.dev credit).
 */
export const FLIP_VIN_DECODE_MAX_BATCHES = 40;
export const FLIP_VIN_DECODE_CONCURRENCY = 4;
/** Wall-clock cap on one resolve call's vPIC POSTs: what is not answered in time stays unknown (never guessed). */
export const FLIP_VIN_DECODE_BUDGET_MS = 30_000;
export const VIN_UNKNOWN_TTL_MS = 24 * 60 * 60 * 1000;
const VPIC_BATCH_URL = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
// v3 (live Find 22): decodes carry the drivetrain and engine fields (`config`) the price comparison matches on.
const CACHE_PREFIX = "vin:identity:v3:";

export type VinIdentityStats = {
  /** Distinct VINs asked about. */
  requested: number;
  /** Answered from the in-run memo or KV (no vPIC call). */
  cached: number;
  /** Freshly decoded by vPIC this run. */
  decoded: number;
  /** vPIC POSTs made. */
  batches: number;
  /** VINs left unknown (invalid, not decodable, failed, or over the per-run batch cap). */
  unknown: number;
  /** Of those, VINs left undecoded by a failed request or the per-run batch cap (retry later; never cached). */
  failed: number;
};

export type VinIdentityResolver = {
  /**
   * Identity per VIN (uppercase). `null` = the VIN does not decode (unknown identity). A VIN with no entry got no
   * answer at all (vPIC unreachable, or the per-run batch cap was spent): callers treat that as unknown too, or
   * as "not looked up" where a missing source must not change the result.
   */
  resolve(vins: readonly (string | null | undefined)[]): Promise<Map<string, VehicleIdentity | null>>;
  stats(): VinIdentityStats;
};

type CacheEntry = { at: string; identity: VehicleIdentity | null };

export function createVinIdentityResolver(input: {
  fetch?: typeof fetch;
  kv?: Kv | null;
  maxBatches?: number;
  /** vPIC POSTs in flight at once (default 1). */
  concurrency?: number;
  /** Stop starting new POSTs once one resolve call has run this long (default: no limit). */
  budgetMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Decodes never change, so a long-lived memo may be shared between resolvers (default: one per resolver). */
  memo?: Map<string, VehicleIdentity | null>;
}): VinIdentityResolver {
  const doFetch = input.fetch ?? fetch;
  const maxBatches = input.maxBatches ?? VIN_DECODE_MAX_BATCHES;
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 1));
  const clock = input.now ?? Date.now;
  const memo = input.memo ?? new Map<string, VehicleIdentity | null>();
  const asked = new Set<string>();
  const counts = { cached: 0, decoded: 0, batches: 0, failed: 0 };

  const readKv = async (vin: string): Promise<{ hit: boolean; identity: VehicleIdentity | null }> => {
    if (!input.kv) return { hit: false, identity: null };
    try {
      const raw = await input.kv.get(CACHE_PREFIX + vin);
      if (!raw) return { hit: false, identity: null };
      const entry = JSON.parse(raw) as CacheEntry;
      if (entry.identity) return { hit: true, identity: entry.identity };
      const at = Date.parse(entry.at);
      if (Number.isFinite(at) && clock() - at <= VIN_UNKNOWN_TTL_MS) return { hit: true, identity: null };
      return { hit: false, identity: null };
    } catch {
      return { hit: false, identity: null };
    }
  };

  const writeKv = async (vin: string, identity: VehicleIdentity | null): Promise<void> => {
    if (!input.kv) return;
    try {
      await input.kv.set(CACHE_PREFIX + vin, JSON.stringify({ at: new Date(clock()).toISOString(), identity } satisfies CacheEntry));
    } catch {
      /* A cache write never blocks a run. */
    }
  };

  const decodeBatch = async (vins: string[]): Promise<Map<string, VehicleIdentity | null> | null> => {
    try {
      const response = await doFetch(VPIC_BATCH_URL, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ format: "json", data: vins.join(";") }).toString(),
        signal: AbortSignal.timeout(input.timeoutMs ?? 12_000),
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as { Results?: unknown };
      if (!Array.isArray(payload.Results)) return null;
      const out = new Map<string, VehicleIdentity | null>();
      for (const row of payload.Results) {
        const vin = normalizeVinKey(row && typeof row === "object" ? String((row as { VIN?: unknown }).VIN ?? "") : "");
        if (vin) out.set(vin, identityFromVpicRow(row));
      }
      return out;
    } catch {
      return null;
    }
  };

  return {
    async resolve(vins) {
      const result = new Map<string, VehicleIdentity | null>();
      const todo: string[] = [];
      const wanted: string[] = [];
      for (const raw of vins) {
        const vin = normalizeVinKey(raw);
        if (!vin || result.has(vin)) continue;
        asked.add(vin);
        if (!isDecodableVin(vin)) {
          result.set(vin, null);
          continue;
        }
        if (memo.has(vin)) {
          result.set(vin, memo.get(vin) ?? null);
          continue;
        }
        if (!wanted.includes(vin)) wanted.push(vin);
      }
      const stored = await Promise.all(wanted.map((vin) => readKv(vin)));
      wanted.forEach((vin, index) => {
        const hit = stored[index]!;
        if (hit.hit) {
          memo.set(vin, hit.identity);
          result.set(vin, hit.identity);
          counts.cached += 1;
        } else {
          todo.push(vin);
        }
      });
      const chunks: string[][] = [];
      for (let i = 0; i < todo.length; i += VIN_DECODE_BATCH) chunks.push(todo.slice(i, i + VIN_DECODE_BATCH));
      const startedAt = Date.now();
      const runChunk = async (chunk: string[]) => {
        const decoded = await decodeBatch(chunk);
        const writes: Promise<void>[] = [];
        for (const vin of chunk) {
          if (!decoded) {
            // Transport failure: no answer for this run, not remembered.
            counts.failed += 1;
            continue;
          }
          const identity = decoded.get(vin) ?? null;
          memo.set(vin, identity);
          result.set(vin, identity);
          counts.decoded += 1;
          writes.push(writeKv(vin, identity));
        }
        await Promise.all(writes);
      };
      for (let i = 0; i < chunks.length; i += concurrency) {
        const wave: string[][] = [];
        for (const chunk of chunks.slice(i, i + concurrency)) {
          const overTime = input.budgetMs != null && Date.now() - startedAt >= input.budgetMs;
          if (counts.batches >= maxBatches || overTime) {
            counts.failed += chunk.length;
            continue;
          }
          counts.batches += 1;
          wave.push(chunk);
        }
        await Promise.all(wave.map(runChunk));
      }
      return result;
    },
    stats() {
      let unknown = 0;
      for (const vin of asked) if (!memo.get(vin)) unknown += 1;
      return { requested: asked.size, cached: counts.cached, decoded: counts.decoded, batches: counts.batches, unknown, failed: counts.failed };
    },
  };
}

/**
 * The one decode stage every listing source goes through. Attaches `vehicleIdentity` to each listing that has a
 * VIN: the decode, or `null` when vPIC cannot decode that VIN. A listing with no VIN, or whose VIN got no answer
 * (vPIC unreachable, batch cap spent), is returned untouched (`undefined` = not looked up), so a missing source
 * never changes a result. Already-stamped listings are not asked about again.
 */
export async function stampListings<T extends { vin?: string | null; vehicleIdentity?: VehicleIdentity | null }>(
  listings: readonly T[],
  resolver: VinIdentityResolver,
): Promise<T[]> {
  const need = listings.filter((row) => row.vehicleIdentity === undefined && normalizeVinKey(row.vin));
  if (need.length === 0) return [...listings];
  const identities = await resolver.resolve(need.map((row) => row.vin));
  return listings.map((row) => {
    if (row.vehicleIdentity !== undefined) return row;
    const vin = normalizeVinKey(row.vin);
    if (!vin || !identities.has(vin)) return row;
    return { ...row, vehicleIdentity: identities.get(vin) ?? null };
  });
}

/** Process-wide memo for the default resolvers below: a decode never changes, so sharing it is safe. */
const SHARED_MEMO = new Map<string, VehicleIdentity | null>();
const SHARED_MEMO_MAX = 20_000;

/**
 * Resolver for a listing source that was not handed a run-level one: vPIC through the source's own `fetch`, KV
 * by VIN, at most 2 POSTs (100 VINs) per source call.
 */
export function defaultVinIdentityResolver(
  fetchImpl: typeof fetch | undefined,
  kv: Kv | null,
  maxBatches = 2,
): VinIdentityResolver {
  if (SHARED_MEMO.size > SHARED_MEMO_MAX) SHARED_MEMO.clear();
  return createVinIdentityResolver({ fetch: fetchImpl, kv, maxBatches, memo: SHARED_MEMO, timeoutMs: 8_000 });
}

/**
 * A search run's resolver (Find and Flip alike, live Find 19): the whole scan decoded (see
 * {@link FLIP_VIN_DECODE_MAX_BATCHES}), KV-cached by VIN. One run, one resolver: its POST cap covers every search.
 */
export function scanVinIdentityResolver(input: { fetch?: typeof fetch; kv?: Kv | null }): VinIdentityResolver {
  return createVinIdentityResolver({
    fetch: input.fetch,
    kv: input.kv,
    maxBatches: FLIP_VIN_DECODE_MAX_BATCHES,
    concurrency: FLIP_VIN_DECODE_CONCURRENCY,
    budgetMs: FLIP_VIN_DECODE_BUDGET_MS,
  });
}

/** The Flip name of {@link scanVinIdentityResolver}. */
export const flipVinIdentityResolver = scanVinIdentityResolver;

/**
 * The run-level resolver a Find, Check or Assemble tool state builds when its caller passed none: the same
 * whole-scan caps as {@link scanVinIdentityResolver} (live Find 19: the old 6-POST cap per run left later searches'
 * cars undecoded, so the pick had no VIN identity and no same-model comps).
 */
export function runVinIdentityResolver(fetchImpl?: typeof fetch): VinIdentityResolver {
  if (SHARED_MEMO.size > SHARED_MEMO_MAX) SHARED_MEMO.clear();
  return createVinIdentityResolver({
    fetch: fetchImpl,
    kv: storageMode() === "upstash" ? getKv() : null,
    maxBatches: FLIP_VIN_DECODE_MAX_BATCHES,
    concurrency: FLIP_VIN_DECODE_CONCURRENCY,
    budgetMs: FLIP_VIN_DECODE_BUDGET_MS,
    memo: SHARED_MEMO,
  });
}
