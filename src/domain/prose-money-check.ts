/**
 * Dollar figures in model prose, checked against the figures our software computed (live Flip 14, redesigned after
 * live Flip 16 and 17).
 *
 * The first design attached a label to each figure by proximity ("$N <label>" or "<label> $N") and compared the
 * figure with that label's value. Free prose does not keep labels next to their numbers: "asking price of $14495 …
 * but profit … unknown" (Flip 16) and "trails the target despite a $1725 high estimate" (Flip 17) were both flagged
 * although every figure was copied correctly. A label guessed from word distance cannot be made reliable.
 *
 * The check now asks one question that needs no parsing of meaning: is this dollar figure one of the figures our
 * software gave the model? Every computed figure of every car in the review (ask, resale low/mid/high, profit
 * low/mid/high, max buy price, profit target, tax, fees, repairs, all-in, the offer options), plus run-level figures
 * (budget), is a known value. A quoted figure that equals none of them, within the rounding the text itself shows
 * ("$3.9k", "$1,600"), is a number the model did not get from us: invented or calculated (the contract says copy,
 * never calculate). That is reported next to the text. A correctly copied figure under the wrong word is no longer
 * flagged; it is a wording issue, not an invented number, and the cards show every figure with its own label.
 * Prose is never rewritten.
 */

export type MoneyMeaning = "ask" | "max_buy" | "resale" | "profit" | "target" | "sales_tax" | "fees" | "repairs" | "all_in" | "offer";

/** The computed figures of one car, by meaning (a meaning may hold several values, e.g. low / mid / high). */
export type MoneyFacts = {
  key: string;
  car: string;
  values: Partial<Record<MoneyMeaning, ReadonlyArray<number | null | undefined>>>;
};

export type MoneyMismatch = {
  amountUsd: number;
  /** The words around the figure, quoted for the reader. */
  said: string;
  /** The car the text is about, when known. */
  car: string | null;
};

type Amount = { usd: number; start: number; end: number; unit: number };

/** Dollar figures and the rounding they are written with ("$3.9k" → unit 100, "$1,600" → unit 100, "$1,563" → 1). */
function amountsIn(text: string): Amount[] {
  const out: Amount[] = [];
  const re = /([-−–]\s?)?\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(\s?k\b)?/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const whole = m[2]!.replace(/,/g, "");
    const decimals = m[3] ?? "";
    const k = Boolean(m[4]);
    let n = Number(`${whole}${decimals ? `.${decimals}` : ""}`) * (k ? 1000 : 1);
    const before = text.slice(Math.max(0, m.index - 1), m.index);
    if (m[1] && !/\d|\$/.test(before)) n = -n;
    let unit = k ? 1000 / 10 ** decimals.length : 1;
    if (!k) {
      const abs = Math.round(Math.abs(n));
      unit = abs >= 1000 && abs % 1000 === 0 ? 1000 : abs >= 100 && abs % 100 === 0 ? 100 : 1;
    }
    out.push({ usd: Math.round(n), start: m.index, end: m.index + m[0].length, unit });
  }
  return out;
}

const nums = (v: ReadonlyArray<number | null | undefined> | undefined) => (v ?? []).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).map(Math.round);

/** Within the rounding the text shows: exact (±1) for a precise figure, half a unit for a round one. */
const matches = (a: Amount, v: number) => Math.abs(a.usd - v) <= Math.max(1, a.unit / 2);

/**
 * Every dollar figure in `text` that equals none of the computed figures of any car in `facts` (nor `extra`, run-level
 * figures such as the budget). `subjectKey` names the car the text is about, for the note.
 */
export function checkProseMoney(
  text: string | null | undefined,
  facts: readonly MoneyFacts[],
  subjectKey?: string | null,
  extra: ReadonlyArray<number | null | undefined> = [],
): MoneyMismatch[] {
  const t = String(text ?? "");
  if (!t.includes("$") || !facts.length) return [];
  const known = [...facts.flatMap((f) => Object.values(f.values).flatMap((v) => nums(v))), ...nums(extra)];
  const subject = facts.find((f) => f.key.toUpperCase() === String(subjectKey ?? "").toUpperCase()) ?? null;
  return amountsIn(t)
    .filter((a) => !known.some((v) => matches(a, v)))
    .map((a) => ({
      amountUsd: a.usd,
      said: t.slice(Math.max(0, a.start - 40), Math.min(t.length, a.end + 40)).replace(/\s+/g, " ").trim(),
      car: subject?.car ?? null,
    }));
}

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;

/** One plain line per figure that matches nothing we computed: shown next to the text, never instead of it. */
export function moneyMismatchLine(where: string, m: MoneyMismatch): string {
  return `Number check (${where}): the text quotes ${usd(m.amountUsd)} ("…${m.said}…"), which is not any figure our software computed for the cars in this review.`;
}
