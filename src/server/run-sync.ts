/**
 * Turn a pipeline result into a stored Run. Routes call this after the real work.
 * A thrown store error must not fail the shopper's search, so callers catch.
 */
import type { SearchCounts } from "@/domain/search-outcome";
import type { CompsLookup } from "@/domain/resale-pnl";
import { comparisonSentenceWithLookup, resaleProfitBasis, resaleProfitLine } from "@/domain/resale-chat-card";
import { resaleCarReviewNote, resaleReviewRole, resaleScreeningView, screeningReasonFor, screeningShortlistKeys, type RankForView, type ResaleReviewForView, type ResaleScreeningViewModel } from "@/domain/resale-review-view";
import type { FailureReasonId, RunKind, SourceId } from "@/domain/buyer-copy-table";
import {
  applyObservation,
  createRun,
  newRunId,
  type ProofObservation,
  type RunInputs,
  type RunListing,
  type RunObservation,
  type RunRecord,
} from "@/domain/run";
import { buildPurchaseReadiness } from "@/domain/purchase-readiness";
import { renderStructuredOffer } from "@/domain/structured-offer";
import { targetOutcome } from "@/domain/comparison-outcome";
import { highMileageFlipExplanation } from "@/domain/resale-sanity";
import type { BestDealResult } from "@/domain/find-best-deal";
import { fromShopperInputEvent } from "@/domain/constraint-provenance";
import type { HistoryLimits } from "@/domain/accident-hard-constraint";
import { buildSearchSpec, type SearchFormEdits, type SearchSpec } from "@/domain/search-spec";
import { clipBuyerText, normalizedListingUrl, type VehicleSourceAttempt } from "@/domain/normalized-vehicle";
import type { Kv } from "@/io/kv";
import { insertRun, readRun, updateRun } from "@/io/run-store";
import { currentRunUsage } from "@/io/run-usage-ledger";
import { releaseFindSearchCredit } from "@/server/find-search-credit";

export type SyncRunInput = {
  runId?: string | null;
  ownerId: string;
  kind: RunKind;
  note: string;
  clarifications?: string[];
  mode?: "personal" | "flip";
  vin?: string | null;
  formEdits?: SearchFormEdits | null;
  /** The confirmed brief's structured history limits (the run page enforces only these). */
  limits?: HistoryLimits | null;
  spec?: SearchSpec | null;
  proofs?: ProofObservation[];
  listings?: RunListing[];
  picks?: string[];
  sources?: SourceId[];
  queryCount?: number | null;
  verdict?: string | null;
  confidence?: string | null;
  creditsCharged?: number;
  failureReasons?: FailureReasonId[];
  spendKey?: string | null;
  buyerMessage?: string | null;
  confidenceReason?: string | null;
  reviewNote?: string | null;
  screening?: ResaleScreeningViewModel | null;
  searchCounts?: SearchCounts | null;
  terminal?: boolean;
};

function inputsFrom(input: SyncRunInput, prior: RunInputs | null): RunInputs {
  const clarifications = [...(prior?.clarifications ?? [])];
  for (const line of input.clarifications ?? []) {
    const text = line.trim();
    if (text && !clarifications.includes(text)) clarifications.push(text);
  }
  return {
    note: input.note.trim() || prior?.note || "",
    clarifications,
    mode: input.mode ?? prior?.mode ?? (input.kind === "resale" ? "flip" : "personal"),
    vin: input.vin !== undefined ? input.vin : (prior?.vin ?? null),
    formEdits: input.formEdits ?? prior?.formEdits ?? null,
    ...((input.limits ?? prior?.limits) ? { limits: input.limits ?? prior?.limits } : {}),
  };
}

function observationFrom(input: SyncRunInput): RunObservation {
  return {
    usage: currentRunUsage(),
    note: input.note,
    clarifications: input.clarifications,
    formEdits: input.formEdits,
    limits: input.limits ?? undefined,
    vin: input.vin,
    spec: input.spec,
    proofs: input.proofs,
    listings: input.listings,
    picks: input.picks,
    sources: input.sources,
    queryCount: input.queryCount,
    verdict: input.verdict,
    confidence: input.confidence,
    creditsCharged: input.creditsCharged,
    failureReasons: input.failureReasons,
    spendKey: input.spendKey,
    buyerMessage: input.buyerMessage,
    confidenceReason: input.confidenceReason,
    reviewNote: input.reviewNote,
    screening: input.screening ?? null,
    searchCounts: input.searchCounts ?? null,
    terminal: input.terminal,
  };
}

