/**
 * Dollar figures in model prose, checked against the figures our software computed (live Flip 14).
 *
 * The review graph wrote "Its $9,999 ask is below its $14,600 fair value": in the Resale contract fair_value is the
 * maximum buy price for the profit target ($11,261 for that car), and $14,600 was the middle resale estimate. Prose
 * is never rewritten. Each "$N <label>" (or "<label> $N") whose label names one of the computed figures is compared
 * with that figure; a number that matches no car's figure of that meaning is a mismatch, journaled and shown next to
 * the text with both numbers. A figure whose meaning the words do not name is not judged (never guessed).
 */

export type MoneyMeaning = "ask" | "max_buy" | "resale" | "profit" | "target" | "sales_tax" | "fees" | "repairs" | "all_in";

/** The computed figures of one car, by meaning (a meaning may hold several values, e.g. low / mid / high). */
export type MoneyFacts = {
  key: string;
  car: string;
  values: Partial<Record<MoneyMeaning, ReadonlyArray<number | null | undefined>>>;
};

export type MoneyMismatch = {
  amountUsd: number;
  meaning: MoneyMeaning;
  /** The words in the prose that name the meaning. */
  said: string;
  /** The subject car's computed figure(s) for that meaning. */
  computed: number[];
  car: string | null;
  /** Another computed figure the amount does equal, when one does (e.g. the middle resale estimate). */
  equals: { meaning: MoneyMeaning; car: string } | null;
};

export const MONEY_MEANING_LABEL: Record<MoneyMeaning, string> = {
  ask: "asking price",
  max_buy: "maximum buy price for the profit target",
  resale: "resale estimate",
  profit: "expected profit after costs",
  target: "profit target",
  sales_tax: "sales tax",
  fees: "title and fees",
  repairs: "repair estimate",
  all_in: "all-in cost",
};

