/**
 * Buyer-facing copy for the "How this decision was made" journal.
 * Main view: one or two plain sentences. No snake_case step ids, bracketed tags,
 * model suffixes, response ids, digests, JSON, or internal abbreviations.
 */

import { plainDecisionAction } from "./find-buyer-copy";
import { buyerSafeResaleJournalText } from "./resale-journal-copy";
import type {
  ServDecisionJournalView,
  ServDecisionOrigin,
  ServDecisionStep,
  ServSecondCheckSummary,
} from "./serv-decision-step";

/** Snake_case tokens and [bracketed] tags must not appear in the main journal view. */
const SNAKE_CASE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;
const BRACKETED_TAG = /\[[^\]]+\]/;

/**
 * Internal abbreviations / jargon banned from journal main text.
 * Prefer plain wording: "government recall database", "similar cars for sale nearby",
 * "the car's factory details", "postal code", etc.
 */
export const JOURNAL_BANNED_JARGON: RegExp[] = [
  /\bNHTSA\b/i,
  /\bvPIC\b/i,
  /\bVIN\s*decode\b/i,
  /\bDecodeVinValues\b/i,
  /\bcomps?\b/i,
  /\bcomparables?\b/i,
  /\bTCO\b/,
  /\bMSRP\b/i,
  /\bZIPS?\b/i,
  /\bAPIs?\b/,
  /\bLLMs?\b/i,
  /\bMMY\b/,
  /\bJSON\b/i,
  /\bTypeScript\b/i,
  /\bchatcmpl-/i,
  /\bresponse id\b/i,
  /\binputs digest\b/i,
  /\bschemaVersion\b/i,
  /\brawResponse\b/i,
  /\ballowlist(?:ed)?\b/i,
  /\bparkIt\b/i,
  /\bNCAP\b/i,
  /\bUSD\b/,
  /\bP&L\b/i,
  /\bPnL\b/i,
];

export function journalMainTextViolations(text: string): string[] {
  const hits: string[] = [];
  const snake = text.match(SNAKE_CASE);
  if (snake) hits.push(snake[0]!);
  const bracket = text.match(BRACKETED_TAG);
  if (bracket) hits.push(bracket[0]!);
  for (const re of JOURNAL_BANNED_JARGON) {
    const m = text.match(re);
    if (m) hits.push(m[0]!);
  }
  return hits;
}