async function refundIfUnpublished(kv: Kv, ownerId: string, before: number, next: RunRecord | null): Promise<void> {
  if (!next || next.creditsCharged > 0 || !next.spendKey || before <= 0) return;
  try {
    await releaseFindSearchCredit(kv, ownerId, next.spendKey);
  } catch {
    /* The stored run already says nothing was charged. */
  }
}

/** Create or update the owner's run. Returns the id, or null when the store rejects the write. */
export async function syncRun(kv: Kv, input: SyncRunInput): Promise<string | null> {
  // Inside a mode's usage ledger the run keeps the id its calls were logged under.
  const requested = input.runId?.trim() || currentRunUsage()?.runId || null;
  if (requested) {
    const existing = await readRun(kv, requested);
    if (existing && existing.ownerId === input.ownerId && existing.kind === input.kind) {
      const before = Math.max(existing.creditsCharged, input.creditsCharged ?? 0);
      const next = await updateRun(kv, existing.id, (current) => applyObservation(current, observationFrom(input)));
      await refundIfUnpublished(kv, input.ownerId, before, next);
      return next?.id ?? null;
    }
    if (existing) return null;
  }

  let record = createRun({
    id: requested ?? newRunId(),
    ownerId: input.ownerId,
    kind: input.kind,
    inputs: inputsFrom(input, null),
  });
  record = applyObservation(record, observationFrom(input));
  const inserted = await insertRun(kv, record);
  if (inserted) {
    await refundIfUnpublished(kv, input.ownerId, input.creditsCharged ?? 0, record);
    return record.id;
  }
  const raced = await readRun(kv, record.id);
  if (!raced || raced.ownerId !== input.ownerId) return null;
  const next = await updateRun(kv, raced.id, (current) => applyObservation(current, observationFrom(input)));
  return next?.id ?? null;
}

export function proofsFromRecords(records: unknown): ProofObservation[] {
  if (!Array.isArray(records)) return [];
  const out: ProofObservation[] = [];
  for (const row of records) {
    if (!row || typeof row !== "object") continue;
    const rec = row as {
      purpose?: unknown;
      status?: unknown;
      servResponseId?: unknown;
      responseId?: unknown;
      model?: unknown;
      timestamp?: unknown;
      detail?: unknown;
      reason?: unknown;
    };
    if (typeof rec.purpose !== "string" || !rec.purpose.trim()) continue;
    const responseId =
      typeof rec.servResponseId === "string"
        ? rec.servResponseId
        : typeof rec.responseId === "string"
          ? rec.responseId
          : null;
    const detail =
      typeof rec.detail === "string" && rec.detail.trim()
        ? rec.detail
        : typeof rec.reason === "string"
          ? rec.reason
          : null;
    out.push({
      purpose: rec.purpose,
      status: typeof rec.status === "string" ? rec.status : null,
      responseId,
      model: typeof rec.model === "string" ? rec.model : null,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
      detail,
    });
  }
  return out;
}

/** One SERV step of an agent verdict (the search loop, the review graph). */
export type ServStepProof = {
  decided?: string | null;
  why?: string | null;
  model?: string | null;
  responseId?: string | null;
};

const REVIEW_GRAPH_STEP = /review graph|decided by fallback/i;

/**
 * The agent verdict's SERV steps as run proofs, so the stored run shows what decided and its response ids.
 * The review graph's step is the choice of car; the search loop before it is the comparison.
 * Without a graph step the search loop made the choice.
 */
