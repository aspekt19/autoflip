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

const ACTION_LABEL: Record<string, string> = {
  buy: "Buy",
  negotiate: "Negotiate",
  needs_inspection: "Inspect first",
  inspect_first: "Inspect first",
  pass: "Skip",
};

export type ResaleChatCardView = {
  title: string;
  /** "Pick · Inspect first" for the published pick; "Alternative" otherwise. */
  badge: string;
  askLine: string;
  /** Canonical body class (Sedan, SUV…) and drivetrain. */
  bodyLine: string;
  resaleLine: string;
  /** "Similar listings used: 20" or why the resale value is unknown. */
  compsLine: string;
  /** Plain statement of whether the profit target is reached, from the profit range on this card. */
  targetLine: string;
  purchaseLine: string;
  /** The highest asking price that still clears the profit target (null when profit is unknown or no target). */
  maxAskLine: string | null;
  profitLine: string;
  /** One confidence per car: for the pick, the lower of the decision's and the estimate's. */
  confidence: "High" | "Medium" | "Low";
  confidenceLine: string;
  risks: string[];
};

/**
 * The profit range if the car is bought at `offerUsd` instead of the offer the estimate assumed: the purchase price
 * and its sales tax change, nothing else. Pure code math; the target statement uses the same outcome function.
 */
export function profitAtOffer(
  row: Pick<ResaleCandidatePnl, "negotiatedOfferUsd" | "salesTaxUsd" | "profitLowUsd" | "profitMidUsd" | "profitHighUsd" | "targetProfitUsd">,
  offerUsd: number,
): { profitLowUsd: number | null; profitMidUsd: number | null; profitHighUsd: number | null; target: ReturnType<typeof targetOutcome> } {
  const base = row.negotiatedOfferUsd;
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

/**
 * Highest asking price that still clears the profit target (or breaks even with no target), computed from the
 * profit estimate: ask + (expected profit − target). The Resale graph is given the same figure as `fair_value`.
 */
export function resaleMaxAskUsd(row: ResaleCandidatePnl): number | null {
  const profit = row.rankingProfitMidUsd ?? row.profitMidUsd;
  if (profit == null || !Number.isFinite(profit) || !Number.isFinite(row.askingUsd)) return null;
  const target = row.targetProfitUsd != null && row.targetProfitUsd > 0 ? row.targetProfitUsd : 0;
  return Math.round(row.askingUsd + profit - target);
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
}): ResaleChatCardView {
  const { car, pick } = input;
  const l = car.listing;
  const usdOr = (n: number | null | undefined, fallback = "unknown") => (n != null && Number.isFinite(n) ? formatUsd(n) : fallback);
  const miles = l.miles != null && Number.isFinite(l.miles) ? `${Math.round(l.miles).toLocaleString("en-US")} mi` : "miles not listed";
  const distance = l.distanceMiles != null && Number.isFinite(l.distanceMiles) ? ` · ${Math.round(l.distanceMiles)} mi away` : "";
  const body = resaleBodyLabel(l);
  const action = pick?.action ? ACTION_LABEL[pick.action] ?? capitalized(pick.action.replace(/_/g, " ")) : null;
  const badge = pick ? ["Pick", action].filter(Boolean).join(" · ") : "Alternative";
  const confidence = coherentConfidence(car.confidence, pick?.confidence ?? null);
  // The estimate's own basis explains the label only when the estimate set it.
  const estimateSetIt = confidence === normalizeConfidence(car.confidence);
  const basis = estimateSetIt ? car.confidenceBasis.replace(/^Confidence (?:High|Medium|Low):\s*/i, "").trim() : "";
  const confidenceLine = pick && !estimateSetIt
    ? `Confidence: ${confidence} (the review's rating for this pick)`
    : `Confidence: ${confidence}${basis ? ` — ${basis}` : ""}`;
  const known = car.resaleMidUsd != null;
  const outcome = resaleCarOutcome(car);
  const compsLine = known ? `Similar listings used: ${car.compCount}` : `Resale value unknown. ${outcome.comparison.sentence}`;
  const tax = car.salesTaxUsd != null ? `sales tax ${formatUsd(car.salesTaxUsd)}` : "sales tax unknown";
  const allIn =
    car.salesTaxUsd != null
      ? ` · all-in about ${formatUsd(car.negotiatedOfferUsd + car.salesTaxUsd + (car.titleFeeAssumptionUsd ?? 0) + (car.reconUsd ?? 0))}`
      : "";
  // The buy price is an assumption of the profit math, not an offer: only the review graph makes offers (shown
  // separately when it did and the offer passed the checks).
  const discountPct =
    car.askingUsd > 0 && Number.isFinite(car.negotiatedOfferUsd) ? Math.round((1 - car.negotiatedOfferUsd / car.askingUsd) * 100) : null;
  const assumed =
    discountPct != null && discountPct > 0
      ? `assumed ${discountPct}% under the ask; not an offer`
      : discountPct === 0
        ? "assumed at the ask; not an offer"
        : "assumed; not an offer";
  const purchaseLine =
    `Profit math: buy price ~${formatUsd(car.negotiatedOfferUsd)} (${assumed}) · ${tax} · title/fees ${usdOr(car.titleFeeAssumptionUsd)} (example) · ` +
    `repairs ${usdOr(car.reconUsd)} (estimate)${allIn}`;
  const maxAsk = resaleMaxAskUsd(car);
  const goal = car.targetProfitUsd != null && car.targetProfitUsd > 0 ? `your ${formatUsd(car.targetProfitUsd)} profit target` : "break-even";
  const maxAskLine =
    maxAsk != null
      ? `Highest asking price that still reaches ${goal}: ${formatUsd(maxAsk)} (our profit math, same assumed discount)${maxAsk < car.askingUsd ? `; this car asks ${formatUsd(car.askingUsd)}` : ""}`
      : null;
  const profitLine = known
    ? `Profit after costs${car.profitScopeLabel ? ` (${car.profitScopeLabel})` : ""}: ${usdOr(car.profitLowUsd, "—")} to ${usdOr(car.profitHighUsd, "—")} (mid ${usdOr(car.profitMidUsd, "—")})`
    : "Profit unknown: the resale value could not be estimated.";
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
    askLine: `Ask ${formatUsd(car.askingUsd)} · ${miles}${distance}`,
    bodyLine: [body ?? "Body style not listed", l.drivetrain].filter(Boolean).join(" · "),
    resaleLine: known
      ? `Expected resale: ${usdOr(car.resaleLowUsd, "—")} / ${usdOr(car.resaleMidUsd, "—")} / ${usdOr(car.resaleHighUsd, "—")} (low / mid / high)`
      : "Expected resale: unknown",
    compsLine,
    targetLine: outcome.target.sentence,
    purchaseLine,
    maxAskLine,
    profitLine,
    confidence,
    confidenceLine,
    risks,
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
