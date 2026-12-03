/**
 * Server-side Run. The permalink and the live pages render this record.
 * A finished run's public fields are the last in-progress snapshot plus the decision.
 */
import { carBreaksHistoryLimits, NO_ACCIDENT_ALTERNATIVE_TEXT, type HistoryLimits } from "./accident-hard-constraint";
import { formatNumber, formatUsd } from "./format";
import { settlePublishedRun } from "./run-invariants";
import { alignRenderedOfferMessage } from "./structured-offer";
import { yearSpanSentence } from "./year-span";
import { buildSearchSpec, type SearchFormEdits, type SearchSpec } from "./search-spec";
import {
  confidenceFromRaw,
  isFailureReasonId,
  isJournalStepId,
  JOURNAL_STEP_IDS,
  isSourceId,
  journalStepForPurpose,
  verdictIdFromRaw,
  type FailureReasonId,
  type JournalStepId,
  type RunConfidence,
  type RunKind,
  type RunPhase,
  type SourceId,
  type StepStatus,
  type VerdictId,
} from "./buyer-copy-table";
import type { RunListingView, RunStepView, RunView } from "./run-view";
import type { ResaleScreeningViewModel } from "./resale-review-view";
import { searchCountsLine, type SearchCounts } from "./search-outcome";
import { hasRunUsage, parseRunUsage, summarizeRunUsage, type RunUsage } from "./run-usage";

function parseSearchCounts(raw: unknown): SearchCounts | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  return {
    searches: n(r.searches),
    providerFailures: n(r.providerFailures),
    found: n(r.found),
    passedLimits: n(r.passedLimits),
    droppedByLimit: Array.isArray(r.droppedByLimit)
      ? r.droppedByLimit.flatMap((d) => (d && typeof d === "object" && typeof (d as { limit?: unknown }).limit === "string" ? [{ limit: (d as { limit: string }).limit, count: n((d as { count?: unknown }).count) }] : []))
      : [],
    providerFailure: typeof r.providerFailure === "string" ? r.providerFailure : null,
    ...(r.limitsChecked === false ? { limitsChecked: false } : {}),
    ...(n(r.comparisonBand) > 0 ? { comparisonBand: n(r.comparisonBand) } : {}),
  };
}

export type RunListing = RunListingView;

export type RunStep = RunStepView & {
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
  failureReason: FailureReasonId | null;
};

export type RunInputs = {
  note: string;
  clarifications: string[];
  mode: "personal" | "flip";
  vin: string | null;
  formEdits: SearchFormEdits | null;
  /** The confirmed brief's structured history limits. Runs stored before this field enforce none on the page. */
  limits?: HistoryLimits | null;
};

export type RunProgress = {
  at: string;
  phase: "running";
  listingVins: string[];
  pickVin: string | null;
  verdict: null;
  confidence: null;
  creditsCharged: 0;
  failureReasons: [];
  steps: JournalStepId[];
};

export type RunDecision = {
  phase: RunPhase;
  verdict: VerdictId | null;
  confidence: RunConfidence | null;
  creditsCharged: number;
  failureReasons: FailureReasonId[];
};

export type RunRecord = {
  v: 1;
  id: string;
  kind: RunKind;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
  phase: RunPhase;
  inputs: RunInputs;
  spec: SearchSpec | null;
  steps: RunStep[];
  sources: SourceId[];
  listings: RunListing[];
  picks: string[];
  verdict: VerdictId | null;
  confidence: RunConfidence | null;
  /** One sentence that states the confidence and why. */
  confidenceReason?: string | null;
  /** Plain outcome, including an honest stop. */
  buyerMessage?: string | null;
  /** How many eligible cars the review graph reviewed (the chat card's coverage line), when a review ran. */
  reviewNote?: string | null;
  /** The screening model's documented choice, as the chat shows it. */
  screening?: ResaleScreeningViewModel | null;
  /** What the search produced: searches, provider failures, cars found, left out per hard limit. */
  searchCounts?: SearchCounts | null;
  /** Ledger key for a Find or Resale charge, so a wiped verdict can be refunded. */
  spendKey?: string | null;
  /** Each graph call's usage as the API returned it, and the auto.dev calls the run made (developer view only). */
  usage?: RunUsage | null;
  creditsCharged: number;
  failureReasons: FailureReasonId[];
  /** Snapshots taken before each decision was applied. */
  progress: RunProgress[];
};