export function proofsFromServSteps(steps: readonly ServStepProof[] | null | undefined): ProofObservation[] {
  const rows = (steps ?? []).filter((step): step is ServStepProof => Boolean(step && typeof step === "object"));
  const isGraph = (step: ServStepProof) =>
    /^graph:/i.test(step.model?.trim() ?? "") || REVIEW_GRAPH_STEP.test(step.decided ?? "");
  const graphRan = rows.some(isGraph);
  return rows.map((step) => ({
    purpose: isGraph(step) || !graphRan ? "verdict_decide" : "find_triage",
    status: "ok",
    responseId: typeof step.responseId === "string" && step.responseId.trim() ? step.responseId.trim() : null,
    model: typeof step.model === "string" && step.model.trim() ? step.model.trim() : null,
    detail: [step.decided, step.why].filter((part) => typeof part === "string" && part.trim()).join(" ") || null,
    // Shown on the run page whatever the status: why a fallback decided (live Flip 10: the timeout was missing from the
    // page), and what the screening chose.
    note: /^(decided by fallback|screening)/i.test(step.decided?.trim() ?? "") ? step.decided!.trim() : null,
  }));
}

export function listingFromCar(car: {
  vin?: string | null;
  year?: number | null;
  make?: string | null;
  model?: string | null;
  trim?: string | null;
  priceUsd?: number | null;
  miles?: number | null;
  dealer?: string | null;
  vdp?: string | null;
  dealerUrl?: string | null;
  city?: string | null;
  state?: string | null;
  drivetrain?: string | null;
  accidentCount?: number | null;
  bodyStyle?: string | null;
  distanceMiles?: number | null;
  radiusCheck?: "unverified" | "known" | null;
  offerUsd?: number | null;
  offerStructured?: boolean;
  offerLabel?: string | null;
  alternativeLabel?: string | null;
  reason?: string | null;
  confidence?: string | null;
  sourcesChecked?: VehicleSourceAttempt[] | null;
}): RunListing | null {
  const vin = car.vin?.trim();
  if (!vin) return null;
  return {
    vin,
    year: typeof car.year === "number" && Number.isFinite(car.year) ? car.year : 0,
    make: car.make?.trim() || "",
    model: car.model?.trim() || "",
    trim: car.trim?.trim() || null,
    priceUsd: typeof car.priceUsd === "number" ? car.priceUsd : null,
    miles: typeof car.miles === "number" ? car.miles : null,
    dealer: car.dealer?.trim() || null,
    // Store http(s) only — Auto.dev fragment ids never become /run links.
    vdp: normalizedListingUrl(car.vdp, car.dealerUrl).value,
    city: car.city?.trim() || null,
    state: car.state?.trim() || null,
    drivetrain: car.drivetrain?.trim() || null,
    accidentCount: typeof car.accidentCount === "number" ? car.accidentCount : null,
    bodyStyle: car.bodyStyle?.trim() || null,
    distanceMiles: typeof car.distanceMiles === "number" ? car.distanceMiles : null,
    radiusCheck: car.radiusCheck === "known" ? "known" : car.distanceMiles == null ? "unverified" : car.radiusCheck ?? "known",
    offerUsd: typeof car.offerUsd === "number" ? car.offerUsd : null,
    offerStructured: car.offerStructured === true,
    offerLabel: car.offerLabel?.trim() || null,
    alternativeLabel: car.alternativeLabel?.trim() || null,
    reason: car.reason ? clipBuyerText(car.reason, 600) || null : null,
    confidence: car.confidence?.trim() || null,
    sourcesChecked: car.sourcesChecked ?? null,
  };
}

