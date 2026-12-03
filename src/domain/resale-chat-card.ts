/**
 * Plain card lines for one car on the Resale chat result. Pure: every figure is copied from the
 * code-computed P&L row; nothing here calculates a resale value or a profit.
 */
import { formatUsd } from "./format";
import { buyerBodyLabel, listingBodyClass } from "./body-style";
import type { ResaleCandidatePnl } from "./resale-pnl";
import { comparisonOutcome, targetOutcome, type ComparisonOutcome, type TargetOutcome } from "./comparison-outcome";

/** The one computed outcome for a flip row: its comparison and whether it reaches the target. */
export type ResaleCarOutcome = { comparison: ComparisonOutcome; target: TargetOutcome };

export function resaleCarOutcome(row: Pick<ResaleCandidatePnl, "compCount" | "resaleMidUsd" | "profitLowUsd" | "profitMidUsd" | "targetProfitUsd">): ResaleCarOutcome {
  return {
    comparison: comparisonOutcome({ compCount: row.compCount, valued: row.resaleMidUsd != null }),
    target: targetOutcome({ profitLowUsd: row.profitLowUsd, profitMidUsd: row.profitMidUsd, targetProfitUsd: row.targetProfitUsd }),
  };
}

const BODY_CLASS_LABEL: Record<string, string> = {
  sedan: "Sedan",
  suv: "SUV",
  pickup: "Pickup",
  van: "Van",
  convertible: "Convertible",
  hatchback: "Hatchback",
  wagon: "Wagon",
  coupe: "Coupe",
};

export const ACTION_LABEL: Record<string, string> = {
  buy: "Buy",
  negotiate: "Negotiate",
  needs_inspection: "Inspect first",
  inspect_first: "Inspect first",
  pass: "Skip",
};

/** The verdict word for a Flip action, the same on the chat card and the run page (live Flip 17: "Fair price"). */
export function resaleActionWord(action: string | null | undefined): string | null {
  const a = (action ?? "").toLowerCase();
  if (!a) return null;
  return ACTION_LABEL[a] ?? capitalized(a.replace(/_/g, " "));
}

/**
 * The one sentence about a car's price comparison when it has no value: the comparison outcome, plus what the extra
 * same-model lookup really did for this car (it ran, failed, or was not run and why). "No similar listings were
 * found" is said only when a lookup looked; a car nobody looked up for is never shown as if the market were empty.
 */
export function comparisonSentenceWithLookup(row: Pick<ResaleCandidatePnl, "compCount" | "resaleMidUsd" | "compsLookup">): string {
  const outcome = comparisonOutcome({ compCount: row.compCount, valued: row.resaleMidUsd != null });
  const lookup = row.compsLookup ?? null;
  if (!lookup || outcome.state === "valued") return outcome.sentence;
  const n = outcome.compCount ?? 0;
  const inScan = n > 0 ? `Only ${n} similar listing${n === 1 ? "" : "s"} in the search results (3 are needed)` : "No similar listing in the search results";
  if (lookup.outcome === "not_looked_up") return `${inScan}, and no extra same-model lookup was run for this car: ${lookup.reason}.`;
  if (lookup.outcome === "failed") return `${outcome.sentence} The extra same-model lookup failed: ${lookup.reason}.`;
  const where = lookup.source === "cache" ? "saved from earlier today" : "run for this search";
  return `${outcome.sentence} An extra same-model lookup (${where}) matched ${lookup.found} listing${lookup.found === 1 ? "" : "s"}.`;
}

/** The card's profit line from one price basis; the run page uses the same sentence (live Flip 17). */
export function resaleProfitLine(
  basis: Pick<ReturnType<typeof resaleProfitBasis>, "label" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd"> | null,
  scopeLabel?: string | null,
  /** Why the value is unknown, in this car's own words (see {@link comparisonSentenceWithLookup}). */
  whyUnknown?: string | null,
): string {
  if (!basis || (basis.profitLowUsd == null && basis.profitMidUsd == null)) {
    return `Profit unknown: the resale value could not be estimated.${whyUnknown?.trim() ? ` ${whyUnknown.trim()}` : ""}`;
  }
  const m = (n: number | null | undefined) => (n != null && Number.isFinite(n) ? formatUsd(n) : "—");
  return `Profit after costs ${basis.label}${scopeLabel ? ` (${scopeLabel})` : ""}: ${m(basis.profitLowUsd)} to ${m(basis.profitHighUsd)} (mid ${m(basis.profitMidUsd)})`;
}