export type ProofObservation = {
  purpose: string;
  status?: string | null;
  responseId?: string | null;
  model?: string | null;
  timestamp?: string | null;
  elapsedMs?: number | null;
  /** Plain sentence. Stored on the step when this proof failed. */
  detail?: string | null;
  /** Plain sentence shown with the step whatever its status (a fallback's reason, the screening's outcome). */
  note?: string | null;
};

export type RunObservation = {
  note?: string;
  clarifications?: string[];
  formEdits?: SearchFormEdits | null;
  limits?: HistoryLimits | null;
  vin?: string | null;
  spec?: SearchSpec | null;
  proofs?: ProofObservation[];
  listings?: RunListing[];
  picks?: string[];
  sources?: SourceId[];
  /** Include a listing-search step when the pipeline reports a query count. */
  queryCount?: number | null;
  verdict?: string | null;
  confidence?: string | null;
  creditsCharged?: number;
  failureReasons?: FailureReasonId[];
  /** Ledger key, kept off the public page, so a wiped verdict can be refunded. */
  spendKey?: string | null;
  buyerMessage?: string | null;
  confidenceReason?: string | null;
  reviewNote?: string | null;
  screening?: ResaleScreeningViewModel | null;
  searchCounts?: SearchCounts | null;
  /** The run's usage ledger so far; replaces the stored one when it has any call. */
  usage?: RunUsage | null;
  /** True when this update is the end of the pipeline (verdict or an honest stop). */
  terminal?: boolean;
  at?: string;
};

const RUN_ID = /^run_[a-z0-9]{16,32}$/;

export function isRunId(value: string): boolean {
  return RUN_ID.test(value);
}

export function newRunId(): string {
  const hex = crypto.randomUUID().replace(/-/g, "");
  return `run_${hex.slice(0, 20)}`;
}

function nowIso(at?: string): string {
  return at ?? new Date().toISOString();
}

function readStep(step: JournalStepId, status: StepStatus, at: string, extra?: Partial<RunStep>): RunStep {
  return {
    step,
    status,
    responseId: extra?.responseId ?? null,
    responseIds: extra?.responseIds ?? (extra?.responseId ? [extra.responseId] : []),
    model: extra?.model ?? null,
    startedAt: extra?.startedAt ?? at,
    finishedAt: extra?.finishedAt ?? at,
    elapsedMs: extra?.elapsedMs ?? null,
    failureReason: extra?.failureReason ?? null,
    failureDetail: extra?.failureDetail ?? null,
    ...(extra?.note ? { note: extra.note } : {}),
  };
}

export function createRun(input: {
  id?: string;
  ownerId: string;
  kind: RunKind;
  inputs: RunInputs;
  at?: string;
}): RunRecord {
  const at = nowIso(input.at);
  const id = input.id && isRunId(input.id) ? input.id : newRunId();
  const steps = [readStep("read_request", "ok", at)];
  const spec = specFor(input.inputs);
  const record: RunRecord = {
    v: 1,
    id,
    kind: input.kind,
    ownerId: input.ownerId,
    createdAt: at,
    updatedAt: at,
    phase: "running",
    inputs: cloneInputs(input.inputs),
    spec,
    steps,
    sources: [],
    listings: [],
    picks: [],
    verdict: null,
    confidence: null,
    creditsCharged: 0,
    failureReasons: [],
    progress: [
      {
        at,
        phase: "running",
        listingVins: [],
        pickVin: null,
        verdict: null,
        confidence: null,
        creditsCharged: 0,
        failureReasons: [],
        steps: ["read_request"],
      },
    ],
  };
  return record;
}

function cloneInputs(inputs: RunInputs): RunInputs {
  return {
    note: inputs.note,
    clarifications: [...inputs.clarifications],
    mode: inputs.mode,
    vin: inputs.vin,
    formEdits: inputs.formEdits ? { ...inputs.formEdits } : null,
    ...(inputs.limits ? { limits: { ...inputs.limits } } : {}),
  };
}

export function specFor(inputs: RunInputs): SearchSpec {
  const note = [inputs.note, ...inputs.clarifications].filter((line) => line.trim()).join("\n");
  return buildSearchSpec({
    note,
    mode: inputs.mode,
    formEdits: inputs.formEdits ?? undefined,
  });
}

function statusOf(value: string | null | undefined): StepStatus {
  if (value === "ok" || value === "failed" || value === "skipped" || value === "running") return value;
  if (value === "error" || value === "timeout") return "failed";
  return "skipped";
}

