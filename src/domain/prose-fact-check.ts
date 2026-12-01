/**
 * Model prose against the facts code verified for the same car (live Find 21).
 *
 * The search loop writes a note per car while it searches, before the evidence stage. Its Camry note said
 * "Title/accident history remains unknown", "FuelEconomy.gov no match" and "proposed offer is conditional rather than
 * proven fair value" while the car's own records showed one reported accident, one owner and a $15,280 fair value from
 * 10 similar listings. The prose is still shown, as the model's words. Where it says a fact is unknown that a source
 * gave us, the card says so beside it, like the number check does for dollar figures. Nothing here changes a decision.
 */

export type VerifiedCarFacts = {
  /** Reported accidents from the vehicle history, when the history gave a count. */
  accidentCount?: number | null;
  ownerCount?: number | null;
  /** The price comparison's value for this car and how many similar listings it used. */
  fairValueUsd?: number | null;
  compCount?: number | null;
  /** FuelEconomy.gov's answer for this car, when it matched (e.g. "46 mpg combined"). */
  fuelEconomy?: string | null;
};

const UNKNOWN = String.raw`(?:unknown|unverified|unavailable|not (?:known|available|verified|reported|established)|no data|missing)`;
const near = (subject: string) =>
  new RegExp(String.raw`\b(?:${subject})\b[^.;]{0,40}\b${UNKNOWN}\b|\b${UNKNOWN}\b[^.;]{0,20}\b(?:${subject})\b`, "i");

const ACCIDENT = near(String.raw`accidents?|accident history|title\/accident history|accident\/title history`);
const OWNERS = near(String.raw`owners?|ownership|owner history`);
const FAIR_VALUE = new RegExp(
  String.raw`\b(?:fair value|valuation|market value)\b[^.;]{0,40}\b(?:${UNKNOWN}|not proven)\b|\brather than (?:a )?(?:proven )?fair value\b|\bno (?:reliable |usable )?fair value\b|\bfair value (?:is|was) not\b`,
  "i",
);
const FUEL = new RegExp(
  String.raw`\b(?:fuel ?economy(?:\.gov)?|mpg)\b[^.;]{0,30}\b(?:no match|${UNKNOWN})\b|\bno match\b[^.;]{0,20}\bmpg\b`,
  "i",
);

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Each place the prose calls a verified fact unknown, as one plain line naming the fact and its source. */
export function proseFactConflicts(text: string | null | undefined, facts: VerifiedCarFacts): string[] {
  const prose = text?.trim() ?? "";
  if (!prose) return [];
  const out: string[] = [];
  if (facts.accidentCount != null && ACCIDENT.test(prose)) {
    out.push(
      `It calls the accident history unknown; the vehicle history reports ${plural(facts.accidentCount, "accident", "accidents")}.`,
    );
  }
  if (facts.ownerCount != null && OWNERS.test(prose)) {
    out.push(`It calls the ownership unknown; the vehicle history lists ${plural(facts.ownerCount, "owner", "owners")}.`);
  }
  if (facts.fairValueUsd != null && FAIR_VALUE.test(prose)) {
    out.push(
      `It says there is no fair value; the price comparison found ${usd(facts.fairValueUsd)}${
        facts.compCount != null ? ` from ${plural(facts.compCount, "similar listing", "similar listings")}` : ""
      }.`,
    );
  }
  if (facts.fuelEconomy && FUEL.test(prose)) {
    out.push(`It says fuel economy is unknown; FuelEconomy.gov gives ${facts.fuelEconomy}.`);
  }
  return out;
}