export type ResaleChatCardView = {
  title: string;
  /** "Pick · Inspect first" for the published pick; "Alternative" otherwise. */
  badge: string;
  /** The listing VIN, or a plain note when it was not on the listing. */
  vinLine: string;
  askLine: string;
  /** Canonical body class (Sedan, SUV…) and drivetrain. */
  bodyLine: string;
  resaleLine: string;
  /** "Similar listings used: 20" or why the resale value is unknown. */
  compsLine: string;
  /** Plain statement of whether the profit target is reached, from the profit range on this card. */
  targetLine: string;
  purchaseLine: string;
  /** The profit math's assumed discount, second and labelled (null when none). */
  assumedLine: string | null;
  /** The highest asking price that still clears the profit target (null when profit is unknown or no target). */
  maxAskLine: string | null;
  profitLine: string;
  /** One confidence per car: for the pick, the lower of the decision's and the estimate's. */
  confidence: "High" | "Medium" | "Low";
  confidenceLine: string;
  risks: string[];
  /** Public-source note for the title/registration figure, when one was used. */
  titleSourceLine: string | null;
};

/**
 * The profit range if the car is bought at `offerUsd` instead of the offer the estimate assumed: the purchase price
 * and its sales tax change, nothing else. Pure code math; the target statement uses the same outcome function.
 */
export function profitAtOffer(
  row: Pick<ResaleCandidatePnl, "askingUsd" | "salesTaxUsd" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd" | "targetProfitUsd">,
  offerUsd: number,
): { profitLowUsd: number | null; profitMidUsd: number | null; profitHighUsd: number | null; target: ReturnType<typeof targetOutcome> } {
  // The row's profit and sales tax are at the asking price (resale-pnl); only the price and its tax move.
  const base = row.askingUsd;
  const rate = row.salesTaxUsd != null && base > 0 ? row.salesTaxUsd / base : 0;
  const delta = (base - offerUsd) * (1 + rate);
  const shift = (n: number | null) => (n == null ? null : Math.round(n + delta));
  const low = shift(row.profitLowUsd);
  const mid = shift(row.profitMidUsd);
  return {
    profitLowUsd: low,
    profitMidUsd: mid,
    profitHighUsd: shift(row.profitHighUsd),
    target: targetOutcome({ profitLowUsd: low, profitMidUsd: mid, targetProfitUsd: row.targetProfitUsd }),
  };
}

/** Known high-end profit at the asking price — the same figure R_SCREEN's table sends. Null means unknown. */
export function knownAskProfitHighUsd(
  row: Pick<ResaleCandidatePnl, "askingUsd" | "salesTaxUsd" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd" | "targetProfitUsd">,
): number | null {
  const high = profitAtOffer(row, row.askingUsd).profitHighUsd;
  return high != null && Number.isFinite(high) ? high : null;
}

export type ConfirmedProfitTargetDrop = {
  key: string;
  profitHighUsd: number;
  targetUsd: number;
  line: string;
};

/**
 * Explicit hard limit from the confirmed brief: drop a car only when its known high-end profit at the ask
 * is below the target. Unknown profit is not a known miss (the graph's call stands).
 * Same arithmetic as the R_SCREEN table (`profitAtOffer` at the asking price).
 */