function scrubBuyerText(text: string): string {
  return buyerSafeResaleJournalText(
    text
      .replace(/\banswer unreadable\b/gi, "the decision answer could not be read")
      .replace(/\bunreadable answer\b/gi, "the decision answer could not be read")
      .replace(/\binputs digest\s+[a-f0-9]+…?/gi, "")
      .replace(/\bchatcmpl-[A-Za-z0-9_-]+/g, "")
      .replace(/\bresponse\s+[A-Za-z0-9_-]+/gi, "")
      .replace(/\bmodel\s+[A-Za-z0-9._-]+/gi, "")
      .replace(/\b(verdict_decide|verdict_challenge|need_extract|need_guard|find_next_check|find_pick|find_triage|find_decide|find_challenge|facts_given|resale_[a-z_]+|radar_[a-z_]+)\b/gi, "")
      .replace(/\bNHTSA\b/gi, "government recall database")
      .replace(/\bvPIC\b/gi, "the car's factory details")
      .replace(/\bVIN\s*decode(?:r|d|ing)?\b/gi, "the car's factory details")
      .replace(/\bDecodeVinValues\b/gi, "the car's factory details")
      .replace(/\bcomparables?\b/gi, "similar cars for sale nearby")
      .replace(/\bcomps?\b/gi, "similar cars for sale nearby")
      .replace(/\bTCO\b/g, "total cost to own")
      .replace(/\bMSRP\b/gi, "sticker price")
      .replace(/\bZIP\s*codes?\b/gi, "postal codes")
      .replace(/\bZIP\b/g, "postal code")
      .replace(/\bAPIs?\b/g, "data service")
      .replace(/\bLLMs?\b/gi, "language model")
      .replace(/\bMMY\b/g, "year, make, and model")
      .replace(/\bJSON\b/gi, "")
      .replace(/\bTypeScript\b/gi, "code")
      .replace(/\ballowlist(?:ed)?\b/gi, "approved")
      .replace(/\bparkIt\b/gi, "do-not-drive recall")
      .replace(/\bNCAP\b/gi, "crash-test rating")
      .replace(/\bP&L\b/gi, "profit figures")
      .replace(/\bPnL\b/gi, "profit figures")
      .replace(/\bUSD\b/g, "dollars")
      .replace(/\b(ok|failed|skipped|not_run)\b/gi, (m) => {
        if (/^ok$/i.test(m)) return "finished";
        if (/^failed$/i.test(m)) return "did not finish";
        if (/^skipped$/i.test(m)) return "was skipped";
        return "did not run";
      })
      .replace(/[_→·]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim(),
  );
}

function plainAction(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === "buy" || cleaned === "good_deal") return "Buy";
  if (cleaned === "fair") return "Fair price";
  if (cleaned === "negotiate") return "Negotiate";
  if (cleaned === "pass" || cleaned === "walk_away" || cleaned === "overpriced" || cleaned === "skip") {
    return "Skip";
  }
  if (cleaned === "needs_inspection" || cleaned === "insufficient_data") return "Needs inspection";
  if (cleaned === "withheld") return "hold the verdict";
  const plain = plainDecisionAction(value);
  return scrubBuyerText(plain) || null;
}

function extractActionFromOutput(output: string): string | null {
  const match = output.match(
    /\b(?:Decided|verdict|chose|chose\s+to)\s+(buy|negotiate|pass|needs_inspection|withheld|good_deal|fair|walk_away|overpriced)\b/i,
  );
  if (match) return plainAction(match[1]!);
  const bare = output.match(/\b(buy|negotiate|pass|needs_inspection)\b/i);
  return bare ? plainAction(bare[1]!) : null;
}

function extractClampActions(output: string): { from: string; to: string } | null {
  const match = output.match(
    /clamped\s+([a-z_?]+)\s*(?:→|->|to)\s*([a-z_?]+)/i,
  );
  if (!match) return null;
  const from = plainAction(match[1]!) ?? scrubBuyerText(match[1]!);
  const to = plainAction(match[2]!) ?? scrubBuyerText(match[2]!);
  if (!from || !to) return null;
  return { from, to };
}

/** Plain per-step marker: Decided by SERV vs Limited by safety rule. */
export function formatJournalOriginMarker(step: ServDecisionStep): string {
  if (step.origin === "rule_clamped" || step.origin === "rule_override") {
    const plain = scrubBuyerText(step.originReason ?? "safety rules limited this choice");
    const reason =
      plain && journalMainTextViolations(plain).length === 0
        ? plain.replace(/\.\s*$/, "")
        : "safety rules limited this choice";
    return `Limited by safety rule: ${reason}.`;
  }
  if (step.origin === "code" || step.by === "code") {
    return "";
  }
  return "";
}

/**
 * True when a clamped / overridden step is missing its buyer-facing safety label.
 * Used by tests so a clamp cannot ship unlabeled.
 */
export function clampMissingOriginLabel(step: ServDecisionStep): boolean {
  if (step.origin !== "rule_clamped" && step.origin !== "rule_override") return false;
  const marker = formatJournalOriginMarker(step);
  return !/^Limited by safety rule:/i.test(marker);
}

/**
 * One or two plain sentences for a journal step. Never includes step ids, models, or hashes.
 * Origin marker ("Decided by SERV" / "Limited by safety rule: …") is a separate line via
 * `formatJournalOriginMarker` so the narrative stays short.
 */
