/**
 * Decide graph v4 extras: the graph's own ranking of every car it was given (with a short reason per car) and,
 * for a flip, the example offer it proposes with its reasoning. v3 replies carry neither, so both are optional.
 *
 * Contract (docs/graphs/decide-graph-v4.md). The console's decision nodes choose among a small fixed set of
 * options, so the graph ranks only its top three (the pick, then a second and a third slot) and picks the offer
 * from fixed steps under the ask. Compact form, after v3's four lines:
 *
 *   Second: car_4 — why it is second           (or "Second: none")
 *   Third: car_1 — why it is third             (or "Third: none")
 *   Offer: 5% under — why this opening offer   (asking price | 3% | 5% | 8% | 12% under | none)
 *
 * "Rank n: <slot> — reason" lines and a whole-dollar "Offer: 14250" are read too.
 * The console may also design a JSON reply; arrays under a ranking-like key and an offer-like field are read.
 * Nothing is inferred and nothing is fixed up: a ranking that names a car not in the input is rejected whole,
 * and an offer outside the hard bounds is rejected (the caller then uses its own example offer and says so).
 */
import { nameGraphSlots } from "./graph-slot-names";
import { tryExtractServJson } from "./serv-json";
import { limitBuyerText } from "./buyer-text";

export type GraphRankEntry = { key: string; rank: number; reason: string | null };
export type GraphRanking =
  | { ok: true; entries: GraphRankEntry[] }
  | { ok: false; reason: string };

export type GraphOfferRaw = {
  usd: number | null;
  reason: string | null;
  declined: boolean;
  /** The chosen step under the ask (0 = the asking price), when the graph answered with a step. */
  percentUnder?: number | null;
  /** What the graph wrote when it is neither an offer option nor a dollar amount (shown, never guessed). */
  unreadable?: string | null;
};

/** The offer steps the graph may choose from (percent under the asking price). */
export const OFFER_STEPS_PERCENT_UNDER: readonly number[] = [0, 3, 5, 8, 12];
export type GraphOffer =
  | { ok: true; usd: number; reason: string | null }
  /** `retry`: the graph's own output was unusable or contradicted itself, so it is asked once more (not a choice to decline). */
  | { ok: false; reason: string; retry?: boolean };