function failureFor(step: JournalStepId, status: StepStatus): FailureReasonId | null {
  if (status !== "failed") return null;
  if (step === "plan_search") return "could_not_plan";
  if (step === "choose_car") return "decision_failed";
  if (step === "second_check") return "second_check_incomplete";
  if (step === "search_listings") return "search_failed";
  return "not_enough_evidence";
}

function mergeStep(steps: RunStep[], next: RunStep): RunStep[] {
  const prior = steps.find((row) => row.step === next.step);
  if (!prior) return [...steps, next];
  const rank: Record<StepStatus, number> = { failed: 3, running: 2, ok: 1, skipped: 0 };
  const winner = rank[next.status] >= rank[prior.status] ? next : prior;
  return steps.map((row) =>
    row.step !== next.step
      ? row
      : {
          ...winner,
          responseId: next.responseId ?? prior.responseId,
          responseIds: [...new Set([...(prior.responseIds ?? (prior.responseId ? [prior.responseId] : [])), ...(next.responseIds ?? (next.responseId ? [next.responseId] : []))])],
          model: next.model ?? prior.model,
          elapsedMs: next.elapsedMs ?? prior.elapsedMs,
          failureReason: winner.failureReason ?? prior.failureReason,
          failureDetail: winner.failureDetail ?? prior.failureDetail,
          note: [...new Set([prior.note, next.note].filter((n): n is string => Boolean(n?.trim())))].join(" ") || null,
        },
  );
}

function stepsFromProofs(proofs: ProofObservation[], at: string): RunStep[] {
  const out: RunStep[] = [];
  for (const proof of proofs) {
    const step = journalStepForPurpose(proof.purpose);
    if (!step) continue;
    const status = statusOf(proof.status);
    out.push(
      readStep(step, status, proof.timestamp ?? at, {
        responseId: proof.responseId ?? null,
        model: proof.model ?? null,
        elapsedMs: typeof proof.elapsedMs === "number" ? proof.elapsedMs : null,
        startedAt: proof.timestamp ?? at,
        finishedAt: proof.timestamp ?? at,
        failureReason: failureFor(step, status),
        failureDetail: status === "failed" && proof.detail?.trim() ? proof.detail.trim() : null,
        note: proof.note?.trim() || null,
      }),
    );
  }
  return out.reduce(mergeStep, [] as RunStep[]);
}

