/**
 * Decide graph v4 extras: the graph's own ranking of every car it was given (with a short reason per car) and,
 * for a flip, the example offer it proposes with its reasoning. v3 replies carry neither, so both are optional.
 *
 * Contract (docs/graphs/decide-graph-v4.md). Compact form, after v3's four lines:
 *
 *   Rank 1: car_2 — why it leads
 *   Rank 2: car_4 — why it is second
 *   Offer: 14250 — why this opening offer       (or "Offer: none — why")
 *
 * The console may also design a JSON reply; arrays under a ranking-like key and an offer-like field are read.
 * Nothing is inferred and nothing is fixed up: a ranking that names a car not in the input is rejected whole,
 * and an offer outside the hard bounds is rejected (the caller then uses its own example offer and says so).
 */
import { tryExtractServJson } from "./serv-json";
import { limitBuyerText } from "./buyer-text";

export type GraphRankEntry = { key: string; rank: number; reason: string | null };
export type GraphRanking =
  | { ok: true; entries: GraphRankEntry[] }
  | { ok: false; reason: string };

export type GraphOfferRaw = { usd: number | null; reason: string | null; declined: boolean };
export type GraphOffer =
  | { ok: true; usd: number; reason: string | null }
  | { ok: false; reason: string };

const RANK_LINE = /^[\s>*#_\-]*rank(?:ed)?\s*#?\s*(\d{1,2})\s*[:.)\-–—]\s*([A-Za-z0-9_]+)\s*(?:[—–\-:]\s*(.*))?$/i;
const OFFER_LINE = /^[\s>*#_\-]*(?:suggested\s+|example\s+)?offer(?:\s*price)?\s*[:=]\s*(.+)$/im;

/** Lines that belong to the v4 extras; the v3 reader skips them when it builds the reason paragraph. */
export function isV4ExtraLine(line: string): boolean {
  return RANK_LINE.test(line) || /^[\s>*#_\-]*(?:suggested\s+|example\s+)?offer(?:\s*price)?\s*[:=]/i.test(line) || /^[\s>*#_\-]*rank(?:ing)?\s*:?\s*$/i.test(line);
}

function dollars(text: string): number | null {
  const m = text.replace(/,/g, "").match(/\$?\s*(\d{3,7}(?:\.\d+)?)\s*(k)?\b/i);
  if (!m) return null;
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function clean(text: string | null | undefined): string | null {
  const t = (text ?? "").replace(/\s+/g, " ").replace(/^[\s—–\-:]+/, "").trim();
  return t ? t : null;
}

type RawRank = { id: string; rank: number; reason: string | null };

function rankFromLines(text: string): RawRank[] {
  const out: RawRank[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(RANK_LINE);
    if (m) out.push({ rank: Number(m[1]), id: m[2]!, reason: clean(m[3]) });
  }
  return out;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
}

function rankFromJson(payload: unknown): RawRank[] {
  if (!payload || typeof payload !== "object") return [];
  const stack: Array<[string, unknown]> = Object.entries(payload as Record<string, unknown>);
  while (stack.length) {
    const [key, value] = stack.shift()!;
    if (Array.isArray(value) && /rank|alternative|ordering|order/i.test(key)) {
      const out: RawRank[] = [];
      value.forEach((item, index) => {
        if (typeof item === "string") {
          out.push({ id: item.trim(), rank: index + 1, reason: null });
          return;
        }
        if (!item || typeof item !== "object") return;
        const row = item as Record<string, unknown>;
        const id = str(row.key ?? row.slot ?? row.car ?? row.car_key ?? row.carKey ?? row.id ?? row.pick);
        if (!id) return;
        const rank = Number(row.rank ?? row.position ?? index + 1);
        out.push({ id, rank: Number.isFinite(rank) ? rank : index + 1, reason: clean(str(row.reason ?? row.why ?? row.note ?? row.rationale)) });
      });
      if (out.length) return out;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const entry of Object.entries(value as Record<string, unknown>)) stack.push(entry);
    }
  }
  return [];
}

/** Raw offer from the reply (no bounds applied). null when the reply has no offer at all. */
export function readGraphOffer(text: string | null | undefined): GraphOfferRaw | null {
  if (!text?.trim()) return null;
  const json = tryExtractServJson(text);
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const flat: Array<[string, unknown]> = [];
    const walk = (v: unknown, path: string) => {
      if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, path ? `${path}.${k}` : k);
      else flat.push([path.toLowerCase(), v]);
    };
    walk(json, "");
    const amount = flat.find(([k]) => /offer/.test(k) && !/reason|why|rationale|note/.test(k));
    if (amount) {
      const reasonEntry = flat.find(([k]) => /offer/.test(k) && /reason|why|rationale|note/.test(k));
      const reason = clean(str(reasonEntry?.[1]));
      if (amount[1] == null || (typeof amount[1] === "string" && /^none$/i.test(amount[1].trim()))) return { usd: null, reason, declined: true };
      const usd = typeof amount[1] === "number" ? Math.round(amount[1]) : dollars(String(amount[1]));
      return { usd, reason, declined: false };
    }
  }
  const m = text.match(OFFER_LINE);
  if (!m) return null;
  const body = m[1]!.trim();
  const [head, ...rest] = body.split(/\s+[—–]\s+|\s+-\s+|:\s+/);
  const reason = clean(rest.join(" — ")) ?? null;
  if (/^none\b|^no offer\b|^n\/a\b/i.test(head!.trim())) return { usd: null, reason, declined: true };
  return { usd: dollars(head!), reason, declined: false };
}

/**
 * The graph's ranking mapped to car keys. Every id must be a slot or key from the input; one unknown id rejects
 * the whole ranking (never guessed). Duplicates keep their first place. Reasons have slots and VINs replaced by
 * the car's label, as every other shopper-facing graph sentence.
 */
export function readGraphRanking(input: {
  text: string | null | undefined;
  slotToKey: ReadonlyMap<string, string>;
  permittedKeys: readonly string[];
  labelByKey?: ReadonlyMap<string, string>;
}): GraphRanking | null {
  if (!input.text?.trim()) return null;
  const json = tryExtractServJson(input.text);
  const raw = json ? rankFromJson(json) : [];
  const rows = raw.length ? raw : rankFromLines(input.text);
  if (!rows.length) return null;
  const permitted = new Map(input.permittedKeys.map((k) => [k.toUpperCase(), k] as const));
  const toKey = (id: string): string | null => {
    const slot = input.slotToKey.get(id.toLowerCase());
    if (slot) return slot;
    return permitted.get(id.toUpperCase()) ?? null;
  };
  const label = (text: string | null): string | null => {
    if (!text) return null;
    const named = text
      .replace(/\bcar_[1-9]\b/gi, (s) => {
        const k = input.slotToKey.get(s.toLowerCase());
        return k ? input.labelByKey?.get(k) ?? input.labelByKey?.get(k.toUpperCase()) ?? "this car" : s;
      })
      .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, (vin) => input.labelByKey?.get(vin.toUpperCase()) ?? "this car");
    return limitBuyerText(named);
  };
  const seen = new Set<string>();
  const entries: GraphRankEntry[] = [];
  for (const row of [...rows].sort((a, b) => a.rank - b.rank)) {
    const key = toKey(row.id);
    if (!key) return { ok: false, reason: `the graph ranked "${row.id}", which is not one of the cars it was given` };
    if (seen.has(key.toUpperCase())) continue;
    seen.add(key.toUpperCase());
    entries.push({ key, rank: entries.length + 1, reason: label(row.reason) });
  }
  return { ok: true, entries };
}

