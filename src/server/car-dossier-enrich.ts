/**
 * Seller-text enrichment for the car dossier: fetch the seller's page for the SHORTLIST only, let the model read
 * what the seller says (SERV `listing_claims`), and ground every claim in the text.
 *
 * Bounded and never blocking:
 *  - only the cars passed in (the shortlist) are touched, at most {@link SELLER_TEXT_MAX_CARS};
 *  - page fetches run with small concurrency under one overall deadline; a car whose page does not come back in
 *    time is "not checked", never an error;
 *  - one batched SERV call per {@link CLAIMS_BATCH} cars; no SERV key or a failed call means "not checked";
 *  - the result per car is cached in KV (a page is fetched once per {@link SELLER_CACHE_TTL_MS}), and a blocked or
 *    failed page is remembered for {@link SELLER_FAILURE_TTL_MS} so it is not hammered;
 *  - we never get around a block: an anti-bot wall is reported as such and the car stays "not checked".
 */
import { createHash } from "node:crypto";
import { parseListingHtml } from "@/domain/listing/parse-html";
import { groundSellerClaims, notChecked, type SellerClaimContext, type SellerTextResult } from "@/domain/seller-claims";
import { fetchListingPage, type ListingFetchDeps } from "@/io/listing-fetch";
import { sellerPageLink } from "@/domain/listing-vdp-verifiability";
import { getKv, storageMode, type Kv } from "@/io/kv";
import { runServ } from "./serv/run";

export const SELLER_TEXT_MAX_CARS = 8;
export const SELLER_TEXT_CHARS = 3_000;
export const SELLER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const SELLER_FAILURE_TTL_MS = 6 * 60 * 60 * 1000;
export const SELLER_FETCH_CONCURRENCY = 4;
export const SELLER_ENRICH_DEADLINE_MS = 40_000;
export const CLAIMS_BATCH = 6;
const CACHE_PREFIX = "car:seller:v1:";

export type SellerTextTarget = {
  key: string;
  vdp: string | null | undefined;
  /** The car's own data the model compares the seller's words against. */
  context: SellerClaimContext;
};

export type SellerTextDeps = {
  fetch?: typeof fetch;
  servFetch?: typeof fetch;
  servKey?: string | null;
  servBaseUrl?: string;
  servModel?: string;
  kv?: Kv | null;
  now?: () => Date;
  deadlineMs?: number;
  /** Test seam for the page fetch (default: the SSRF-guarded fetchListingPage). */
  fetchPage?: typeof fetchListingPage;
  pageDeps?: ListingFetchDeps;
};

export type SellerTextStats = {
  requested: number;
  cacheHits: number;
  pagesFetched: number;
  pagesFailed: number;
  servCalls: number;
  noLink: number;
  skippedOverCap: number;
  /** Cars whose seller page was read and interpreted (cached or fresh). Set once the run is done. */
  interpreted?: number;
  /** The distinct reasons the other cars' pages were not used, in the order met (at most 3). */
  unreadReasons?: string[];
  /**
   * Every reason a page was not used, with how many cars it applied to (live Flip 14: four pages failed for four
   * reasons, and the three-reason list hid the one that timed out). Rate limits and challenge pages are counted
   * here like every other reason; they are reported, never worked around.
   */
  unreadCounts?: Array<{ reason: string; count: number }>;
};

/** Two rounds of seller-page reads as one record (the trail reports them together). */
export function mergeSellerTextStats(a: SellerTextStats | null, b: SellerTextStats | null): SellerTextStats | null {
  if (!a) return b;
  if (!b) return a;
  const interpreted = a.interpreted != null || b.interpreted != null ? (a.interpreted ?? 0) + (b.interpreted ?? 0) : undefined;
  const unread = [...new Set([...(a.unreadReasons ?? []), ...(b.unreadReasons ?? [])])].slice(0, 3);
  const counts = new Map<string, number>();
  for (const c of [...(a.unreadCounts ?? []), ...(b.unreadCounts ?? [])]) counts.set(c.reason, (counts.get(c.reason) ?? 0) + c.count);
  return {
    requested: a.requested + b.requested,
    cacheHits: a.cacheHits + b.cacheHits,
    pagesFetched: a.pagesFetched + b.pagesFetched,
    pagesFailed: a.pagesFailed + b.pagesFailed,
    servCalls: a.servCalls + b.servCalls,
    noLink: a.noLink + b.noLink,
    skippedOverCap: a.skippedOverCap + b.skippedOverCap,
    ...(interpreted != null ? { interpreted } : {}),
    ...(unread.length ? { unreadReasons: unread } : {}),
    ...(counts.size ? { unreadCounts: [...counts].map(([reason, count]) => ({ reason, count })) } : {}),
  };
}