/** The cars, offers, and reasons the permalink and the live page both render. */
export function listingsFromBestDeal(
  deal: BestDealResult | null,
  verdict: string | null,
  marketPool?: readonly {
    vin?: string | null;
    year: number;
    make: string;
    model: string;
    trim?: string | null;
    priceUsd?: number | null;
    miles?: number | null;
    accidentCount?: number | null;
  }[],
): RunListing[] {
  const ranked = deal?.ranked ?? [];
  if (!ranked.length) return [];
  const subjectOf = (car: (typeof ranked)[number]) => ({
    vin: car.vin,
    year: car.year,
    make: car.make,
    model: car.model,
    trim: car.trim ?? null,
    priceUsd: car.priceUsd,
    miles: car.miles,
    accidentCount: car.accidentCount ?? null,
  });
  const rankedPool = ranked.map(subjectOf);
  const pool = marketPool && marketPool.length > 0
    ? marketPool.map((car) => ({
        vin: car.vin ?? null,
        year: car.year,
        make: car.make,
        model: car.model,
        trim: car.trim ?? null,
        priceUsd: car.priceUsd ?? null,
        miles: car.miles ?? null,
        accidentCount: car.accidentCount ?? null,
      }))
    : rankedPool;
  const now = new Date();
  return ranked.flatMap((car) => {
    // Each car's offer math reads that car's own row (a find by VIN fell back to the first car when VINs were missing).
    const subject = subjectOf(car);
    const structured = car.structuredOffer ?? null;
    const offer = structured
      ? null
      : verdict
        ? buildPurchaseReadiness({
            car: subject,
            pool,
            zip: null,
            zipUsedFor: null,
            now,
          }).offer
        : null;
    const row = listingFromCar({
      vin: car.vin,
      year: car.year,
      make: car.make,
      model: car.model,
      trim: car.trim,
      priceUsd: car.priceUsd,
      miles: car.miles,
      dealer: car.dealer,
      vdp: car.vdp,
      city: car.city,
      state: car.state,
      drivetrain: car.drivetrain,
      accidentCount: car.accidentCount,
      distanceMiles: car.distanceMiles ?? null,
      radiusCheck: car.radiusCheck ?? (car.distanceMiles == null ? "unverified" : "known"),
      reason: car.vin && car.vin === deal?.pick?.vin ? deal?.why : car.excludedReason,
      offerUsd: structured ? structured.openingOffer : offer?.openingUsd ?? null,
      offerStructured: structured != null,
      offerLabel: structured ? renderStructuredOffer(structured) : offer?.openingLabel ?? null,
      confidence: null,
    });
    return row ? [row] : [];
  });
}

export async function loadOwnedRun(kv: Kv, id: string, ownerId: string): Promise<RunRecord | null> {
  const run = await readRun(kv, id);
  if (!run || run.ownerId !== ownerId) return null;
  return run;
}

/** Store the run, but never fail the shopper request when the store errors. */
export async function syncRunSafely(kv: Kv, input: SyncRunInput): Promise<string | null> {
  try {
    return await syncRun(kv, input);
  } catch {
    return null;
  }
}

type ResaleCar = {
  vin?: string | null;
  askingUsd?: number | null;
  negotiatedOfferUsd?: number | null;
  salesTaxUsd?: number | null;
  profitLowUsd?: number | null;
  profitMidUsd?: number | null;
  profitHighUsd?: number | null;
  targetProfitUsd?: number | null;
  compCount?: number | null;
  resaleMidUsd?: number | null;
  compsLookup?: CompsLookup | null;
  confidence?: string | null;
  reason?: string | null;
  listing?: {
    year?: number | null;
    make?: string | null;
    model?: string | null;
    trim?: string | null;
    priceUsd?: number | null;
    miles?: number | null;
    dealer?: string | null;
    vdp?: string | null;
    city?: string | null;
    state?: string | null;
  } | null;
};

function resaleFormEdits(input: {
  budgetUsd: number;
  zip: string | null;
  distanceMiles: number | null;
  yearMin: number | null;
  yearMax: number | null;
  milesMax: number | null;
  sellWithinDays: number | null;
}): SearchFormEdits {
  // Resale search inputs are explicit shopper form fields for this product.
  const edits: SearchFormEdits = {
    priceMaxUsd: fromShopperInputEvent({
      kind: "form_edit",
      field: "priceMaxUsd",
      value: input.budgetUsd,
    }),
    zip: fromShopperInputEvent({ kind: "form_edit", field: "zip", value: input.zip }),
    radiusMi: fromShopperInputEvent({
      kind: "form_edit",
      field: "radiusMi",
      value: input.distanceMiles,
    }),
  };
  if (input.yearMin != null) {
    edits.yearMin = fromShopperInputEvent({
      kind: "form_edit",
      field: "yearMin",
      value: input.yearMin,
    });
  }
  if (input.yearMax != null) {
    edits.yearMax = fromShopperInputEvent({
      kind: "form_edit",
      field: "yearMax",
      value: input.yearMax,
    });
  }
  if (input.milesMax != null) {
    edits.milesMax = fromShopperInputEvent({
      kind: "form_edit",
      field: "milesMax",
      value: input.milesMax,
    });
  }
  if (input.sellWithinDays != null) {
    edits.sellWithinDays = fromShopperInputEvent({
      kind: "form_edit",
      field: "sellWithinDays",
      value: input.sellWithinDays,
    });
  }
  return edits;
}

