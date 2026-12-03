import { findCarCardLines } from "./find-car-card";
import { carListingLink } from "./listing-link-label";
/**
 * Buyer view of a stored run. Safe to import from client components:
 * it does not touch the search spec builder or Node crypto.
 */
import { joinBuyerParts } from "./buyer-text";
import type { ResaleScreeningViewModel } from "./resale-review-view";
import { runUsageLines, type RunUsageView } from "./run-usage";
import { veryHighMileageLabel } from "./find-best-deal";
import { resalePickHeading } from "./resale-presentation";
import { resaleActionWord } from "./resale-chat-card";
import { buyerTrim } from "./buyer-trim";
import {
  confidenceCopy,
  failureCopy,
  JOURNAL_STEP_IDS,
  journalStepCopy,
  kindCopy,
  phaseCopy,
  scrubJournalFailureDetail,
  sourceCopy,
  verdictCopy,
  type FailureReasonId,
  type JournalStepId,
  type RunConfidence,
  type RunKind,
  type RunPhase,
  type SourceId,
  type StepStatus,
  type VerdictId,
} from "./buyer-copy-table";
import { accidentHistoryBuyerLine, NO_ACCIDENT_ALTERNATIVE_TEXT } from "./accident-hard-constraint";
import { alignRenderedOfferMessage } from "./structured-offer";
import { buyerDistanceText } from "./geo";
import { buyerListingHref } from "./find-listing-link";
import type { VehicleSourceAttempt } from "./normalized-vehicle";
import { formatSourceAttemptLine } from "./normalized-vehicle";

export type RunListingView = {
  vin: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  priceUsd: number | null;
  miles: number | null;
  dealer: string | null;
  vdp: string | null;
  city: string | null;
  state: string | null;
  /** Resale: this row is the chosen flip. */
  picked?: boolean;
  /** Plain resale line, such as the price gap after costs. */
  summary?: string | null;
  /** How the review treated this car: the screening model's reason, or why it was not shortlisted or ranked. */
  reviewLine?: string | null;
  /** The pick, a car the screening shortlisted, or one it left out (null when no screening ran). */
  reviewRole?: "pick" | "shortlisted" | "not_shortlisted" | null;
  drivetrain?: string | null;
  accidentCount?: number | null;
  bodyStyle?: string | null;
  /** Miles from confirmed buyer-center ZIP when known. */
  distanceMiles?: number | null;
  radiusCheck?: "unverified" | "known" | null;
  offerUsd?: number | null;
  /** True when offerUsd / offerLabel came from submit_picks openingOffer and walkAway. */
  offerStructured?: boolean;
  offerLabel?: string | null;
  /** Separate from the primary pick. Exact shopper text when a no-accident rule failed. */
  alternativeLabel?: string | null;
  reason?: string | null;
  confidence?: string | null;
  implausible?: boolean;
  drivetrainUnknown?: boolean;
  bodyUnknown?: boolean;
  /** Per-source attempt checklist for this VIN (queried / empty / unavailable|error). */
  sourcesChecked?: VehicleSourceAttempt[] | null;
  /** Find runs from Find 21 on: the card the chat showed for this car, verbatim (find-car-card.ts). */
  card?: import("./find-car-card").FindCarCard | null;
};

export type RunStepView = {
  step: JournalStepId;
  status: StepStatus;
  responseId: string | null;
  /** Every response id behind this step, oldest first (e.g. each group round and the final round of the review). */
  responseIds?: string[];
  elapsedMs: number | null;
  /** Plain reason this step failed. Empty when the step finished. */
  failureDetail?: string | null;
  /** Plain sentence shown whatever the status (a fallback's reason, the screening's outcome). */
  note?: string | null;
};