/** Lowest offer we publish as a plausible opening, as a share of the ask (an offer under it reads as a typo). */
export const OFFER_FLOOR_SHARE_OF_ASK = 0.5;

/**
 * Hard bounds on the graph's offer: a whole-dollar amount above zero, not above the asking price, not above the
 * buyer's maximum price, and not under half the ask. Outside them the offer is rejected, never clamped.
 */
export function validateGraphOffer(raw: GraphOfferRaw | null, bounds: { askUsd: number | null; maxBuyUsd: number | null }): GraphOffer {
  if (!raw) return { ok: false, reason: "the graph proposed no offer" };
  if (raw.declined || raw.usd == null) return { ok: false, reason: raw.declined ? "the graph declined to name an offer" : "the graph's offer was not a number" };
  const usd = raw.usd;
  if (!(usd > 0)) return { ok: false, reason: "the graph's offer was not a positive amount" };
  const ask = bounds.askUsd != null && Number.isFinite(bounds.askUsd) && bounds.askUsd > 0 ? bounds.askUsd : null;
  if (ask != null && usd > ask) return { ok: false, reason: "the graph's offer was above the asking price" };
  if (bounds.maxBuyUsd != null && Number.isFinite(bounds.maxBuyUsd) && bounds.maxBuyUsd > 0 && usd > bounds.maxBuyUsd) {
    return { ok: false, reason: "the graph's offer was above the buyer's maximum price" };
  }
  if (ask != null && usd < ask * OFFER_FLOOR_SHARE_OF_ASK) return { ok: false, reason: "the graph's offer was under half the asking price" };
  return { ok: true, usd: Math.round(usd), reason: raw.reason };
}