export function applyConfirmedProfitTargetLimit<T extends { key: string }>(
  shortlist: readonly T[],
  rowOf: (key: string) => (Pick<ResaleCandidatePnl, "askingUsd" | "salesTaxUsd" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd" | "targetProfitUsd"> & { vin?: string }) | undefined,
  targetUsd: number | null | undefined,
): { kept: T[]; dropped: ConfirmedProfitTargetDrop[] } {
  const target = targetUsd != null && Number.isFinite(targetUsd) && targetUsd > 0 ? targetUsd : null;
  if (target == null) return { kept: [...shortlist], dropped: [] };
  const kept: T[] = [];
  const dropped: ConfirmedProfitTargetDrop[] = [];
  for (const item of shortlist) {
    const row = rowOf(item.key);
    const high = row ? knownAskProfitHighUsd(row) : null;
    if (high != null && high < target) {
      dropped.push({
        key: item.key,
        profitHighUsd: high,
        targetUsd: target,
        line: `Code limit: known high-end profit at the asking price is ${formatUsd(high)}, which is below the confirmed ${formatUsd(target)} profit target.`,
      });
    } else {
      kept.push(item);
    }
  }
  return { kept, dropped };
}

export function confirmedProfitTargetMissReason(targetUsd: number, dropped: readonly ConfirmedProfitTargetDrop[]): string {
  const list = dropped.map((d) => `${d.key} (${formatUsd(d.profitHighUsd)} high at the ask)`).join("; ");
  const n = dropped.length;
  return `Nothing meets your ${formatUsd(targetUsd)} profit target. The screening named ${n} car${n === 1 ? "" : "s"}; code dropped ${n === 1 ? "it" : "each one"} because its known high-end profit at the asking price is below that target: ${list}.`;
}

/**
 * Highest purchase price at which the middle profit estimate still reaches the profit target (or breaks even with
 * no target). Same math as {@link profitAtOffer}: only the purchase price and its sales tax move. It is a price, in
 * the same units as the ask and the graph's offer steps, so "ask above it" means "the ask itself misses". The
 * Resale graph is given the same figure as `fair_value`.
 */
export function resaleMaxAskUsd(
  row: Pick<ResaleCandidatePnl, "askingUsd" | "salesTaxUsd" | "profitMidUsd" | "targetProfitUsd"> & { rankingProfitMidUsd?: number | null },
): number | null {
  // The conservative ranking profit (it carries a statewide tax haircut when the car's sales tax is unknown).
  const profit = row.rankingProfitMidUsd ?? row.profitMidUsd;
  const base = row.askingUsd;
  if (profit == null || !Number.isFinite(profit) || !Number.isFinite(base) || base <= 0) return null;
  const target = row.targetProfitUsd != null && row.targetProfitUsd > 0 ? row.targetProfitUsd : 0;
  const haircut = row.profitMidUsd != null && row.rankingProfitMidUsd != null ? Math.max(0, row.profitMidUsd - row.rankingProfitMidUsd) : 0;
  const rate = row.salesTaxUsd != null ? row.salesTaxUsd / base : haircut / base;
  return Math.floor(base + (profit - target) / (1 + rate));
}

type PriceBasisRow = Pick<ResaleCandidatePnl, "askingUsd" | "negotiatedOfferUsd" | "salesTaxUsd" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd" | "targetProfitUsd">;

/**
 * The price every headline profit figure is computed at: the review graph's offer when it gave one that passed the
 * checks, otherwise the asking price (the base the graph's offer steps are measured from). The profit math's own
 * assumed discount is never the headline; it is shown second, labelled as an assumption.
 */
export function resaleProfitBasis(row: PriceBasisRow, graphOfferUsd: number | null | undefined) {
  const byGraph = graphOfferUsd != null && Number.isFinite(graphOfferUsd) && graphOfferUsd > 0;
  const priceUsd = byGraph ? Math.round(graphOfferUsd!) : row.askingUsd;
  const at = profitAtOffer(row, priceUsd);
  return {
    priceUsd,
    source: byGraph ? ("graph_offer" as const) : ("ask" as const),
    label: byGraph ? `at the review graph's offer of ${formatUsd(priceUsd)}` : `at the ${formatUsd(priceUsd)} asking price`,
    ...at,
  };
}

/**
 * The estimate's confidence basis, without its "Confidence X:" prefix. It says how dependable the profit math's data
 * is (similar listings, listing age); the profit target never lowers it (live Flip 17), the target line states a miss.
 */
export function confidenceBasisAt(
  row: Pick<ResaleCandidatePnl, "confidenceBasis">,
  _basis?: ReturnType<typeof resaleProfitBasis>,
): string {
  return row.confidenceBasis.replace(/^Confidence (?:High|Medium|Low):\s*/i, "").trim();
}

/** The profit math's assumed discount, for the secondary line (null when it assumes the ask itself). */
export function resaleAssumedDiscountLine(row: PriceBasisRow & Pick<ResaleCandidatePnl, "resaleMidUsd">): string | null {
  if (row.resaleMidUsd == null || !Number.isFinite(row.negotiatedOfferUsd) || row.negotiatedOfferUsd >= row.askingUsd) return null;
  const pct = row.askingUsd > 0 ? Math.round((1 - row.negotiatedOfferUsd / row.askingUsd) * 100) : null;
  const money = (n: number | null) => (n != null && Number.isFinite(n) ? formatUsd(n) : "—");
  const at = profitAtOffer(row, row.negotiatedOfferUsd);
  return `Assumed discount (secondary, not an offer): if bought ${pct != null ? `${pct}% under the ask, at ` : "at "}${formatUsd(row.negotiatedOfferUsd)}, profit after costs would be ${money(at.profitLowUsd)} to ${money(at.profitHighUsd)} (mid ${money(at.profitMidUsd)}).`;
}

function capitalized(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : null;
}

export function resaleBodyLabel(listing: ResaleCandidatePnl["listing"]): string | null {
  const cls = listingBodyClass(listing).cls;
  if (cls) return BODY_CLASS_LABEL[cls] ?? capitalized(cls);
  const label = buyerBodyLabel(listing.bodyStyle, listing.style ?? null);
  // "Car" is a family, not a body style.
  return label && !/^car$/i.test(label) ? label : null;
}

export function resaleChatCardView(input: {
  car: ResaleCandidatePnl;
  /** Set only for the published pick. */
  pick?: { action: string | null; confidence: string | null; riskNotes?: string | null } | null;
  /** The review graph's checked offer for this car (the pick); headline profit is computed at it. */
  graphOfferUsd?: number | null;
}): ResaleChatCardView {
  const { car, pick } = input;
  const l = car.listing;
  const usdOr = (n: number | null | undefined, fallback = "unknown") => (n != null && Number.isFinite(n) ? formatUsd(n) : fallback);
  const miles = l.miles != null && Number.isFinite(l.miles) ? `${Math.round(l.miles).toLocaleString("en-US")} mi` : "miles not listed";
  const distance = l.distanceMiles != null && Number.isFinite(l.distanceMiles) ? ` · ${Math.round(l.distanceMiles)} mi away` : "";
  const body = resaleBodyLabel(l);
  const action = pick?.action ? resaleActionWord(pick.action) : null;
  const badge = pick ? ["Pick", action].filter(Boolean).join(" · ") : "Alternative";
  const confidence = coherentConfidence(car.confidence, pick?.confidence ?? null);
  // The estimate's own basis explains the label only when the estimate set it.
  const estimateSetIt = confidence === normalizeConfidence(car.confidence);
  const basis = resaleProfitBasis(car, input.graphOfferUsd ?? null);
  const confidenceBasis = estimateSetIt ? confidenceBasisAt(car, basis) : "";
  // Who set the label is named (live Flip 17): the review graph for its pick, otherwise our profit math's data check.
  const confidenceLine = pick && !estimateSetIt
    ? `Confidence: ${confidence} (the review graph's rating for this pick)`
    : `Confidence: ${confidence} (our profit math's data check)${confidenceBasis ? ` — ${confidenceBasis}` : ""}`;
  const known = car.resaleMidUsd != null;
  const outcome = resaleCarOutcome(car);
  const compsLine = known ? `Similar listings used: ${car.compCount}` : `Resale value unknown. ${comparisonSentenceWithLookup(car)}`;
  // Headline money is at one price: the review graph's offer when it made one, otherwise the ask.
  const rate = car.salesTaxUsd != null && car.askingUsd > 0 ? car.salesTaxUsd / car.askingUsd : null;
  const taxAt = rate != null ? Math.round(basis.priceUsd * rate) : null;
  const tax = taxAt != null ? `sales tax ${formatUsd(taxAt)}` : "sales tax unknown";
  const titleInAllIn = car.titleFeeAssumptionUsd != null && Number.isFinite(car.titleFeeAssumptionUsd) ? car.titleFeeAssumptionUsd : null;
  const allIn = taxAt != null && titleInAllIn != null ? ` · all-in about ${formatUsd(basis.priceUsd + taxAt + titleInAllIn + (car.reconUsd ?? 0))}` : "";
  const titleKnown = car.titleFeeAssumptionUsd != null && Number.isFinite(car.titleFeeAssumptionUsd);
  const titleIsTexas = /Texas title/i.test(car.titleFeeBasis ?? "");
  const titleFees = titleKnown && car.titleFeeAssumptionUsd != null
      ? titleIsTexas
        ? `title/fees ${formatUsd(car.titleFeeAssumptionUsd)} (Texas title and registration assumption; county local and inspection not included)`
        : `title/fees ${formatUsd(car.titleFeeAssumptionUsd)} (sourced assumption)`
      : "title/fees unknown (no sourced statewide amount)";
  const purchaseLine =
    `Profit math: buy price ${formatUsd(basis.priceUsd)} (${basis.source === "graph_offer" ? "the review graph's offer, an example, not a seller quote" : "the asking price"}) · ${tax} · ${titleFees} · ` +
    `repairs ${usdOr(car.reconUsd)} (Lemonless repair assumption, not a shop quote)${allIn}`;
  const maxAsk = resaleMaxAskUsd(car);
  const goal = car.targetProfitUsd != null && car.targetProfitUsd > 0 ? `your ${formatUsd(car.targetProfitUsd)} profit target` : "break-even";
  const maxAskLine =
    maxAsk != null
      ? `Highest buy price that still reaches ${goal} at the middle estimate: ${formatUsd(maxAsk)}${maxAsk < car.askingUsd ? `; this car asks ${formatUsd(car.askingUsd)}` : ""}`
      : null;
  const profitLine = known ? resaleProfitLine(basis, car.profitScopeLabel) : resaleProfitLine(null);
  const risks: string[] = [];
  for (const text of [pick?.riskNotes ?? null, ...car.risks]) {
    const t = text?.trim();
    if (!t || risks.some((r) => r.includes(t) || t.includes(r))) continue;
    risks.push(t);
    if (risks.length >= 3) break;
  }
  return {
    title: `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""}`,
    badge,
    vinLine: l.vin?.trim() ? `VIN ${l.vin.trim().toUpperCase()}` : "VIN not listed",
    askLine: `Ask ${formatUsd(car.askingUsd)} · ${miles}${distance}`,
    bodyLine: [body ?? "Body style not listed", l.drivetrain].filter(Boolean).join(" · "),
    resaleLine: known
      ? `Expected resale: ${usdOr(car.resaleLowUsd, "—")} / ${usdOr(car.resaleMidUsd, "—")} / ${usdOr(car.resaleHighUsd, "—")} (low / mid / high)`
      : "Expected resale: unknown",
    compsLine,
    targetLine: known ? basis.target.sentence : outcome.target.sentence,
    purchaseLine,
    assumedLine: known ? resaleAssumedDiscountLine(car) : null,
    maxAskLine,
    profitLine,
    confidence,
    confidenceLine,
    risks,
    titleSourceLine: (car.titleFeeBasis ?? "").trim() || null,
  };
}

const RANK = { Low: 0, Medium: 1, High: 2 } as const;

function normalizeConfidence(value: string | null | undefined): "High" | "Medium" | "Low" | null {
  const v = value?.trim().toLowerCase();
  return v === "high" ? "High" : v === "medium" ? "Medium" : v === "low" ? "Low" : null;
}

/** The lower of the estimate's confidence and the decision's; never two different labels. */
export function coherentConfidence(estimate: string | null | undefined, decision: string | null | undefined): "High" | "Medium" | "Low" {
  const a = normalizeConfidence(estimate);
  const b = normalizeConfidence(decision);
  if (a && b) return RANK[a] <= RANK[b] ? a : b;
  return a ?? b ?? "Low";
}