export type RunView = {
  id: string;
  kind: RunKind;
  phase: RunPhase;
  viewerIsOwner: boolean;
  permalink: string;
  note: string;
  clarifications: string[];
  limits: string[];
  verdict: VerdictId | null;
  confidence: RunConfidence | null;
  confidenceReason: string | null;
  creditsCharged: number;
  failureReasons: FailureReasonId[];
  buyerMessage: string | null;
  /** The review graph's coverage line ("reviewed N of M eligible cars…"), as the chat card shows it. */
  reviewNote?: string | null;
  /** The screening model's documented choice (shortlist with reasons, note on the rest), as the chat shows it. */
  screening?: ResaleScreeningViewModel | null;
  /** On a run with no car: searches, provider refusals, cars found and left out per hard limit. */
  searchLine?: string | null;
  steps: RunStepView[];
  sources: SourceId[];
  /** What the run used (graph calls and tokens, auto.dev calls). Shown in the closed technical details only. */
  usage?: RunUsageView | null;
  listings: RunListingView[];
  picks: string[];
};

export type RunReportModel = {
  kicker: string;
  title: string;
  phaseLine: string;
  verdictLine: string | null;
  confidenceLine: string | null;
  failureLines: string[];
  chargeLine: string;
  buyerMessage: string | null;
  /** The search counts, when the message does not already state them. */
  searchLine: string | null;
  reviewNote: string | null;
  screening: ResaleScreeningViewModel | null;
  /** Cars the screening model read and left out: no profit headline, listed apart from the alternatives. */
  notShortlisted: Array<{ vin: string; title: string; facts: string; listingHref: string | null; linkLabel: string | null }>;
  /** How many cars the screening read, for the not-shortlisted heading. */
  screeningRead: number | null;
  note: string;
  clarifications: string[];
  limits: string[];
  journal: { title: string; sentence: string }[];
  sources: string[];
  listings: Array<
    RunListingView & {
      title: string;
      place: string | null;
      linkLabel: string | null;
      /** http(s) only — null when the feed had no real listing URL. */
      listingHref: string | null;
      sourcesLine: string | null;
    }
  >;
  permalink: string;
  technicalIds: string[];
  /** What the run used, for the closed technical details. */
  usageLines: string[];
  viewerIsOwner: boolean;
};

function resaleVerdictLine(view: RunView): string | null {
  if (view.kind === "resale" && view.failureReasons.includes("no_qualifying_flip")) return "Skip";
  if (!view.verdict) return null;
  if (view.kind === "resale" && view.verdict === "pass") return "Pass";
  // A Flip verdict uses the chat card's words (live Flip 17: "Fair price" headed a Negotiate flip).
  if (view.kind === "resale") return resaleActionWord(view.verdict) ?? verdictCopy(view.verdict);
  return verdictCopy(view.verdict);
}

function carTitle(car: RunListingView): string {
  const name = [car.year > 0 ? String(car.year) : "", car.make, car.model, buyerTrim(car.trim)]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  return name || "Vehicle";
}

export function pickHeading(view: RunView, picked: boolean, alternativeLabel?: string | null): string | null {
  if (alternativeLabel) return null;
  if (!picked) return null;
  if (view.kind === "resale") return resalePickHeading(view.verdict, true);
  if (view.verdict) return verdictCopy(view.verdict);
  return null;
}

function money(value: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(value);
}