/** Seller-page reads before the graph: at most this many rounds (a refilled shortlist is read once more). */
export const SELLER_TEXT_MAX_ROUNDS = 2;

/**
 * One line for the decision trail: how many seller pages were asked for and what came of them. Every decision
 * records it, including when the step never ran (then it says so, never nothing).
 */
export function sellerPagesNote(stats: SellerTextStats | null | undefined): string {
  if (!stats) return "None asked: the seller-page step did not run for this decision.";
  const interpreted = stats.interpreted ?? stats.pagesFetched + stats.cacheHits;
  const parts = [`${stats.requested} asked`, `${interpreted} read and interpreted`];
  const unused = Math.max(0, stats.requested - interpreted);
  if (unused > 0) {
    const reasons = stats.unreadCounts?.length
      ? stats.unreadCounts.map((c) => `${c.count} × ${c.reason.replace(/\.$/, "")}`).join("; ")
      : (stats.unreadReasons ?? []).map((r) => r.replace(/\.$/, "")).join("; ");
    parts.push(`${unused} not used${reasons ? ` (${reasons})` : ""}`);
  }
  return `${parts.join(", ")}.`;
}

type CacheEntry = { at: string; ok: boolean; reason: string | null; url: string | null; text: string | null; contextHash: string; result: SellerTextResult | null };

const hash = (value: string): string => createHash("sha1").update(value).digest("hex").slice(0, 20);
const contextHash = (context: SellerClaimContext): string => hash(JSON.stringify(Object.entries(context).sort(([a], [b]) => a.localeCompare(b))));

function defaultKv(): Kv | null {
  try {
    return storageMode() === "upstash" ? getKv() : null;
  } catch {
    return null;
  }
}

async function readCache(kv: Kv | null, vdp: string): Promise<CacheEntry | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(`${CACHE_PREFIX}${hash(vdp)}`);
    if (!raw) return null;
    const entry = (typeof raw === "string" ? JSON.parse(raw) : raw) as CacheEntry;
    return entry && typeof entry === "object" && typeof entry.at === "string" ? entry : null;
  } catch {
    return null;
  }
}