/** What the rest of the journal records after a step (live Flip 18: the loop's "no car" read as the outcome). */
export type JournalStepContext = {
  /** A later step records the final decision (the review graph's, or a labelled fallback). */
  laterFinalDecision?: "graph" | "fallback" | null;
};

/** The final decision recorded after `index`, if any: the journal's own "Decided by …" step. */
export function laterFinalDecisionAt(steps: readonly ServDecisionStep[], index: number): JournalStepContext["laterFinalDecision"] {
  for (const s of steps.slice(index + 1)) {
    const by = s.output.match(/^Decided by (the review graph|fallback)/i)?.[1];
    if (by) return /^the review graph/i.test(by) ? "graph" : "fallback";
  }
  return null;
}


function graphNameOf(step: ServDecisionStep): string | null {
  const named = step.graphName?.trim() || ( /^[A-Z]_[A-Z0-9]+$/i.test(step.step) ? step.step : null);
  if (named) return named.toUpperCase();
  const fromOutput = step.output.match(/SERV graph ([A-Z]_[A-Z0-9]+)/i);
  return fromOutput?.[1]?.toUpperCase() ?? null;
}

function graphStepSentence(step: ServDecisionStep): string | null {
  switch (graphNameOf(step)) {
    case "R_INTAKE":
    case "F_INTAKE":
      return "SERV took in the brief and confirmed the search limits.";
    case "R_SEARCH":
    case "F_SEARCH":
      return "SERV planned the inventory searches and gathered matching listings.";
    case "R_TRIAGE":
    case "F_TRIAGE":
      return "SERV chose which matching cars were worth a careful review.";
    case "R_SCREEN":
    case "F_SHORTLIST":
      return "SERV screened the eligible cars before the final review.";
    case "F_DECIDE":
    case "R_DECIDE":
      return "The review graph made the final decision.";
    case "D_TRIAGE":
      return "SERV chose which matching cars were worth a careful review.";
    case "D_ALERT":
      return "SERV decided whether a watched car is worth an alert.";
    case "C_CHECK":
      return "SERV reviewed this car and made the Check decision.";
    default:
      return null;
  }
}