function uniqueReasons(ids: FailureReasonId[]): FailureReasonId[] {
  const seen = new Set<FailureReasonId>();
  const out: FailureReasonId[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Apply one pipeline update.
 * The snapshot stored in `progress` is the run before this decision.
 * The record's verdict, charge, and phase are that snapshot plus the decision.
 */
export function applyObservation(run: RunRecord, observation: RunObservation): RunRecord {
  const at = nowIso(observation.at);
  const inputs = cloneInputs(run.inputs);
  if (typeof observation.note === "string" && observation.note.trim()) inputs.note = observation.note.trim();
  if (observation.clarifications) {
    for (const line of observation.clarifications) {
      const text = line.trim();
      if (text && !inputs.clarifications.includes(text)) inputs.clarifications.push(text);
    }
  }
  if (observation.formEdits) inputs.formEdits = { ...inputs.formEdits, ...observation.formEdits };
  if (observation.vin !== undefined) inputs.vin = observation.vin;
  if (observation.limits) inputs.limits = { ...observation.limits };

  let steps = run.steps.map((step) => ({ ...step }));
  for (const step of stepsFromProofs(observation.proofs ?? [], at)) steps = mergeStep(steps, step);
  if (observation.queryCount != null) {
    const searched = observation.queryCount > 0;
    steps = mergeStep(
      steps,
      readStep(searched ? "search_listings" : "search_listings", searched ? "ok" : "skipped", at, {
        failureReason: searched ? null : "no_cars",
      }),
    );
  }

  // A provider that refused every search is a failed search, never an "ok" search that found an empty market.
  const providerFailure = observation.searchCounts?.providerFailure ?? null;
  if (providerFailure) {
    steps = mergeStep(
      steps,
      readStep("search_listings", "failed", at, { failureReason: "search_failed", failureDetail: `No cars could be searched: ${providerFailure}.` }),
    );
  }

  const listings = observation.listings ?? run.listings.map((row) => ({ ...row }));
  const picks = observation.picks ?? [...run.picks];
  const sources = [...run.sources];
  for (const source of observation.sources ?? []) {
    if (!sources.includes(source)) sources.push(source);
  }
  if ((observation.queryCount ?? 0) > 0 && !sources.includes("cars_for_sale")) sources.unshift("cars_for_sale");
  if (listings.length > 1 && !sources.includes("similar_cars")) sources.push("similar_cars");

  const spec = observation.spec ?? specFor(inputs);
  const searchKind = run.kind === "find" || run.kind === "resale";
  const emptyPool = listings.length === 0 && (observation.terminal === true || (searchKind && observation.queryCount != null));

  const requestedVerdict = verdictIdFromRaw(observation.verdict);
  const requestedConfidence = confidenceFromRaw(observation.confidence);
  const critical = steps.some((step) => (step.step === "plan_search" || step.step === "choose_car") && step.status === "failed");
  const secondFailed = steps.some((step) => step.step === "second_check" && step.status === "failed");

  const reasons = uniqueReasons([...(observation.failureReasons ?? []), ...steps.flatMap((step) => (step.failureReason ? [step.failureReason] : []))]);

  let decision: RunDecision;
  // "No cars matched" only when the search really returned none (live Find 25: 372 cars seen, then a stop;
  // Find#13: 118 cars passed limits, then triage 502'd, but passedLimits was defaulted to 0).
  const counts = observation.searchCounts ?? run.searchCounts ?? null;
  const limitsRuledEveryCarOut =
    Boolean(counts) &&
    counts!.found > 0 &&
    counts!.passedLimits === 0 &&
    counts!.limitsChecked !== false &&
    (counts!.droppedByLimit?.length ?? 0) > 0;
  const carsWereFound =
    listings.length > 0 ||
    reasons.includes("stopped_before_review") ||
    Boolean(counts && counts.found > 0 && !limitsRuledEveryCarOut);
  const emptyReason: FailureReasonId = carsWereFound ? "stopped_before_review" : "no_cars";
  if (emptyPool) {
    decision = {
      phase: "stopped",
      verdict: null,
      confidence: null,
      creditsCharged: 0,
      failureReasons: uniqueReasons([...reasons.filter((id) => !carsWereFound || id !== "no_cars"), emptyReason]),
    };
  } else if (critical && observation.terminal === true) {
    decision = {
      phase: "stopped",
      verdict: null,
      confidence: null,
      creditsCharged: 0,
      failureReasons: reasons.length ? reasons : ["decision_failed"],
    };
  } else if (observation.terminal === true) {
    const alreadyExplained = reasons.some(
      (id) => id === "stopped_before_review" || id === "search_failed" || id === "decision_failed",
    );
    const verdict = alreadyExplained || listings.length === 0 ? null : requestedVerdict;
    const charged = Math.max(0, observation.creditsCharged ?? run.creditsCharged);
    decision = {
      phase: verdict ? "finished" : "stopped",
      verdict,
      confidence: verdict ? (secondFailed ? "Low" : requestedConfidence) : null,
      creditsCharged: verdict ? charged : 0,
      failureReasons: uniqueReasons([
        ...reasons,
        ...(verdict || alreadyExplained
          ? []
          : !carsWereFound
            ? (["no_cars"] as const)
            : (["not_enough_evidence"] as const)),
        ...(secondFailed && verdict ? (["second_check_incomplete"] as const) : []),
      ]),
    };
  } else {
    decision = {
      phase: "running",
      verdict: null,
      confidence: null,
      creditsCharged: Math.max(0, observation.creditsCharged ?? 0),
      failureReasons: reasons.filter((id): id is FailureReasonId => id !== "no_cars" || listings.length === 0),
    };
  }

  if (decision.verdict && listings.length === 0) {
    decision = {
      ...decision,
      verdict: null,
      confidence: null,
      creditsCharged: 0,
      phase: "stopped",
      failureReasons: uniqueReasons([...decision.failureReasons, "no_cars"]),
    };
  }

  let published: RunRecord = {
    ...run,
    updatedAt: at,
    inputs,
    spec,
    steps,
    sources,
    listings,
    picks,
    phase: decision.phase,
    verdict: decision.verdict,
    confidence: decision.confidence,
    creditsCharged: decision.creditsCharged,
    failureReasons: decision.failureReasons,
    buyerMessage: observation.buyerMessage ?? run.buyerMessage ?? null,
    confidenceReason: observation.confidenceReason ?? run.confidenceReason ?? null,
    reviewNote: observation.reviewNote ?? run.reviewNote ?? null,
    screening: observation.screening ?? run.screening ?? null,
    searchCounts: observation.searchCounts ?? run.searchCounts ?? null,
    spendKey: observation.spendKey ?? run.spendKey ?? null,
    usage: hasRunUsage(observation.usage) ? observation.usage : (run.usage ?? null),
    progress: run.progress,
  };
  if (published.phase !== "running") published = settlePublishedRun(published);
  const snapshot: RunProgress = {
    at,
    phase: "running",
    listingVins: published.listings.map((car) => car.vin),
    pickVin: published.picks[0] ?? null,
    verdict: null,
    confidence: null,
    creditsCharged: 0,
    failureReasons: [],
    steps: published.steps.map((step) => step.step),
  };
  return { ...published, progress: [...run.progress, snapshot] };
}

/** Last in-progress snapshot, plus the decision stored on the run, equals the run. */
export function progressPlusDecision(progress: RunProgress, decision: RunDecision) {
  return { ...progress, ...decision };
}

export function finalMatchesLastProgress(run: RunRecord): boolean {
  const last = run.progress.at(-1);
  if (!last) return false;
  if (last.verdict !== null || last.confidence !== null || last.creditsCharged !== 0) return false;
  if (last.phase !== "running") return false;
  if (last.listingVins.join("|") !== run.listings.map((car) => car.vin).join("|")) return false;
  if (last.pickVin !== (run.picks[0] ?? null)) return false;
  const projected = progressPlusDecision(last, {
    phase: run.phase,
    verdict: run.verdict,
    confidence: run.confidence,
    creditsCharged: run.creditsCharged,
    failureReasons: run.failureReasons,
  });
  return (
    projected.phase === run.phase &&
    projected.verdict === run.verdict &&
    projected.confidence === run.confidence &&
    projected.creditsCharged === run.creditsCharged &&
    JSON.stringify(projected.failureReasons) === JSON.stringify(run.failureReasons) &&
    projected.listingVins.join("|") === run.listings.map((car) => car.vin).join("|")
  );
}

export function appendClarification(run: RunRecord, text: string, formEdits?: SearchFormEdits | null, at?: string): RunRecord {
  const line = text.trim();
  if (!line) return run;
  const inputs = cloneInputs(run.inputs);
  if (!inputs.clarifications.includes(line)) inputs.clarifications.push(line);
  if (formEdits) inputs.formEdits = { ...inputs.formEdits, ...formEdits };
  return {
    ...run,
    inputs,
    spec: specFor(inputs),
    updatedAt: nowIso(at),
  };
}

export function limitSentences(spec: SearchSpec | null): string[] {
  if (!spec) return [];
  const lines: string[] = [];
  const price = spec.hard.priceMaxUsd?.value;
  if (price != null) lines.push(`Budget up to ${formatUsd(price)}.`);
  const yearMin = spec.hard.yearMin?.value;
  const yearMax = spec.hard.yearMax?.value;
  const years = yearSpanSentence(yearMin, yearMax);
  if (years) lines.push(years.endsWith(".") ? years : `${years}.`);
  const miles = spec.hard.milesMax?.value;
  if (miles != null) lines.push(`No more than ${formatNumber(miles)} miles.`);
  const zip = spec.hard.zip?.value;
  const radius = spec.hard.radiusMi?.value;
  if (radius === null) lines.push("Nationwide.");
  else if (zip && radius != null) lines.push(`Within ${formatNumber(radius)} miles of ${zip}.`);
  else if (zip) lines.push(`Near ${zip}.`);
  if (spec.hard.drivetrain?.value === "awd_4wd") lines.push("All-wheel drive or four-wheel drive.");
  const bodies = spec.hard.bodyStyles?.value ?? [];
  if (bodies.length) lines.push(`Body type ${bodies.join(" or ")}.`);
  const excluded = spec.hard.excludeMakes?.value ?? [];
  if (excluded.length) lines.push(`Not ${excluded.join(" or ")}.`);
  const sell = spec.soft.sellWithinDays;
  if (sell) lines.push(`Sell within ${sell.value} days.`);
  return lines;
}

export function toRunView(run: RunRecord, viewerId: string | null): RunView {
  const violating = new Set(
    run.listings
      .filter((car) =>
        // Only the confirmed brief's structured limit counts; the note's words never become a ban.
        carBreaksHistoryLimits({ limits: run.inputs.limits, accidentCount: car.accidentCount }),
      )
      .map((car) => car.vin),
  );
  const picks = run.picks.filter((vin) => !violating.has(vin));
  const droppedPrimary = run.picks.length > 0 && picks.length === 0;
  const noCarRun = run.phase !== "running" && run.listings.length === 0 && run.picks.length === 0;
  const verdict = droppedPrimary ? null : run.verdict;
  const buyerMessage = droppedPrimary
    ? `No primary pick. The listed car ${NO_ACCIDENT_ALTERNATIVE_TEXT}.`
    : alignRenderedOfferMessage(
        run.buyerMessage,
        run.listings.map((car) => car.offerLabel),
      );
  return {
    id: run.id,
    kind: run.kind,
    phase: run.phase,
    viewerIsOwner: Boolean(viewerId && viewerId === run.ownerId),
    permalink: `/run/${run.id}`,
    note: run.inputs.note,
    clarifications: [...run.inputs.clarifications],
    limits: limitSentences(run.spec),
    verdict,
    confidence: verdict ? run.confidence : null,
    confidenceReason: verdict ? (run.confidenceReason ?? null) : null,
    creditsCharged: verdict ? run.creditsCharged : 0,
    failureReasons: [...run.failureReasons],
    buyerMessage,
    reviewNote: run.reviewNote?.trim() || null,
    screening: screeningForView(run, picks),
    // Find shows its counts on every run (live Find 19); Flip's screening block already carries them.
    searchLine: run.searchCounts && (run.listings.length === 0 || run.kind === "find") ? searchCountsLine(run.searchCounts) : null,
    steps: [...run.steps]
      // With no car at all, nothing was compared or chosen: those steps are not shown (live Flip 15 said "We
      // compared the cars that came back" and "We chose a car" when none existed).
      .filter((step) => !(noCarRun && (step.step === "compare_cars" || step.step === "choose_car")))
      .sort((a, b) => JOURNAL_STEP_IDS.indexOf(a.step) - JOURNAL_STEP_IDS.indexOf(b.step))
      .map((step) => ({
        step: step.step,
        status: step.status,
        responseId: step.responseId,
        responseIds: step.responseIds ?? (step.responseId ? [step.responseId] : []),
        elapsedMs: step.elapsedMs,
        failureDetail: step.failureDetail ?? null,
        ...(step.note ? { note: step.note } : {}),
      })),
    sources: [...run.sources],
    usage: hasRunUsage(run.usage) ? summarizeRunUsage(run.usage) : null,
    listings: run.listings.map((car) => ({
      ...car,
      // Saved runs before Flip 13 carry no role: derive it from the stored screening output.
      reviewRole: car.reviewRole ?? (picks.includes(car.vin) ? "pick" : run.screening ? (run.screening.picks.some((p) => p.key.toUpperCase() === car.vin.toUpperCase()) ? "shortlisted" : "not_shortlisted") : null),
      picked: picks.includes(car.vin),
      alternativeLabel: violating.has(car.vin) ? NO_ACCIDENT_ALTERNATIVE_TEXT : (car.alternativeLabel ?? null),
    })),
    picks,
  };
}

/**
 * The stored screening, plus (for runs saved before Flip 13, which did not record it) the shortlisted cars that the
 * review note says were set aside: every shortlisted car that is neither shown nor the pick, named from the
 * screening's own output, with the note's reason and a plain statement that the exact fact was not recorded.
 */
function screeningForView(run: RunRecord, picks: readonly string[]): ResaleScreeningViewModel | null {
  const s = run.screening ?? null;
  if (!s || s.setAside?.length || !/set aside (between rounds|after the shortlist)/i.test(run.reviewNote ?? "")) return s;
  const shown = new Set([...run.listings.map((l) => l.vin.toUpperCase()), ...picks.map((v) => v.toUpperCase())]);
  const missing = s.picks.filter((p) => !shown.has(p.key.toUpperCase()));
  if (!missing.length) return s;
  const why = run.reviewNote?.match(/set aside (?:between rounds|after the shortlist, before the review graph's rounds) because ([^.]*)\./i)?.[1] ?? null;
  return {
    ...s,
    setAside: missing.map((p) => ({
      key: p.key,
      car: p.car,
      line: `Set aside after the shortlist, before the review graph: ${p.car ?? p.key}${why ? ` (${why})` : ""}. The exact fact and its source were not recorded for this run.`,
    })),
  };
}

function parseScreening(value: unknown): ResaleScreeningViewModel | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<ResaleScreeningViewModel>;
  if (!Array.isArray(v.picks)) return null;
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x : null);
  return {
    picks: v.picks
      .filter((p) => p && typeof p === "object" && typeof p.key === "string" && typeof p.reason === "string")
      .map((p) => ({ key: p.key, car: str(p.car), reason: p.reason })),
    others: str(v.others),
    ignored: str(v.ignored),
    ...(Array.isArray(v.numberChecks) ? { numberChecks: v.numberChecks.filter((x): x is string => typeof x === "string" && x.trim().length > 0) } : {}),
    ...(Array.isArray(v.setAside)
      ? {
          setAside: v.setAside
            .filter((x) => x && typeof x === "object" && typeof x.key === "string" && typeof x.line === "string")
            .map((x) => ({ key: x.key, car: str(x.car), line: x.line })),
        }
      : {}),
  };
}

export function parseRunRecord(raw: string): RunRecord | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Partial<RunRecord>;
    if (row.v !== 1 || typeof row.id !== "string" || !isRunId(row.id)) return null;
    if (row.kind !== "find" && row.kind !== "resale" && row.kind !== "check") return null;
    if (typeof row.ownerId !== "string" || !row.ownerId) return null;
    if (!row.inputs || typeof row.inputs !== "object") return null;
    if (!Array.isArray(row.steps) || !Array.isArray(row.listings) || !Array.isArray(row.progress)) return null;
    const failureReasons = Array.isArray(row.failureReasons) ? row.failureReasons.filter((id): id is FailureReasonId => typeof id === "string" && isFailureReasonId(id)) : [];
    const sources = Array.isArray(row.sources) ? row.sources.filter((id): id is SourceId => typeof id === "string" && isSourceId(id)) : [];
    const steps = row.steps.filter((step): step is RunStep => Boolean(step) && typeof step === "object" && isJournalStepId(String((step as RunStep).step)));
    return {
      v: 1,
      id: row.id,
      kind: row.kind,
      ownerId: row.ownerId,
      createdAt: typeof row.createdAt === "string" ? row.createdAt : new Date(0).toISOString(),
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : new Date(0).toISOString(),
      phase: row.phase === "draft" || row.phase === "running" || row.phase === "finished" || row.phase === "stopped" ? row.phase : "running",
      inputs: {
        note: typeof row.inputs.note === "string" ? row.inputs.note : "",
        clarifications: Array.isArray(row.inputs.clarifications) ? row.inputs.clarifications.filter((line): line is string => typeof line === "string") : [],
        mode: row.inputs.mode === "flip" ? "flip" : "personal",
        vin: typeof row.inputs.vin === "string" ? row.inputs.vin : null,
        formEdits: row.inputs.formEdits ?? null,
      },
      spec: row.spec && typeof row.spec === "object" ? (row.spec as SearchSpec) : null,
      steps,
      sources,
      listings: row.listings.filter((car): car is RunListing => Boolean(car) && typeof car === "object" && typeof (car as RunListing).vin === "string"),
      picks: Array.isArray(row.picks) ? row.picks.filter((vin): vin is string => typeof vin === "string") : [],
      verdict: typeof row.verdict === "string" ? verdictIdFromRaw(row.verdict) : null,
      confidence: row.confidence === "High" || row.confidence === "Medium" || row.confidence === "Low" ? row.confidence : null,
      creditsCharged: typeof row.creditsCharged === "number" && row.creditsCharged > 0 ? Math.round(row.creditsCharged) : 0,
      confidenceReason: typeof row.confidenceReason === "string" ? row.confidenceReason : null,
      buyerMessage: typeof row.buyerMessage === "string" ? row.buyerMessage : null,
      reviewNote: typeof row.reviewNote === "string" ? row.reviewNote : null,
      screening: parseScreening(row.screening),
      searchCounts: parseSearchCounts(row.searchCounts),
      spendKey: typeof row.spendKey === "string" ? row.spendKey : null,
      usage: parseRunUsage(row.usage),
      failureReasons,
      progress: row.progress.filter((item): item is RunProgress => Boolean(item) && typeof item === "object"),
    };
  } catch {
    return null;
  }
}