/** Record a resale job step onto the Run. Plan-only steps stay in progress. */
export async function syncResaleRun(
  kv: Kv,
  input: {
    ownerId: string;
    runId?: string | null;
    note: string;
    /** The confirmed brief's structured history limits. */
    limits?: HistoryLimits | null;
    search?: {
      budgetUsd: number;
      zip: string | null;
      distanceMiles: number | null;
      yearMin: number | null;
      yearMax: number | null;
      milesMax: number | null;
      sellWithinDays: number | null;
    } | null;
    client: {
      best?: ResaleCar | null;
      alternatives?: ResaleCar[] | null;
      proofRecords?: unknown;
      /** The delivered verdict: its SERV steps (search loop, review graph) become the run's steps. */
      agentVerdict?: {
        serv_steps?: readonly ServStepProof[] | null;
        review?: (ResaleReviewForView & { note?: string | null }) | null;
        ranking?: readonly RankForView[] | null;
        offer?: { usd: number; source: "graph" | "code" } | null;
      } | null;
      verdictAction?: string | null;
      confidence?: string | null;
      reviewNote?: string | null;
      message?: string | null;
      chargedCredit?: boolean;
      providerQueriesUsed?: number | null;
      done?: boolean;
      emptyReason?: string | null;
      step?: number | null;
      searchCounts?: SearchCounts | null;
    };
  },
): Promise<string | null> {
  const bestVin = input.client.best?.vin ?? null;
  const verdict = input.client.agentVerdict ?? null;
  const graphOffer = verdict?.offer?.source === "graph" ? verdict.offer.usd : null;
  const cars = [input.client.best, ...(input.client.alternatives ?? [])].flatMap((car) => {
    if (!car) return [];
    const row = listingFromCar({ ...car.listing, vin: car.vin });
    if (!row) return [];
    const isPick = car.vin === bestVin;
    // The same price basis as the chat card: the graph's offer for the pick, otherwise the ask (live Flip 11: the
    // page said "clears at the low estimate" from the assumed-discount math while the graph offered the ask).
    const basis =
      typeof car.askingUsd === "number" && typeof car.negotiatedOfferUsd === "number"
        ? resaleProfitBasis(
            {
              askingUsd: car.askingUsd,
              negotiatedOfferUsd: car.negotiatedOfferUsd,
              salesTaxUsd: car.salesTaxUsd ?? null,
              profitLowUsd: car.profitLowUsd ?? null,
              profitMidUsd: car.profitMidUsd ?? null,
              profitHighUsd: car.profitHighUsd ?? null,
              targetProfitUsd: car.targetProfitUsd ?? null,
            },
            isPick ? graphOffer : null,
          )
        : null;
    const low = basis ? basis.profitLowUsd : (car.profitLowUsd ?? null);
    const mid = basis ? basis.profitMidUsd : (car.profitMidUsd ?? null);
    const margin = mid != null ? mid : low;
    // The chat card's profit line, at the same price basis (live Flip 17: the page said "Priced below similar
    // listings by $X (after costs)", a price-gap frame, for a profit number that missed the target).
    const summary = resaleProfitLine(
      typeof margin === "number" ? (basis ?? { label: "at the asking price", profitLowUsd: low, profitMidUsd: mid, profitHighUsd: car.profitHighUsd ?? null }) : null,
      undefined,
      typeof margin === "number" || typeof car.compCount !== "number" ? null : comparisonSentenceWithLookup({ compCount: car.compCount, resaleMidUsd: car.resaleMidUsd ?? null, compsLookup: car.compsLookup ?? null }),
    );
    const milesNote = highMileageFlipExplanation(row.miles ?? Number.NaN, input.search?.sellWithinDays ?? null);
    // The same profit-target line the chat card shows for this car.
    const target =
      car.targetProfitUsd != null && car.targetProfitUsd > 0 && typeof margin === "number"
        ? `${basis ? `${basis.label[0]!.toUpperCase()}${basis.label.slice(1)}: ` : ""}${targetOutcome({ profitLowUsd: low, profitMidUsd: mid, targetProfitUsd: car.targetProfitUsd }).sentence}`
        : null;
    const vin = (car.vin ?? "").toUpperCase();
    const reviewRole = resaleReviewRole({ vin, isPick, shortlistKeys: screeningShortlistKeys(verdict?.review) });
    const reviewLine = [screeningReasonFor(verdict?.review, vin), resaleCarReviewNote({ vin, isPick, review: verdict?.review, ranking: verdict?.ranking ?? null })]
      .filter(Boolean)
      .join(" ");
    return [{
      ...row,
      picked: isPick,
      // A car the screening left out carries no profit headline (live Flip 13): the model judged it unfit.
      summary: reviewRole === "not_shortlisted" ? null : [summary, target].filter(Boolean).map((t) => (/[.!?]$/.test(t!.trim()) ? t : `${t}.`)).join(" ") || null,
      reviewLine: reviewLine || null,
      reviewRole,
      // Not a copy of the summary: the run settle step drops a summary its reason repeats, which lost the target
      // line on the run page (live Flip 11 stored only "Priced below similar listings by $2,520").
      reason: reviewRole === "not_shortlisted" ? "" : [car.reason, milesNote].filter(Boolean).join(" ") || (summary && !target ? summary : ""),
      confidence: input.client.confidence ?? null,
    }];
  });
  const queries = typeof input.client.providerQueriesUsed === "number" ? input.client.providerQueriesUsed : 0;
  const finished = input.client.done === true || Boolean(input.client.emptyReason);
  const sources: SourceId[] = [];
  if (queries > 0) sources.push("cars_for_sale");
  if (cars.length > 1) sources.push("similar_cars");
  const formEdits = input.search ? resaleFormEdits(input.search) : null;
  const spec = formEdits
    ? buildSearchSpec({ note: input.note, mode: "flip", formEdits })
    : null;
  const failureReasons: FailureReasonId[] = [];
  if (finished && !bestVin) {
    const counts = input.client.searchCounts;
    const reviewRan = Boolean(input.client.agentVerdict?.review);
    // Triage kept none, or no review ran: not "no qualifying flip" and not "confidence is Low".
    if (reviewRan) failureReasons.push("no_qualifying_flip");
    else if (counts && counts.found > 0) failureReasons.push("stopped_before_review");
    else failureReasons.push("no_qualifying_flip");
  }
  return syncRunSafely(kv, {
    runId: input.runId,
    ownerId: input.ownerId,
    kind: "resale",
    mode: "flip",
    note: input.note,
    limits: input.limits ?? null,
    formEdits,
    spec,
    proofs: [
      ...proofsFromRecords(input.client.proofRecords),
      ...(finished ? proofsFromServSteps(input.client.agentVerdict?.serv_steps) : []),
    ],
    listings: finished || cars.length > 0 ? cars : undefined,
    picks: bestVin ? [bestVin] : undefined,
    sources,
    queryCount: finished || queries > 0 ? queries : undefined,
    verdict: finished ? (input.client.verdictAction ?? null) : null,
    confidence: finished ? (input.client.confidence ?? null) : null,
    buyerMessage: finished ? (input.client.message ?? null) : null,
    reviewNote: finished ? (input.client.agentVerdict?.review?.note?.trim() || null) : null,
    screening: finished ? resaleScreeningView(input.client.agentVerdict?.review) : null,
    searchCounts: finished ? (input.client.searchCounts ?? null) : null,
    confidenceReason:
      finished && input.client.confidence
        ? `${input.client.confidence}: this is the confidence for this resale result.`
        : null,
    failureReasons,
    creditsCharged: input.client.chargedCredit ? 1 : 0,
    terminal: finished,
  });
}