export function formatJournalStepSentences(step: ServDecisionStep, context: JournalStepContext = {}): string {
  const who = step.by === "SERV" ? "SERV" : "Code";
  const action = extractActionFromOutput(step.output);
  const clamp = extractClampActions(step.output) ||
    (step.origin === "rule_clamped" || step.origin === "rule_override"
      ? (() => {
          const from = step.output.match(/clamped\s+([a-z_?]+)/i)?.[1];
          const to = step.output.match(/(?:→|->|to)\s*([a-z_?]+)/i)?.[1];
          if (!from || !to) return null;
          return {
            from: plainAction(from) ?? scrubBuyerText(from),
            to: plainAction(to) ?? scrubBuyerText(to),
          };
        })()
      : null);
  const reason = scrubBuyerText(step.output);

  const safeReason =
    reason &&
    reason.length > 0 &&
    !/^Decision recorded$/i.test(reason) &&
    !/^was skipped$/i.test(reason) &&
    journalMainTextViolations(reason).length === 0
      ? reason.replace(/\.\s*$/, "")
      : null;

  if (step.status === "not_run") {
    return `${who} did not run this step.${safeReason ? ` ${safeReason}.` : ""}`.replace(/\.\s*\./g, ".");
  }
  if (step.status === "skipped") {
    return `${who} skipped this step.${safeReason ? ` ${safeReason}.` : ""}`.replace(/\.\s*\./g, ".");
  }
  if (step.status === "failed") {
    return `${who} tried this step but it did not finish.${safeReason ? ` ${safeReason}.` : ""}`.replace(
      /\.\s*\./g,
      ".",
    );
  }

  switch (step.step) {
    case "need_guard":
      return "SERV screened your request before reading the details.";
    case "need_extract":
      return safeReason && safeReason.length > 12
        ? `SERV read your request and understood: ${safeReason.replace(/^Decided\s+/i, "")}.`
        : "SERV read your request and wrote down what you need.";
    case "find_next_check":
      return "SERV chose which check to run next from the approved list. Code ran that check and saved the results.";
    case "find_pick":
      return action
        ? `SERV reviewed the shortlist and leaned toward ${action}.`
        : "SERV reviewed the shortlist and named which car to look at first.";
    case "facts_given":
      return "Fixed data step (not a check the triage or review graph named): code looked up each compared car's factory identity, public records, and local same-model asking prices.";
    case "find_triage":
      return "SERV shortlisted a few cars from the full pool for a closer look.";
    case "find_agent_loop": {
      const rounds = step.output.match(/toolRounds\s*=\s*(\d+)/i)?.[1] ?? step.inputSummary.match(/toolRounds\s*=\s*(\d+)/i)?.[1];
      return rounds
        ? `The search loop gathered the listings and facts (${rounds} rounds).`
        : "The search loop gathered the listings and facts.";
    }
    case "find_graph_decide": {
      const decidedBy = step.output.match(/^Decided by (the review graph|fallback:\s*[^·]+)/i)?.[1]?.trim() ?? null;
      if (decidedBy && /^fallback:/i.test(decidedBy)) {
        const why = decidedBy.replace(/^fallback:\s*/i, "").replace(/\.$/, "");
        return `The review graph could not finish (${why}), so no car was published.`;
      }
      if (/could not finish|no car was published/i.test(step.output)) {
        return "The review graph could not finish, so no car was published.";
      }
      if (clamp) {
        return `The review graph suggested ${clamp.from}. Code safety rules changed that to ${clamp.to}.`;
      }
      return action
        ? `The review graph made the final decision and chose ${action}.`
        : "The review graph made the final decision.";
    }
    case "find_decide":
      if (clamp) {
        return `SERV reviewed the shortlist and suggested ${clamp.from}. Code safety rules changed that to ${clamp.to}.`;
      }
      return action
        ? `SERV reviewed the shortlist facts and chose ${action}.`
        : "SERV reviewed the shortlist facts and chose what you should do next.";
    case "find_challenge":
      return "A second independent SERV check reviewed that decision.";
    case "verdict_decide":
      if (clamp) {
        return `SERV reviewed the facts and suggested ${clamp.from}. Code safety rules changed that to ${clamp.to}.`;
      }
      return action
        ? `SERV reviewed the facts from code and chose ${action}.`
        : "SERV reviewed the facts from code and chose what you should do next.";
    case "verdict_challenge":
      return "A second independent SERV check reviewed the same facts.";
    case "R_INTAKE":
    case "F_INTAKE":
      return "SERV took in the brief and confirmed the search limits.";
    case "R_SEARCH":
    case "F_SEARCH":
      return "SERV planned the inventory searches and gathered matching listings.";
    case "resale_plan_search":
    case "plan_search":
      return graphStepSentence(step) ?? "SERV planned how to search for a resale deal.";
    case "R_TRIAGE":
    case "F_TRIAGE":
      return "SERV chose which matching cars were worth a careful review.";
    case "R_SCREEN":
    case "F_SHORTLIST":
    case "select":
      return "SERV screened the eligible cars before the final review.";
    case "D_TRIAGE":
      return "SERV chose which matching cars were worth a careful review.";
    case "D_ALERT":
      return "SERV decided whether a watched car is worth an alert.";
    case "C_CHECK":
      return "SERV reviewed this car and made the Check decision.";
    case "resale_triage":
    case "triage":
      return graphStepSentence(step) ?? "SERV sorted which listings were worth a closer look.";
    case "R_DECIDE":
    case "F_DECIDE":
    case "resale_pick":
    case "pick": {
      // The Resale journal records "<decided> · <changed>"; "pass" means no car was picked.
      const noPick = /(?:^|·)\s*pass\s*$/i.test(step.output);
      const decidedBy = step.output.match(/^Decided by (the review graph|fallback:\s*[^·]+)/i)?.[1]?.trim() ?? null;
      if (decidedBy && /^the review graph/i.test(decidedBy)) {
        return noPick
          ? "The review graph looked at the shortlist and chose not to flip any car."
          : "The review graph made the final pick from the shortlist that already passed the checks. Profit figures came from code.";
      }
      if (/picking graph (?:found no cars worth a careful review|looked at \d+ cars? that passed the hard limits and found none worth a careful review)/i.test(step.output)) {
        return "The picking graph looked at the cars that passed the hard limits and found none worth a careful review, so no car was published.";
      }
      if (/searches returned no cars|No search ran|No cars could be searched/i.test(step.output)) {
        const line = step.output.split("·")[0]?.trim() || step.output;
        return /so no car was published/i.test(line) ? line : `${line.replace(/\.$/, "")}, so no car was published.`;
      }
      if (
        noPick &&
        /triage graph kept no cars|Code recorded that outcome; it was not a code pick|changed=triage_empty|triage_empty/i.test(
          `${step.output} ${step.inputSummary} ${step.originReason ?? ""}`,
        )
      ) {
        return "The triage graph kept no cars. Code recorded that empty pick; it was not a code decision.";
      }
      if (noPick && /no car met the hard limits/i.test(step.output) && !decidedBy) {
        return "No car met the hard limits, so no car was published.";
      }
      if (decidedBy) {
        const why = decidedBy.replace(/^fallback:\s*/i, "").replace(/\.$/, "");
        return `The review graph did not decide (${why}), so no car was published.`;
      }
      if (/^Agentic Resale loop/i.test(step.output)) {
        // The loop's pick is only a suggestion; when the journal records a later final decision, say so here.
        const final =
          context.laterFinalDecision === "graph"
            ? "the review graph made the final decision below"
            : context.laterFinalDecision === "fallback"
              ? "the final decision below says what was published"
              : null;
        if (final) {
          return noPick
            ? `The search loop's first pass suggested no car to flip. That was only a suggestion: ${final}.`
            : `The search loop's first pass suggested a car. That was only a suggestion: ${final}.`;
        }
        return noPick
          ? "The search looked through the listings and did not settle on a car to flip."
          : "The search looked through the listings and suggested a car. The final decision is below.";
      }
      return noPick
        ? "No car was picked."
        : "SERV picked a car from the shortlist that already passed the checks. Profit figures came from code.";
    }
    case "resale_challenge":
    case "challenge":
      return "A second independent SERV check reviewed that pick.";
    case "deep_check":
      return step.by === "SERV"
        ? "The review asked for a closer look at one listing. The numbers came from the calculation."
        : "We took a closer look at one listing.";
    case "rank":
      return "Code ranked the cars by the recorded profit and risk figures.";
    case "review_round":
      return /Rejected:|not_reviewed/.test(step.output)
        ? "One group round of the review graph did not answer, so its cars were not reviewed."
        : "The review graph compared one group of cars and sent its best car to the next round.";
    case "reject":
      return safeReason
        ? `This listing was set aside. ${safeReason}.`
        : "This listing was set aside.";
    case "stop_or_widen":
      return "SERV decided whether to stop or widen the search.";
    case "fallback":
      return "SERV did not decide this step.";
    case "comps_verify":
    case "price_badge":
      return "Code calculated the asking price, fair value, and similar cars for sale nearby.";
    case "free_gov_recalls":
      return "Code checked the government recall database for this car.";
    case "free_gov_vpic":
      return "Code looked up the car's factory details.";
    case "gates":
    case "report_gates":
      return "Code checked safety rules before publishing the answer.";
    default: {
      if (step.by === "code") {
        const cleaned = reason && reason.length > 8 ? scrubBuyerText(reason) : "";
        if (cleaned && journalMainTextViolations(cleaned).length === 0) {
          return `Code verified this part. ${cleaned.replace(/\.\s*$/, "")}.`;
        }
        return "Code verified the numbers for this step.";
      }
      if (clamp) {
        return `SERV suggested ${clamp.from}. Code safety rules changed that to ${clamp.to}.`;
      }
      if (action) {
        return `SERV reviewed the facts and chose ${action}.`;
      }
      if (reason && reason.length > 8 && !/Decision recorded/i.test(reason)) {
        const cleaned = scrubBuyerText(reason);
        if (journalMainTextViolations(cleaned).length === 0) {
          // Don't prepend/lowercase when the text already starts with SERV/Code.
          if (/^(SERV|Code)\b/i.test(cleaned)) {
            return cleaned.replace(/\.\s*$/, "") + ".";
          }
          return `${who} ${cleaned.charAt(0).toLowerCase()}${cleaned.slice(1)}`.replace(/\.\s*$/, "") + ".";
        }
      }
      return step.by === "SERV"
        ? "SERV reviewed the recorded facts and made a choice under the safety rules."
        : "Code verified the recorded facts for this step.";
    }
  }
}