const RANK_LINE = /^[\s>*#_\-]*rank(?:ed)?\s*#?\s*(\d{1,2})\s*[:.)\-–—]\s*([A-Za-z0-9_]+)\s*(?:[—–\-:]\s*(.*))?$/i;
const PLACE_LINE = /^[\s>*#_\-]*(second|third|runner[\s-]?up)(?:[\s-]*best)?(?:\s*(?:car|choice|pick))?\s*[:=]\s*([A-Za-z0-9_]+)\s*(?:[—–\-:]\s*(.*))?$/i;
const OFFER_LINE = /^[\s>*#_\-]*(?:suggested\s+|example\s+)?offer(?:\s*price)?\s*[:=]\s*(.+)$/im;

/** Lines that belong to the v4 extras; the v3 reader skips them when it builds the reason paragraph. */
export function isV4ExtraLine(line: string): boolean {
  return RANK_LINE.test(line) || PLACE_LINE.test(line) || /^[\s>*#_\-]*(?:suggested\s+|example\s+)?offer(?:\s*price)?\s*[:=]/i.test(line) || /^[\s>*#_\-]*rank(?:ing)?\s*:?\s*$/i.test(line);
}

function dollars(text: string): number | null {
  const m = text.replace(/,/g, "").match(/\$?\s*(\d{3,7}(?:\.\d+)?)\s*(k)?\b/i);
  if (!m) return null;
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/**
 * A reason as a sentence. The graph writes "Second: car_2 — why it is second", so its reason is often the tail of
 * that sentence ("also listed as a hybrid, but…"); shown alone on a card it must start like a sentence (live Find 20).
 * Only a plain lowercase word is capitalised; "xDrive" or an id like "car_1" is left as written.
 */
function clean(text: string | null | undefined): string | null {
  const t = (text ?? "").replace(/\s+/g, " ").replace(/^[\s—–\-:]+/, "").trim();
  if (!t) return null;
  return /^[a-z]+(?=[\s,;:.!?'’]|$)/.test(t) ? t[0]!.toUpperCase() + t.slice(1) : t;
}

type RawRank = { id: string; rank: number; reason: string | null };

const NONE_ID = /^(none|n\/a|null|no)$/i;

function rankFromLines(text: string): RawRank[] {
  const out: RawRank[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(RANK_LINE);
    if (m) {
      if (!NONE_ID.test(m[2]!)) out.push({ rank: Number(m[1]), id: m[2]!, reason: clean(m[3]) });
      continue;
    }
    const p = line.match(PLACE_LINE);
    if (p && !NONE_ID.test(p[2]!)) out.push({ rank: /third/i.test(p[1]!) ? 3 : 2, id: p[2]!, reason: clean(p[3]) });
  }
  return out;
}

/** JSON fields named like second / third / runner_up holding a slot (or an object with a slot and a reason). */
function placesFromJson(payload: unknown): RawRank[] {
  if (!payload || typeof payload !== "object") return [];
  const out: RawRank[] = [];
  const visit = (value: unknown, key: string) => {
    const k = key.toLowerCase().replace(/[^a-z]/g, "");
    const place = /third/.test(k) ? 3 : /second|runnerup/.test(k) ? 2 : null;
    if (place && !/reason|why|note/.test(k)) {
      const row = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
      const id = row ? str(row.slot ?? row.key ?? row.car ?? row.id) : str(value);
      if (id && !NONE_ID.test(id)) {
        const reason = row ? str(row.reason ?? row.why) : null;
        out.push({ id, rank: place, reason: clean(reason) });
      }
      return;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) for (const [ck, cv] of Object.entries(value as Record<string, unknown>)) visit(cv, ck);
  };
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) visit(v, k);
  // A separate "second_reason" / "third_reason" field goes with its place.
  const flat = payload as Record<string, unknown>;
  for (const row of out) {
    if (row.reason) continue;
    const name = row.rank === 3 ? "third" : "second";
    const hit = Object.entries(flat).find(([k]) => k.toLowerCase().includes(name) && /reason|why/i.test(k));
    if (hit) row.reason = clean(str(hit[1]));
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

/**
 * The closed set of offers the graph may answer with: an option id (sent in the input's requirements) or the console
 * prompt's own words for the same option ("asking price", "5% under", "none"). Anything else is not an offer step;
 * there is no list of spelled-out numbers or synonyms to guess from (live Flip 14).
 */
export const GRAPH_OFFER_OPTIONS = [
  { id: "asking_price", percentUnder: 0 },
  { id: "3_percent_under", percentUnder: 3 },
  { id: "5_percent_under", percentUnder: 5 },
  { id: "8_percent_under", percentUnder: 8 },
  { id: "12_percent_under", percentUnder: 12 },
  { id: "none", percentUnder: null },
] as const;
export const GRAPH_OFFER_OPTION_IDS: readonly string[] = GRAPH_OFFER_OPTIONS.map((o) => o.id);

/** One token → its option id form: "5% under" and "5_percent_under" are the same option; "the" is dropped. */
function offerOptionId(token: string): string {
  return token
    .toLowerCase()
    .replace(/%/g, " percent ")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^the_/, "");
}

/** The option the token names, or null when it is not one of the options. */
export function graphOfferOption(token: string): (typeof GRAPH_OFFER_OPTIONS)[number] | null {
  const id = offerOptionId(token);
  return GRAPH_OFFER_OPTIONS.find((o) => o.id === id) ?? null;
}

/** "5_percent_under — reason", "asking price — reason": the option before the first separator, and the reason. */
function offerStep(raw: string): { percent: number | null; reason: string | null } | null {
  const split = raw.match(/^\s*([^—–:;]*?)\s*(?:\s[—–\-]\s+|[—–:;]\s*)(.*)$/s);
  const head = split ? split[1]! : raw;
  const option = graphOfferOption(head);
  if (!option) return null;
  return { percent: option.percentUnder, reason: clean(split?.[2] ?? null) };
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
      const pctKey = /percent|pct|step|discount/.test(amount[0]);
      if (typeof amount[1] === "number" && pctKey) return { usd: null, reason, declined: false, percentUnder: amount[1] };
      if (typeof amount[1] === "string") {
        const step = offerStep(amount[1]);
        if (step?.percent === null) return { usd: null, reason: reason ?? step.reason, declined: true };
        if (step) return { usd: null, reason: reason ?? step.reason, declined: false, percentUnder: step.percent };
      }
      const usd = typeof amount[1] === "number" ? Math.round(amount[1]) : dollars(String(amount[1]));
      return { usd, reason, declined: false };
    }
  }
  const m = text.match(OFFER_LINE);
  if (!m) return null;
  const body = m[1]!.trim();
  const step = offerStep(body);
  if (step?.percent === null) return { usd: null, reason: step.reason, declined: true };
  if (step) return { usd: null, reason: step.reason, declined: false, percentUnder: step.percent };
  const [head, ...rest] = body.split(/\s+[—–]\s+|\s+-\s+|:\s+/);
  const reason = clean(rest.join(" — ")) ?? null;
  if (/^none\b|^no offer\b|^n\/a\b/i.test(head!.trim())) return { usd: null, reason, declined: true };
  const usd = dollars(head!);
  return { usd, reason, declined: false, ...(usd == null ? { unreadable: limitBuyerText(head!.trim(), 60) } : {}) };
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
  /** The validated pick: it is rank 1 when the graph named only its second and third. */
  pickKey?: string | null;
}): GraphRanking | null {
  if (!input.text?.trim()) return null;
  const json = tryExtractServJson(input.text);
  const raw = json ? rankFromJson(json) : [];
  const places = json && !raw.length ? placesFromJson(json) : [];
  const rows = raw.length ? raw : places.length ? places : rankFromLines(input.text);
  if (!rows.length) return null;
  const permitted = new Map(input.permittedKeys.map((k) => [k.toUpperCase(), k] as const));
  const toKey = (id: string): string | null => {
    const slot = input.slotToKey.get(id.toLowerCase());
    if (slot) return slot;
    return permitted.get(id.toUpperCase()) ?? null;
  };
  const label = (text: string | null): string | null => {
    if (!text) return null;
    const named = nameGraphSlots(text, input.slotToKey, input.labelByKey ?? new Map())
      // A slot or VIN we could not name never reaches the page as an id.
      .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, "this car");
    return limitBuyerText(named);
  };
  const seen = new Set<string>();
  const entries: GraphRankEntry[] = [];
  const pick = input.pickKey ? permitted.get(input.pickKey.toUpperCase()) ?? input.pickKey : null;
  if (pick && !rows.some((r) => r.rank === 1)) {
    seen.add(pick.toUpperCase());
    entries.push({ key: pick, rank: 1, reason: null });
  }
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
export function validateGraphOffer(
  raw: GraphOfferRaw | null,
  /** `belowAsk`: the graph's action was "negotiate", so an offer at or above the ask contradicts it (arithmetic check). */
  bounds: { askUsd: number | null; maxBuyUsd: number | null; belowAsk?: boolean },
): GraphOffer {
  if (!raw) return { ok: false, reason: "the graph proposed no offer" };
  if (raw.declined) return { ok: false, reason: "the graph declined to name an offer" };
  const ask = bounds.askUsd != null && Number.isFinite(bounds.askUsd) && bounds.askUsd > 0 ? bounds.askUsd : null;
  let usd: number;
  if (raw.percentUnder != null) {
    if (!OFFER_STEPS_PERCENT_UNDER.includes(raw.percentUnder)) return { ok: false, reason: "the graph's offer step was not one of the allowed steps", retry: true };
    if (ask == null) return { ok: false, reason: "the asking price is unknown, so the offer step cannot be turned into dollars" };
    usd = Math.round(ask * (1 - raw.percentUnder / 100));
  } else if (raw.usd == null) {
    return {
      ok: false,
      reason: raw.unreadable
        ? `the graph's offer "${raw.unreadable}" is not one of the offer options (${GRAPH_OFFER_OPTION_IDS.join(", ")}) or a dollar amount`
        : "the graph's offer was not a number",
      retry: true,
    };
  } else {
    usd = raw.usd;
  }
  if (!(usd > 0)) return { ok: false, reason: "the graph's offer was not a positive amount" };
  if (ask != null && usd > ask) return { ok: false, reason: "the graph's offer was above the asking price", retry: true };
  if (bounds.belowAsk && ask != null && usd >= ask) return { ok: false, reason: "the graph's action was negotiate but its offer was not below the asking price", retry: true };
  if (bounds.maxBuyUsd != null && Number.isFinite(bounds.maxBuyUsd) && bounds.maxBuyUsd > 0 && usd > bounds.maxBuyUsd) {
    return { ok: false, reason: "the graph's offer was above the buyer's maximum price" };
  }
  if (ask != null && usd < ask * OFFER_FLOOR_SHARE_OF_ASK) return { ok: false, reason: "the graph's offer was under half the asking price" };
  return { ok: true, usd: Math.round(usd), reason: raw.reason };
}

/** Where the order of the cars came from: the graph ranks its top few; the rest stay on the shortlist unranked. */
export function rankingNoteFor(ranked: number, compared: number): string {
  if (ranked >= compared) return `The review graph ranked all ${compared} cars it compared; the page lists them in its order.`;
  const rest = compared - ranked;
  return `The review graph ranked its top ${ranked} of the ${compared} cars it compared; the other ${rest} ${rest === 1 ? "is" : "are"} on the shortlist and ${rest === 1 ? "was" : "were"} not ranked by the final review.`;
}

/** The line over a results grid: which cars the review graph ranked and which stay on the shortlist unranked. */
export function shownRankingNote(
  ranking: ReadonlyArray<{ key: string; rank: number }> | null | undefined,
  shownKeys: readonly string[],
): string | null {
  if (!ranking?.length || !shownKeys.length) return null;
  const ranked = new Set(ranking.map((e) => e.key.toUpperCase()));
  const hits = shownKeys.filter((k) => ranked.has(k.toUpperCase())).length;
  if (!hits) return null;
  if (hits >= shownKeys.length) return "The review graph ranked these cars; they are shown in its order.";
  if (hits === 1) return "The review graph chose the first car; the other cars are on the shortlist and were not ranked by the final review.";
  return `The review graph ranked its top ${hits}; the other cars are on the shortlist and were not ranked by the final review.`;
}

/** On a card the final review did not rank (it ranks only its top few of the shortlist). */
export const UNRANKED_CAR_NOTE = "On the shortlist; not ranked by the final review.";