async function writeCache(kv: Kv | null, vdp: string, entry: CacheEntry): Promise<void> {
  if (!kv) return;
  try {
    await kv.set(`${CACHE_PREFIX}${hash(vdp)}`, JSON.stringify(entry));
  } catch {
    // A cache write must never fail the run.
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Seller-text results by car key. Every target gets an entry; a car we could not read is `not_checked` with a reason.
 */
export async function enrichSellerText(
  targets: readonly SellerTextTarget[],
  deps: SellerTextDeps = {},
): Promise<{ byKey: Map<string, SellerTextResult>; stats: SellerTextStats }> {
  const clock = deps.now ?? (() => new Date());
  const kv = deps.kv === undefined ? defaultKv() : deps.kv;
  const fetchPage = deps.fetchPage ?? fetchListingPage;
  const stats: SellerTextStats = { requested: targets.length, cacheHits: 0, pagesFetched: 0, pagesFailed: 0, servCalls: 0, noLink: 0, skippedOverCap: 0 };
  const byKey = new Map<string, SellerTextResult>();
  const startedAt = clock().getTime();
  const deadline = deps.deadlineMs ?? SELLER_ENRICH_DEADLINE_MS;
  const overDeadline = () => clock().getTime() - startedAt > deadline;

  const capped = targets.slice(0, SELLER_TEXT_MAX_CARS);
  for (const t of targets.slice(SELLER_TEXT_MAX_CARS)) {
    stats.skippedOverCap += 1;
    byKey.set(t.key, notChecked("The seller's page was read only for the top cars of this run."));
  }

  // Stage 1: page text (cache, then fetch).
  type Page = { target: SellerTextTarget; text: string; url: string };
  const pages: Page[] = [];
  await mapLimit(capped, SELLER_FETCH_CONCURRENCY, async (target) => {
    // Only a direct listing page of this car is read (sellerPageLink); every other link is "no seller page link".
    const link = sellerPageLink(target.vdp);
    if (!link.url) {
      stats.noLink += 1;
      byKey.set(target.key, notChecked(link.reason ?? "The listing feed gave no seller page link."));
      return;
    }
    const vdp = link.url;
    const cached = await readCache(kv, vdp);
    const age = cached ? clock().getTime() - Date.parse(cached.at) : Number.POSITIVE_INFINITY;
    if (cached && !cached.ok && age < SELLER_FAILURE_TTL_MS) {
      stats.cacheHits += 1;
      byKey.set(target.key, notChecked(cached.reason ?? "The seller's page could not be read.", vdp));
      return;
    }
    if (cached?.ok && age < SELLER_CACHE_TTL_MS) {
      stats.cacheHits += 1;
      if (cached.result && cached.contextHash === contextHash(target.context)) {
        byKey.set(target.key, cached.result);
        return;
      }
      if (cached.text) {
        pages.push({ target, text: cached.text, url: cached.url ?? vdp });
        return;
      }
    }
    if (overDeadline()) {
      byKey.set(target.key, notChecked("The seller's page was not read in time.", vdp));
      return;
    }
    const outcome = await fetchPage(vdp, { timeoutMs: 8_000, ...deps.pageDeps, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).catch(
      () => null,
    );
    if (!outcome || !outcome.ok) {
      stats.pagesFailed += 1;
      const reason = outcome && !outcome.ok ? outcome.reason : "The seller's page could not be reached.";
      byKey.set(target.key, notChecked(reason, vdp));
      await writeCache(kv, vdp, { at: clock().toISOString(), ok: false, reason, url: vdp, text: null, contextHash: "", result: null });
      return;
    }
    stats.pagesFetched += 1;
    const parsed = parseListingHtml(outcome.html, outcome.finalUrl || outcome.url);
    const text = parsed.llmText.replace(/\s+/g, " ").trim().slice(0, SELLER_TEXT_CHARS);
    if (!text) {
      byKey.set(target.key, { state: "unknown", reason: "The seller's page had no readable text.", url: vdp, text: null, claims: [], droppedClaims: 0, checkedAt: clock().toISOString() });
      return;
    }
    pages.push({ target, text, url: outcome.finalUrl || outcome.url || vdp });
    await writeCache(kv, vdp, { at: clock().toISOString(), ok: true, reason: null, url: vdp, text, contextHash: "", result: null });
  });

  // Stage 2: one batched model read per CLAIMS_BATCH cars.
  if (pages.length > 0) {
    if (!deps.servKey) {
      for (const p of pages) byKey.set(p.target.key, notChecked("The seller's words were not interpreted (no model key).", p.url));
    } else {
      const batches: Page[][] = [];
      for (let i = 0; i < pages.length; i += CLAIMS_BATCH) batches.push(pages.slice(i, i + CLAIMS_BATCH));
      await Promise.all(
        batches.map(async (batch) => {
          if (overDeadline()) {
            for (const p of batch) byKey.set(p.target.key, notChecked("The seller's words were not interpreted in time.", p.url));
            return;
          }
          stats.servCalls += 1;
          const user = JSON.stringify({
            cars: batch.map((p) => ({ key: p.target.key, data: p.target.context, text: p.text })),
          });
          const res = await runServ(
            "listing_claims",
            { user },
            { fetch: deps.servFetch ?? deps.fetch, apiKey: deps.servKey!, baseUrl: deps.servBaseUrl, model: deps.servModel },
          ).catch(() => null);
          let parsed: Array<{ key?: unknown; claims?: unknown }> | null = null;
          if (res?.ok) {
            try {
              const json = JSON.parse(res.text) as { cars?: unknown };
              if (Array.isArray(json.cars)) parsed = json.cars as Array<{ key?: unknown; claims?: unknown }>;
            } catch {
              parsed = null;
            }
          }
          for (const p of batch) {
            if (!parsed) {
              byKey.set(p.target.key, notChecked("The seller's words could not be interpreted.", p.url));
              continue;
            }
            const row = parsed.find((c) => c.key === p.target.key);
            const { claims, dropped } = groundSellerClaims(row?.claims, p.text, p.target.context);
            const result: SellerTextResult = {
              state: "known",
              reason: claims.length === 0 ? "The seller's page said nothing about the car's history or condition." : null,
              url: p.url,
              text: p.text,
              claims,
              droppedClaims: dropped,
              checkedAt: clock().toISOString(),
            };
            byKey.set(p.target.key, result);
            const vdp = typeof p.target.vdp === "string" ? p.target.vdp.trim() : "";
            if (vdp) {
              await writeCache(kv, vdp, {
                at: clock().toISOString(),
                ok: true,
                reason: null,
                url: p.url,
                text: p.text,
                contextHash: contextHash(p.target.context),
                result,
              });
            }
          }
        }),
      );
    }
  }

  for (const t of capped) if (!byKey.has(t.key)) byKey.set(t.key, notChecked("The seller's page was not read.", t.vdp ?? null));
  stats.interpreted = [...byKey.values()].filter((r) => r.state === "known").length;
  stats.unreadReasons = [
    ...new Set(
      [...byKey.values()]
        .filter((r) => r.state !== "known" && r.reason)
        .map((r) => r.reason!.trim()),
    ),
  ].slice(0, 3);
  const counts = new Map<string, number>();
  for (const r of byKey.values()) if (r.state !== "known" && r.reason) counts.set(r.reason.trim(), (counts.get(r.reason.trim()) ?? 0) + 1);
  if (counts.size) stats.unreadCounts = [...counts].map(([reason, count]) => ({ reason, count }));
  return { byKey, stats };
}

/**
 * The title brand to carry on a car: the quote of a title-status claim the model marked as a risk. Seller-stated
 * and quoted; null when the seller said nothing risky about the title. Never derived from a keyword match.
 */
export function brandedTitleFromClaims(result: SellerTextResult | null | undefined): string | null {
  const claim = result?.claims.find((c) => c.kind === "title_status" && c.concern);
  return claim ? claim.quote : null;
}

export type SellerTextEnricher = (targets: readonly SellerTextTarget[]) => Promise<{ byKey: Map<string, SellerTextResult>; stats: SellerTextStats }>;

/**
 * The enricher production runs use: real page fetches, the run's own SERV key, KV cache when the app is on
 * Upstash. Runs that must not touch the network (tests, offline eval) pass `null` instead.
 */
export function productionSellerTextEnricher(input: {
  servKey: string | null | undefined;
  servBaseUrl?: string;
  servFetch?: typeof fetch;
  deadlineMs?: number;
}): SellerTextEnricher {
  return (targets) => {
    // Kill switch (also set for the unit tests, which must never reach the network).
    if (process.env.CAR_DOSSIER_SELLER_TEXT === "off") {
      const byKey = new Map(targets.map((t) => [t.key, notChecked("Reading the seller's page is switched off.")] as const));
      return Promise.resolve({
        byKey,
        stats: { requested: targets.length, cacheHits: 0, pagesFetched: 0, pagesFailed: 0, servCalls: 0, noLink: 0, skippedOverCap: 0 },
      });
    }
    return enrichSellerText(targets, {
      servKey: input.servKey ?? null,
      servBaseUrl: input.servBaseUrl,
      servFetch: input.servFetch,
      deadlineMs: input.deadlineMs,
    });
  };
}

/**
 * Read the seller's words for ONE car whose text is already in hand (Check: the page or paste the shopper gave).
 * Same model step and same grounding as the shortlist path; no page fetch. Never throws: a failed read is "not checked".
 */
export async function interpretSellerText(
  input: { key: string; text: string | null | undefined; url?: string | null; context: SellerClaimContext },
  deps: Pick<SellerTextDeps, "servKey" | "servBaseUrl" | "servModel" | "servFetch" | "fetch" | "now">,
): Promise<SellerTextResult> {
  const url = input.url ?? null;
  if (process.env.CAR_DOSSIER_SELLER_TEXT === "off") return notChecked("Reading the seller's words is switched off.", url);
  const text = (input.text ?? "").replace(/\s+/g, " ").trim().slice(0, SELLER_TEXT_CHARS);
  if (!text) return notChecked("There was no listing text to read.", url);
  if (!deps.servKey) return notChecked("The seller's words were not interpreted (no model key).", url);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const res = await runServ(
    "listing_claims",
    { user: JSON.stringify({ cars: [{ key: input.key, data: input.context, text }] }) },
    { fetch: deps.servFetch ?? deps.fetch, apiKey: deps.servKey, baseUrl: deps.servBaseUrl, model: deps.servModel },
  ).catch(() => null);
  if (!res?.ok) return notChecked("The seller's words could not be interpreted.", url);
  try {
    const json = JSON.parse(res.text) as { cars?: Array<{ key?: unknown; claims?: unknown }> };
    // Joined by key; the only row is taken without a key match only when exactly one car was sent and one came back.
    const row = Array.isArray(json.cars) ? json.cars.find((c) => c.key === input.key) ?? (json.cars.length === 1 ? json.cars[0] : undefined) : undefined;
    const { claims, dropped } = groundSellerClaims(row?.claims, text, input.context);
    return {
      state: "known",
      reason: claims.length === 0 ? "The listing text said nothing about the car's history or condition." : null,
      url,
      text,
      claims,
      droppedClaims: dropped,
      checkedAt: now,
    };
  } catch {
    return notChecked("The seller's words could not be interpreted.", url);
  }
}