export function formatJournalSecondCheckSentences(second: ServSecondCheckSummary): string {
  if (second.noCar) {
    return second.detail.trim() || "No verdict was made, so a second review did not run.";
  }
  if (second.role === "graph_decide" || second.role === "graph_fallback") {
    const detail = second.detail.trim();
    return detail || (second.role === "graph_decide"
      ? "The review graph made the final decision."
      : "Decided by fallback: the graph did not run.");
  }
  if (second.answersAgree === true) {
    return "A second independent SERV check agreed.";
  }
  if (second.answersAgree === false) {
    const objection = scrubBuyerText(second.detail)
      .replace(/^The two answers did not agree\.?\s*/i, "")
      .replace(/\bConfidence dropped from \w+ to \w+\.?/gi, "")
      .replace(/\bConfidence is shown as lower because the answers did not agree\.?/gi, "")
      .trim();
    const base =
      "A second independent SERV check disagreed, so confidence is lower.";
    return objection && journalMainTextViolations(objection).length === 0
      ? `${base} ${objection.replace(/\.\s*$/, "")}.`
      : base;
  }
  if (second.status === "missing" || second.status === "not_run") {
    return "A second independent SERV check did not run, so confidence is Low. Nothing checked the first reading again.";
  }
  if (second.status === "skipped_no_budget" || second.status === "skipped_no_key") {
    return "A second independent SERV check was skipped, so confidence is Low. The review step was not available.";
  }
  if (second.status === "unavailable") {
    return "A second independent SERV check did not finish, so confidence is Low.";
  }
  if (second.status === "ignored_no_evidence") {
    return "The second check ran, but it cited no evidence ids from the list supplied to it, so its disagreement was not used and the first verdict stands.";
  }
  if (second.status === "ignored_malformed") {
    if (second.detail?.trim() && /said it agreed but named a different action/i.test(second.detail)) {
      return `${second.detail.trim()} The first verdict stands.`;
    }
    return "The second check ran, but its reply could not be read, so it was not used and the first verdict stands.";
  }
  return "A second independent SERV check did not run, so confidence is Low. Nothing checked the first reading again.";
}