// Longest phrases first: a phrase inside a longer one ("profit target" inside "maximum buy price for your profit
// target") is consumed by the longer one.
const LABELS: Array<{ meaning: MoneyMeaning; re: RegExp }> = [
  { meaning: "max_buy", re: /\b(?:maximum|max\.?|highest)\s+(?:buy(?:ing)?|purchase)\s+price(?:\s+(?:for|that still (?:reaches|clears))\s+(?:your|the|its|the reseller's)\s+(?:\$[\d,]+\s+)?profit\s+target(?:\s+at the middle estimate)?)?/gi },
  { meaning: "max_buy", re: /\bfair[\s_]value\b/gi },
  { meaning: "max_buy", re: /\bmost (?:you|a reseller|the reseller) (?:can|could) pay\b/gi },
  { meaning: "target", re: /\bprofit\s+target\b/gi },
  { meaning: "target", re: /\btarget\b/gi },
  { meaning: "all_in", re: /\ball[\s-]in(?:\s+cost)?\b/gi },
  { meaning: "resale", re: /\b(?:estimated\s+|expected\s+)?(?:resale|market)\s+(?:value|estimate|price)\b/gi },
  { meaning: "resale", re: /\bresells?\s+(?:for|at)\b/gi },
  { meaning: "profit", re: /\bprofits?\b/gi },
  { meaning: "profit", re: /\bmargin\b/gi },
  { meaning: "sales_tax", re: /\bsales\s+tax\b/gi },
  { meaning: "fees", re: /\btitle(?:\s+and|\s*\/)\s*fees\b/gi },
  { meaning: "repairs", re: /\b(?:repairs?|reconditioning)(?:\s+estimate)?\b/gi },
  { meaning: "ask", re: /\basking\s+price\b/gi },
  { meaning: "ask", re: /\b(?:ask|asks|listed\s+(?:at|for))\b/gi },
];

type Label = { meaning: MoneyMeaning; start: number; end: number; text: string };
type Amount = { usd: number; start: number; end: number };

function labelsIn(text: string): Label[] {
  const out: Label[] = [];
  for (const { meaning, re } of LABELS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      if (out.some((l) => start < l.end && end > l.start)) continue;
      out.push({ meaning, start, end, text: m[0] });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function amountsIn(text: string): Amount[] {
  const out: Amount[] = [];
  const re = /([-−–]\s?)?\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(k\b)?/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let n = Number(m[2]!.replace(/,/g, "")) * (m[3] ? 1000 : 1);
    // A leading minus sign right before the dollar sign (not a dash between two numbers: "$1–$2").
    const before = text.slice(Math.max(0, m.index - 1), m.index);
    if (m[1] && !/\d|\$/.test(before)) n = -n;
    out.push({ usd: n, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

const CLAUSE_END = /[.;:!?()\n]/;
const MAX_GAP = 40;

/**
 * The label that names an amount: the nearest one in the same clause, after it or right before it. A label that
 * sits closer before the figure wins over a farther one after it (live Flip 16: "at an asking price of $14495 and a
 * distance of 18 miles, but profit, history and title are unknown" named the ask, not a profit).
 */
function meaningOf(text: string, amounts: Amount[], i: number, labels: Label[]): Label | null {
  const a = amounts[i]!;
  const next = amounts[i + 1];
  const prev = amounts[i - 1];
  const before = [...labels].reverse().find((l) => l.end <= a.start && a.start - l.end <= MAX_GAP && (!prev || l.end > prev.end) && !CLAUSE_END.test(text.slice(l.end, a.start)));
  const after = labels.find((l) => l.start >= a.end && l.start - a.end <= MAX_GAP && (!next || l.start < next.start) && !CLAUSE_END.test(text.slice(a.end, l.start)));
  if (after && before && a.start - before.end < after.start - a.end) return before;
  if (after) return after;
  // "$2,041 to $3,051 profit", "$2570 low-case and $3519 midpoint profit": the first of a pair takes the second's label.
  if (next && /^\s*(?:and|to|or|-|–|—)\s*$/i.test(text.slice(a.end, next.start).replace(/\b(?:low|high|mid(?:dle|point)?)(?:[\s-]case)?\b/gi, "").replace(/\s+/g, " "))) {
    const shared = meaningOf(text, amounts, i + 1, labels);
    if (shared) return shared;
  }
  return before ?? null;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const nums = (v: ReadonlyArray<number | null | undefined> | undefined) => (v ?? []).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).map(Math.round);

/**
 * Every dollar figure in `text` whose words name a computed figure, checked against `facts`. `subject` is the car the
 * text is about (its figures are quoted in the note); a figure that equals the same meaning of ANY listed car passes,
 * so a sentence comparing two cars is never flagged for naming the other car's number.
 */
export function checkProseMoney(text: string | null | undefined, facts: readonly MoneyFacts[], subjectKey?: string | null): MoneyMismatch[] {
  const t = String(text ?? "");
  if (!t.includes("$") || !facts.length) return [];
  const labels = labelsIn(t);
  const amounts = amountsIn(t);
  const subject = facts.find((f) => f.key.toUpperCase() === String(subjectKey ?? "").toUpperCase()) ?? null;
  const out: MoneyMismatch[] = [];
  amounts.forEach((a, i) => {
    const label = meaningOf(t, amounts, i, labels);
    if (!label) return;
    const meaning = label.meaning;
    const known = facts.flatMap((f) => nums(f.values[meaning]));
    if (!known.length) return;
    if (known.some((v) => near(v, a.usd))) return;
    let equals: MoneyMismatch["equals"] = null;
    for (const f of subject ? [subject, ...facts.filter((x) => x !== subject)] : facts) {
      const hit = (Object.keys(f.values) as MoneyMeaning[]).find((m) => m !== meaning && nums(f.values[m]).some((v) => near(v, a.usd)));
      if (hit) {
        equals = { meaning: hit, car: f.car };
        break;
      }
    }
    out.push({ amountUsd: a.usd, meaning, said: label.text, computed: subject ? nums(subject.values[meaning]) : [], car: subject?.car ?? null, equals });
  });
  return out;
}

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;

/** One plain line per mismatch, with both numbers: shown next to the text, never instead of it. */
export function moneyMismatchLine(where: string, m: MoneyMismatch): string {
  const label = MONEY_MEANING_LABEL[m.meaning];
  const ours = m.computed.length
    ? `our computed ${label}${m.car ? ` for the ${m.car}` : ""} is ${m.computed.map(usd).join(" / ")}`
    : `no car in this review has a computed ${label} of that amount`;
  const other = m.equals ? ` (${usd(m.amountUsd)} is the ${MONEY_MEANING_LABEL[m.equals.meaning]} of the ${m.equals.car})` : "";
  return `Number check (${where}): the text gives ${usd(m.amountUsd)} as the ${label} ("${m.said}"); ${ours}${other}.`;
}