export function runReportModel(view: RunView): RunReportModel {
  // The screening's documented judgment decides what is a car on this page (live Flip 13): cars it left out are
  // listed apart, with no profit headline, and are not counted as alternatives.
  const leftOutCars = view.listings.filter((c) => c.reviewRole === "not_shortlisted");
  const shownCars = view.listings.filter((c) => c.reviewRole !== "not_shortlisted");
  const lead = shownCars[0] ? carTitle(shownCars[0]) : kindCopy(view.kind);
  const pickCount = shownCars.filter((c) => c.picked).length;
  const others = shownCars.length - pickCount;
  const title = view.screening
    ? shownCars.length === 1 && pickCount === 1
      ? lead
      : `${pickCount ? `${pickCount === 1 ? "1 pick" : `${pickCount} picks`}${others ? " and " : ""}` : ""}${others ? `${others} shortlisted ${others === 1 ? "alternative" : "alternatives"}` : ""}` || lead
    : view.listings.length === 1 ? lead : view.listings.length > 1 ? `${view.listings.length} cars` : lead;
  const orderedSteps = [...view.steps].sort(
    (a, b) => JOURNAL_STEP_IDS.indexOf(a.step) - JOURNAL_STEP_IDS.indexOf(b.step),
  );
  const journal = orderedSteps.map((step) => {
    const copy = journalStepCopy(step.step, step.status, view.kind);
    const detail = scrubJournalFailureDetail(step.failureDetail);
    const note = scrubJournalFailureDetail(step.note ?? null);
    const extra = [step.status === "failed" ? detail : null, note].filter((t): t is string => Boolean(t) && !copy.sentence.includes(t!));
    if (!extra.length) return copy;
    const sentence = /[.!?]$/.test(copy.sentence.trim()) ? copy.sentence.trim() : `${copy.sentence.trim()}.`;
    return { ...copy, sentence: [sentence, ...extra.map((t) => (/[.!?]$/.test(t) ? t : `${t}.`))].join(" ") };
  });
  const journalSentences = new Set([
    ...journal.map((step) => step.sentence),
    ...orderedSteps.map((step) => journalStepCopy(step.step, step.status, view.kind).sentence),
  ]);
  const verdictLine = resaleVerdictLine(view);
  const confidenceText = view.confidenceReason?.trim() || (view.confidence ? `Confidence: ${confidenceCopy(view.confidence)}` : "");
  const messageText = view.buyerMessage?.trim() ?? "";
  const confidenceRepeatsMessage =
    Boolean(messageText) &&
    Boolean(confidenceText) &&
    (messageText.toLowerCase().includes(confidenceText.toLowerCase()) || confidenceText.toLowerCase().includes(messageText.toLowerCase()));
  const chargeLine =
    view.creditsCharged > 0
      ? view.creditsCharged === 1
        ? "1 credit was used."
        : `${view.creditsCharged} credits were used.`
      : "No credit was used.";
  const listings = shownCars.map((car) => {
    // Never render Auto.dev fragment ids (#9000…) as dealer links.
    const link = carListingLink(buyerListingHref(car.vdp));
    const href = link?.href ?? null;
    const place = [car.city, car.state].filter(Boolean).join(", ") || null;
    const mileageFlag = veryHighMileageLabel(car.miles);
    const sourcesLine =
      car.sourcesChecked && car.sourcesChecked.length > 0
        ? formatSourceAttemptLine(car.sourcesChecked)
        : null;
    // A Find car saved with its chat card shows that card (find-car-card.ts), not a second rendering of other fields.
    if (car.card) {
      return { ...car, vdp: href, title: car.card.title, place, listingHref: href, linkLabel: link?.label ?? null, sourcesLine, summary: null };
    }
    return {
      ...car,
      vdp: href,
      title: carTitle(car),
      place,
      listingHref: href,
      linkLabel: link?.label ?? null,
      sourcesLine,
      // Only model prose is aligned with the structured offer. The summary is our own profit line, computed at the
      // review graph's offer; aligning it dropped the pick's whole line (live Flip 18: "…offer of $11,995: …").
      summary:
        joinBuyerParts([
          car.summary,
          alignRenderedOfferMessage(car.reason, [car.offerLabel]),
          car.offerLabel,
          mileageFlag,
        ]) || null,
    };
  });
  // Prefer per-VIN attempt checklists over the legacy generic "Cars for sale" block.
  const checklistSources = listings
    .map((car) => (car.sourcesLine ? `${carTitle(car)}: ${car.sourcesLine}` : null))
    .filter((line): line is string => Boolean(line));
  const sources =
    checklistSources.length > 0 ? checklistSources : view.sources.map((id) => sourceCopy(id));
  return {
    kicker: kindCopy(view.kind),
    title,
    phaseLine: phaseCopy(view.phase),
    verdictLine,
    confidenceLine: view.confidence && !confidenceRepeatsMessage ? confidenceText : null,
    failureLines: view.failureReasons
      .map((id) => failureCopy(id))
      .filter((line) => !journalSentences.has(line))
      .filter((line) => !messageText.toLowerCase().includes(line.toLowerCase())),
    chargeLine,
    buyerMessage: alignRenderedOfferMessage(
      view.buyerMessage,
      view.listings.map((car) => car.offerLabel),
    ),
    searchLine: view.searchLine && !messageText.includes(view.searchLine) ? view.searchLine : null,
    reviewNote: view.reviewNote?.trim() || null,
    screening: view.screening ?? null,
    notShortlisted: leftOutCars.map((car) => {
      const link = carListingLink(buyerListingHref(car.vdp));
      return {
        vin: car.vin,
        title: carTitle(car),
        facts: [car.priceUsd == null ? "Price not listed" : money(car.priceUsd), car.miles == null ? null : `${car.miles.toLocaleString("en-US")} miles`].filter(Boolean).join(" · "),
        listingHref: link?.href ?? null,
        linkLabel: link?.label ?? null,
      };
    }),
    screeningRead: view.reviewNote?.match(/read all ([\d,]+) eligible cars/)?.[1] ? Number(view.reviewNote.match(/read all ([\d,]+) eligible cars/)![1]!.replace(/,/g, "")) : null,
    note: view.note,
    clarifications: view.clarifications,
    limits: view.limits,
    journal,
    sources,
    listings,
    permalink: view.permalink,
    technicalIds: [
      ...new Set(
        view.steps.flatMap((step) => (step.responseIds?.length ? step.responseIds : [step.responseId])).filter((id): id is string => Boolean(id)),
      ),
    ],
    usageLines: view.usage ? runUsageLines(view.usage) : [],
    viewerIsOwner: view.viewerIsOwner,
  };
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Permalink HTML. Response ids sit only inside Technical details. */
export function renderRunPermalinkHtml(view: RunView): string {
  const model = runReportModel(view);
  const parts: string[] = [`<article class="run-report">`];
  parts.push(`<p class="kicker">${esc(model.kicker)}</p>`);
  parts.push(`<h1>${esc(model.title)}</h1>`);
  parts.push(`<p>${esc(model.phaseLine)}</p>`);
  if (model.verdictLine) parts.push(`<p class="verdict-level">Verdict: ${esc(model.verdictLine)}</p>`);
  if (view.buyerMessage) parts.push(`<p>${esc(view.buyerMessage)}</p>`);
  if (model.confidenceLine) parts.push(`<p>${esc(model.confidenceLine)}</p>`);
  for (const line of model.failureLines) parts.push(`<p>${esc(line)}</p>`);
  const chargeAlreadySaid = Boolean(
    view.buyerMessage &&
      /no credit was used|nothing was charged|no charge/i.test(view.buyerMessage) &&
      /no credit was used/i.test(model.chargeLine),
  );
  if (!chargeAlreadySaid) parts.push(`<p>${esc(model.chargeLine)}</p>`);
  if (model.note) parts.push(`<p>${esc(model.note)}</p>`);
  if (model.clarifications.length) {
    parts.push("<ul>");
    for (const line of model.clarifications) parts.push(`<li>${esc(line)}</li>`);
    parts.push("</ul>");
  }
  if (model.limits.length) {
    parts.push("<ul>");
    for (const line of model.limits) parts.push(`<li>${esc(line)}</li>`);
    parts.push("</ul>");
  }
  if ((model.reviewNote || model.screening) && model.listings.length) {
    parts.push(`<section class="run-review-note"><h2>How the cars were chosen</h2>`);
    if (model.reviewNote) parts.push(`<p>${esc(model.reviewNote)}</p>`);
    if (model.screening?.picks.length) {
      parts.push("<ol>");
      for (const p of model.screening.picks) parts.push(`<li><strong>${esc(p.car ?? p.key)}</strong>: ${esc(p.reason)}</li>`);
      parts.push("</ol>");
    }
    for (const s of model.screening?.setAside ?? []) parts.push(`<p class="run-set-aside">${esc(s.line)}</p>`);
    for (const line of model.screening?.numberChecks ?? []) parts.push(`<p class="run-number-check">${esc(line)}</p>`);
    if (model.screening?.others) parts.push(`<p>${esc(model.screening.others)}</p>`);
    if (model.screening?.ignored) parts.push(`<p>${esc(model.screening.ignored)}</p>`);
    parts.push("</section>");
  }
  if (model.journal.length) {
    parts.push(`<ol class="serv-decision-journal">`);
    for (const step of model.journal) {
      parts.push(`<li><strong>${esc(step.title)}</strong> ${esc(step.sentence)}</li>`);
    }
    parts.push("</ol>");
  }
  if (model.sources.length) {
    parts.push("<ul>");
    for (const source of model.sources) parts.push(`<li>${esc(source)}</li>`);
    parts.push("</ul>");
  }
  for (const car of model.listings) {
    parts.push(`<section data-vin="${esc(car.vin)}">`);
    const heading = pickHeading(view, Boolean(car.picked), car.alternativeLabel);
    if (heading) parts.push(`<p class="run-pick-label">${esc(heading)}</p>`);
    parts.push(`<h2 class="run-car-title">${esc(car.title)}</h2>`);
    if (car.card) {
      for (const line of findCarCardLines(car.card)) parts.push(`<p>${esc(line)}</p>`);
      if (car.card.link) parts.push(`<a href="${esc(car.card.link.href)}">${esc(car.card.link.label)}</a>`);
      parts.push("</section>");
      continue;
    }
    if (car.summary) parts.push(`<p>${esc(car.summary)}</p>`);
    if (car.reviewLine) parts.push(`<p class="run-review-line">${esc(car.reviewLine)}</p>`);
    const facts = [
      car.priceUsd == null ? "Price not listed" : money(car.priceUsd),
      car.miles == null ? null : `${car.miles.toLocaleString("en-US")} miles`,
      buyerDistanceText({ distanceMiles: car.distanceMiles, radiusCheck: car.radiusCheck }),
      car.alternativeLabel ? NO_ACCIDENT_ALTERNATIVE_TEXT : accidentHistoryBuyerLine(car.accidentCount),
      car.drivetrain ? car.drivetrain : car.drivetrainUnknown ? "Drivetrain not listed" : null,
      car.place,
    ].filter(Boolean);
    if (facts.length) parts.push(`<p>${esc(facts.join(" · "))}</p>`);
    if (car.dealer) parts.push(`<p>${esc(car.dealer)}</p>`);
    if (car.listingHref && car.linkLabel) {
      parts.push(`<a href="${esc(car.listingHref)}">${esc(car.linkLabel)}</a>`);
    }
    if (car.sourcesLine) parts.push(`<p class="sources-checked">${esc(car.sourcesLine)}</p>`);
    parts.push("</section>");
  }
  if (model.notShortlisted.length) {
    parts.push(`<section class="not-shortlisted"><h2>Not shortlisted by the screening model (${model.notShortlisted.length} shown${model.screeningRead != null ? ` of the ${model.screeningRead} cars it read` : ""})</h2>`);
    parts.push(`<p>The screening model left these out; its note on why is under "How the cars were chosen". They are not alternatives and the review graph did not compare them.</p><ul>`);
    for (const c of model.notShortlisted) parts.push(`<li data-vin="${esc(c.vin)}">${esc(c.title)} · ${esc(c.facts)}${c.listingHref && c.linkLabel ? ` · <a href="${esc(c.listingHref)}">${esc(c.linkLabel)}</a>` : ""}</li>`);
    parts.push("</ul></section>");
  }

  if (model.viewerIsOwner) {
    parts.push(`<form data-owner-action="add-detail"><button type="submit">Add a detail</button></form>`);
  }
  parts.push(`<details class="technical-details"><summary>Reference codes</summary>`);
  for (const id of model.technicalIds) parts.push(`<p class="response-id">${esc(id)}</p>`);
  for (const line of model.usageLines) parts.push(`<p class="hint">${esc(line)}</p>`);
  parts.push("</details>");
  parts.push("</article>");
  return parts.join("");
}