export type JournalStepView = {
  sentences: string;
  originMarker: string;
  origin: ServDecisionOrigin;
  by: ServDecisionStep["by"];
  /** Real response id / model / timestamp when recorded — shown under the plain sentences. */
  provenance: {
    modelId: string | null;
    runId: string | null;
    graphName?: string | null;
    responseId?: string | null;
    timestamp: string | null;
  };
  tech: {
    step: string;
    status: string;
    modelId: string | null;
    runId: string | null;
    graphName?: string | null;
    responseId?: string | null;
    timestamp: string | null;
    latencyMs: number | null;
    costUsd: number | null;
    inputSummary: string;
    output: string;
    origin: ServDecisionOrigin;
    originReason: string | null;
    /** Raw `VIN:reason` list of cars removed by hard limits (collapsed in Technical details). */
    removedDetail?: string | null;
  };
};

/**
 * Same line shown back to back becomes one plain sentence.
 * A closer look at several listings is counted in words. Other repeats say how often they came up.
 */
export function plainRepeatLine(sentence: string, count: number): string {
  const text = sentence.replace(/\s+/g, " ").trim();
  if (!text || count <= 1) return text;
  if (/closer look|deeper check/i.test(text)) {
    return `We took a closer look at ${count} listings.`;
  }
  const base = text.replace(/[.!?…]+$/, "");
  return `${base}. This came up ${count} times.`;
}

/** Identical back-to-back lines become one line. Seven "closer look" steps read as one count. */
export function collapseRepeatedStepViews<T extends { sentences: string }>(views: readonly T[]): T[] {
  const out: T[] = [];
  let index = 0;
  while (index < views.length) {
    let next = index + 1;
    while (next < views.length && views[next]!.sentences === views[index]!.sentences) next += 1;
    const count = next - index;
    const current = views[index]!;
    if (count === 1) {
      out.push(current);
    } else {
      out.push({ ...current, sentences: plainRepeatLine(current.sentences, count) });
    }
    index = next;
  }
  return out;
}

export function journalStepViews(steps: readonly ServDecisionStep[]): JournalStepView[] {
  return steps.map((step, i) => ({
    sentences: formatJournalStepSentences(step, { laterFinalDecision: laterFinalDecisionAt(steps, i) }),
    originMarker: formatJournalOriginMarker(step),
    origin: step.origin,
    by: step.by,
    provenance: {
      modelId: step.modelId,
      runId: step.runId,
      graphName: step.graphName ?? null,
      responseId: step.responseId ?? null,
      timestamp: step.timestamp,
    },
    tech: {
      step: step.step,
      status: step.status,
      modelId: step.modelId,
      runId: step.runId,
      graphName: step.graphName ?? null,
      responseId: step.responseId ?? null,
      timestamp: step.timestamp,
      latencyMs: step.latencyMs,
      costUsd: step.costUsd,
      inputSummary: step.inputSummary,
      output: step.output,
      origin: step.origin,
      originReason: step.originReason,
      removedDetail: step.removedDetail ?? null,
    },
  }));
}

/** Shared intro shown above the step list — must stay jargon-free. */
export const JOURNAL_INTRO =
  "The prices come from the listings in this search. A second review has to agree, or we say so.";

/** Intro when the Find review graph is the final decider (not a second check). */
export const JOURNAL_INTRO_GRAPH_DECIDE =
  "The review graph chooses which cars we show from the shortlist. If it cannot finish, we say so and nothing is charged.";

/** Intro when the search found no car: nothing was decided or published. */
export const JOURNAL_INTRO_NO_CAR =
  "The search loop looked for cars that fit the brief and found none, so no car was chosen.";

/** Intro when cars may have been found but the chain stopped before a verdict (triage failed, and similar). */
export const JOURNAL_INTRO_NO_VERDICT =
  "No verdict was made, so no car was chosen.";

function journalClaimsSearchFoundNone(detail: string | null | undefined): boolean {
  const text = detail ?? "";
  if (/triage graph failed|no verdict was made|did not return a valid shortlist|screen graph is not configured|stopped before a (?:review|verdict)/i.test(text)) {
    return false;
  }
  return /the search found no cars|looked for cars that fit the brief and found none/i.test(text);
}

export function journalIntroFor(journal: {
  secondCheck?: {
    role?: string | null;
    noCar?: boolean;
    stoppedBeforeReview?: boolean;
    detail?: string | null;
  } | null;
}): string {
  if (journal.secondCheck?.noCar) {
    if (journal.secondCheck.stoppedBeforeReview) return JOURNAL_INTRO_NO_VERDICT;
    if (journalClaimsSearchFoundNone(journal.secondCheck.detail)) return JOURNAL_INTRO_NO_CAR;
    return JOURNAL_INTRO_NO_VERDICT;
  }
  const role = journal.secondCheck?.role;
  if (role === "graph_decide" || role === "graph_fallback") return JOURNAL_INTRO_GRAPH_DECIDE;
  return JOURNAL_INTRO;
}

export function journalServUsedLabel(journal: {
  servUsed: boolean;
  secondCheck?: {
    role?: string | null;
    noCar?: boolean;
    noPick?: boolean;
    stoppedBeforeReview?: boolean;
    detail?: string | null;
  } | null;
}): string | null {
  if (journal.secondCheck?.noCar) {
    if (journal.secondCheck.stoppedBeforeReview || !journalClaimsSearchFoundNone(journal.secondCheck.detail)) {
      return "no verdict was made";
    }
    return "no car to decide on";
  }
  if (!journal.servUsed) return "calculated checks only";
  const role = journal.secondCheck?.role;
  if (role === "graph_decide") return "the review graph decided";
  if (role === "graph_fallback") {
    return "no car was published";
  }
  return "a review step ran";
}

/** Concatenated main-view text for tests and scrubbing (includes origin markers). */
export function journalMainText(journal: ServDecisionJournalView): string {
  const parts = [
    journal.title,
    JOURNAL_INTRO,
    ...journal.steps.flatMap((step, i) => [
      formatJournalStepSentences(step, { laterFinalDecision: laterFinalDecisionAt(journal.steps, i) }),
      formatJournalOriginMarker(step),
    ]),
    formatJournalSecondCheckSentences(journal.secondCheck),
  ];
  return parts.join(" ");
}

/** Buyer-facing labeled provenance lines. Skip internal labels like graph step counts. */
const BUYER_PROVENANCE_LABELS = new Set([
  "Decided by",
  "Hard limits",
  "Shortlist",
  "Search loop's tentative pick",
  "Code rule",
  "Safety rule",
  "Market comps",
  // Live Find 24: the free checks code ran for the compared cars were recorded but never shown.
  "Checks on compared cars",
  "Seller pages",
  "Graph review",
  "Ranking",
  "Offer",
]);

export function formatJournalProvenanceLines(
  notes: ReadonlyArray<{ label: string; text: string }> | null | undefined,
  /** The reason paragraph already shown above; a line that repeats it is dropped. */
  reason?: string | null,
): Array<{ label: string; text: string }> {
  if (!notes?.length) return [];
  const out: Array<{ label: string; text: string }> = [];
  const norm = (value: string) => value.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "").toLowerCase();
  const shownReason = reason ? norm(reason) : "";
  const seen = new Set<string>();
  for (const note of notes) {
    if (!BUYER_PROVENANCE_LABELS.has(note.label)) continue;
    const text = (note.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    // Each sentence once, whatever its label, and never a copy of the reason paragraph.
    const key = norm(text);
    if (shownReason && (shownReason === key || shownReason.includes(key))) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: note.label, text });
  }
  return out;
}

/** The review-graph trail step, when one was recorded. */
export function graphDecisionTrailFromVerdict(verdict: { serv_steps?: Array<{ decided: string; why: string; notes?: Array<{ label: string; text: string }> | null }> } | null | undefined) {
  const steps = verdict?.serv_steps ?? [];
  return (
    steps.find((step) => Array.isArray(step.notes) && step.notes.length > 0) ??
    steps.find((step) => /Decided by the review graph/i.test(step.decided)) ??
    null
  );
}
