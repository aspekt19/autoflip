/**
 * Map a successful resale-agent loop result onto the settle / job delivery shape.
 */
import { emptyAgentVerdict } from "@/domain/agent-verdict-schema";
import { joinChosenListing } from "@/domain/join-chosen-listing";
import {
  appendJournalStep,
  emptyResaleJournal,
  type ResaleDecisionJournal,
} from "@/domain/resale-decision-journal";
import { findChainNoPickCopy } from "@/domain/find-chain-copy";
import { resaleBuyerCopy, resaleCardCopy } from "@/domain/resale-outcome";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import {
  RESALE_EVIDENCE_SOURCES,
  evaluateEvidenceGate,
  evidenceJournalFromAgentJournal,
  formatSourcesCheckedLine,
  type EvidenceSourceRow,
} from "@/domain/serv-evidence-gate";
import type { ResaleSearchOkBody } from "@/server/resale-search";
import type { ResaleSettleCheckpoint } from "@/server/resale-settle-serv";
import type { ResaleAgentLoopResult } from "./loop";
import { summarizeResaleAgentJournal } from "./loop";
import { modelSentForProvenance, servStepsFromJournalCalls } from "@/server/serv/graph-call-provenance";


const GRAPH_STEP_KIND: Record<string, "plan_search" | "triage"> = {
  intake: "plan_search",
  R_INTAKE: "plan_search",
  search: "plan_search",
  R_SEARCH: "plan_search",
  triage: "triage",
  R_TRIAGE: "triage",
};

/** One shopper-journal row per graph the search loop actually called (intake, search, triage). */
function appendGraphJournalSteps(
  journal: import("@/domain/resale-decision-journal").ResaleDecisionJournal,
  agentJournal: readonly {
    kind?: string;
    step?: string | null;
    graphName?: string | null;
    graphId?: string | null;
    model?: string | null;
    responseId?: string | null;
    runId?: string | null;
    callKind?: string | null;
    retried?: boolean;
  }[],
  reviewVins: readonly string[],
  recordedAt: string,
): import("@/domain/resale-decision-journal").ResaleDecisionJournal {
  const groups: Array<{
    key: string;
    kind: "plan_search" | "triage";
    name: string;
    last: (typeof agentJournal)[number];
    calls: number;
    retried: boolean;
  }> = [];
  const index = new Map<string, number>();
  for (const entry of agentJournal) {
    if (entry.kind && entry.kind !== "serv") continue;
    const name = (entry.graphName ?? entry.step ?? "").trim();
    if (!name) continue;
    const kind = GRAPH_STEP_KIND[name] ?? (name.endsWith("TRIAGE") || name === "triage" ? "triage" : "plan_search");
    const key = name;
    const i = index.get(key);
    if (i == null) {
      index.set(key, groups.length);
      groups.push({ key, kind, name, last: entry, calls: 1, retried: entry.retried === true });
    } else {
      groups[i]!.last = entry;
      groups[i]!.calls += 1;
      groups[i]!.retried = groups[i]!.retried || entry.retried === true;
    }
  }
  let out = journal;
  for (const g of groups) {
    const model = modelSentForProvenance({ journalModel: g.last.model, graphId: g.last.graphId ?? g.last.model });
    const whyParts = [
      g.calls > 1 ? `${g.calls} calls` : (g.last.callKind ? `${g.last.callKind} run` : null),
      g.retried ? "retried once after an unbilled 502" : null,
    ].filter((part): part is string => Boolean(part));
    const inputs =
      g.kind === "triage" && reviewVins.length
        ? reviewVins.slice(0, 16).map((vin) => `vin:${vin}`)
        : [];
    out = appendJournalStep(out, {
      kind: g.kind,
      actor: "SERV",
      decided: `SERV graph ${g.name}`,
      why: whyParts.join("; ") || "SERV graph call recorded.",
      inputsUsed: inputs,
      changed: g.kind === "triage" ? (reviewVins.length ? `picked=${reviewVins.length}` : "picked=0") : null,
      model,
      graphName: g.name,
      responseId: g.last.responseId ?? null,
      runId: g.last.runId ?? null,
      recordedAt,
      rejected: null,
      countServCall: false,
    });
  }
  return out;
}

function sourcesCheckedFromResaleAgent(
  agent: Extract<ResaleAgentLoopResult, { ok: true }>,
): Record<string, EvidenceSourceRow[]> {
  const listings = new Map<string, { vin: string; year: number; make: string; model: string }>();
  for (const [vin, listing] of agent.listingsByVin) {
    listings.set(vin.toUpperCase(), {
      vin: vin.toUpperCase(),
      year: listing.year,
      make: listing.make,
      model: listing.model,
    });
  }
  const gate = evaluateEvidenceGate({
    picks: agent.verdict.picks,
    listingsByVin: listings,
    journal: evidenceJournalFromAgentJournal(agent.journal),
    requiredSources: RESALE_EVIDENCE_SOURCES,
    repairAlreadySent: true,
  });
  // The card's profit is code-computed at decision time from every listing the loop saw. When the
  // loop's own get_flip_pnl call came back empty (it ran before the same-model listings arrived),
  // the published row still has a profit: the source line says so instead of "Flip P&L (empty)".
  const byVin: Record<string, EvidenceSourceRow[]> = {};
  for (const [vin, rows] of Object.entries(gate.byVin)) {
    const pnl = agent.pnlByVin.get(vin.toUpperCase());
    const priced = pnl != null && pnl.profitMidUsd != null;
    byVin[vin] = priced
      ? rows.map((row) => (row.source === "flip_pnl" && row.status !== "checked" ? { ...row, status: "checked" } : row))
      : rows;
  }
  return byVin;
}

function confidenceLabel(c: "high" | "medium" | "low"): "High" | "Medium" | "Low" {
  if (c === "high") return "High";
  if (c === "medium") return "Medium";
  return "Low";
}

function candidatesFromAgent(
  agent: Extract<ResaleAgentLoopResult, { ok: true }>,
): ResaleCandidatePnl[] {
  const ordered: ResaleCandidatePnl[] = [];
  const seen = new Set<string>();
  for (const pick of agent.verdict.picks) {
    const vin = pick.vin.toUpperCase();
    const pnl = agent.pnlByVin.get(vin);
    if (!pnl || seen.has(vin)) continue;
    seen.add(vin);
    ordered.push(pnl);
  }
  for (const [vin, pnl] of agent.pnlByVin) {
    if (seen.has(vin)) continue;
    seen.add(vin);
    ordered.push(pnl);
    if (ordered.length >= 12) break;
  }
  return ordered;
}

/**
 * Build delivery + settle checkpoint the Resale job / UI already understand.
 */
export function mapResaleAgentLoopToSettle(input: {
  agent: Extract<ResaleAgentLoopResult, { ok: true }>;
  searchInput: ResaleSearchInput;
  priorJournal?: ResaleDecisionJournal | null;
  providerQueriesUsed?: number;
  scope?: string | null;
  /** When the review graph decided: the search loop's own pick and summary, for the loop's journal step. */
  loopOwn?: { pickVin: string | null; summary: string } | null;
}): {
  delivery: ResaleSearchOkBody;
  checkpoint: ResaleSettleCheckpoint;
  candidates: ResaleCandidatePnl[];
} {
  const agent = input.agent;
  const candidates = candidatesFromAgent(agent);
  const actionable = agent.verdict.picks.find((p) => p.action !== "pass") ?? null;
  const topPick = actionable ?? agent.verdict.picks[0] ?? null;
  const verdictAction = actionable?.action ?? "pass";
  const publishedBest = actionable
    ? (agent.pnlByVin.get(actionable.vin.toUpperCase()) ?? null)
    : null;
  const alternatives = candidates
    .filter((c) => c.vin !== publishedBest?.vin)
    .slice(0, 4);

  const counts = summarizeResaleAgentJournal(agent.journal);
  const lastServ = [...agent.journal].reverse().find((e) => e.kind === "serv");
  const lastServId =
    lastServ && lastServ.kind === "serv" ? lastServ.responseId : null;
  const lastServModel =
    lastServ && lastServ.kind === "serv"
      ? modelSentForProvenance({ journalModel: lastServ.model, graphId: lastServ.graphId })
      : null;

  const recordedAt = new Date().toISOString();
  let journal = input.priorJournal ? { ...input.priorJournal, steps: [...input.priorJournal.steps] } : emptyResaleJournal();
  const reviewVins = Array.isArray(agent.reviewVins) ? agent.reviewVins : [];
  journal = appendGraphJournalSteps(journal, agent.journal ?? [], reviewVins, recordedAt);
  if (!journal.steps.some((s) => s.actor === "SERV" && (s.kind === "plan_search" || s.kind === "triage"))) {
    journal = appendJournalStep(journal, {
      kind: "pick",
      actor: "SERV",
      decided: `Agentic Resale loop (${agent.agentMode})`,
      why: `mode=${agent.agentMode}; toolRounds=${agent.toolRounds}; dropped=${agent.droppedPicks.length}. ${input.loopOwn ? input.loopOwn.summary : agent.verdict.summary}`.slice(
        0,
        500,
      ),
      inputsUsed: agent.knownVins.slice(0, 12).map((vin) => `vin:${vin}`),
      changed: input.loopOwn ? (input.loopOwn.pickVin ? `pick=${input.loopOwn.pickVin.toUpperCase()}` : "pass") : publishedBest ? `pick=${publishedBest.vin}` : "pass",
      model: lastServModel,
      responseId: lastServId,
      recordedAt,
      rejected: null,
      countServCall: false,
    });
  }
  // Count real SERV HTTP attempts from the agent journal.
  journal = {
    ...journal,
    servCalls: (input.priorJournal?.servCalls ?? 0) + counts.servCalls,
  };

  for (const relax of agent.relaxedConditions.slice(0, 8)) {
    journal = appendJournalStep(journal, {
      kind: "stop_or_widen",
      actor: "SERV",
      decided: `Relaxed: ${relax.name}`,
      why: relax.why,
      inputsUsed: [],
      changed: null,
      model: lastServModel,
      responseId: lastServId,
      recordedAt: new Date().toISOString(),
      rejected: null,
      countServCall: false,
    });
  }

  const confidence = confidenceLabel(agent.verdict.confidence);
  const sourcesCheckedByVin = sourcesCheckedFromResaleAgent(agent);
  const joinedPick = publishedBest
    ? joinChosenListing(publishedBest.vin, agent.listingsByVin)
    : null;
  const carTitle =
    joinedPick?.label ??
    (publishedBest
      ? `${publishedBest.listing.year} ${publishedBest.listing.make} ${publishedBest.listing.model}`
      : null);
  const buyer = resaleBuyerCopy({
    outcome: publishedBest ? "pick" : "skip",
    action: verdictAction,
    confidence,
    marginUsd:
      publishedBest == null
        ? null
        : publishedBest.profitMidUsd != null
          ? publishedBest.profitMidUsd
          : publishedBest.profitLowUsd,
    thresholdUsd: publishedBest?.targetProfitUsd ?? input.searchInput.targetProfitUsd,
    skipReason:
      input.searchInput.sellWithinDays != null
        ? `No car is estimated to sell within ${input.searchInput.sellWithinDays} days.`
        : "No car was priced below similar listings after costs.",
    reviewNote: publishedBest ? null : findChainNoPickCopy({ found: 0, passedLimits: 0, triagePicked: 0, shortlistCount: 0, shortlistStatus: "triage_empty" }).objection,
    carTitle,
  });

  const agentVerdict = emptyAgentVerdict({
    // Price/miles/VIN label from verified listing join — never SERV prose alone.
    pick: joinedPick
      ? {
          key: joinedPick.vin,
          label: joinedPick.label,
        }
      : publishedBest
        ? {
            key: publishedBest.vin.toUpperCase(),
            label: `${publishedBest.listing.year} ${publishedBest.listing.make} ${publishedBest.listing.model}`,
          }
        : null,
    verdict: publishedBest ? verdictAction : "pass",
    confidence: agent.verdict.confidence,
    reasons: topPick
      ? [{ evidenceId: `car:${topPick.vin.toUpperCase()}`, text: topPick.why }]
      : [{ evidenceId: "agent:summary", text: agent.verdict.summary }],
    risks: [
      ...agent.relaxedConditions.map((r, i) => ({
        evidenceId: `relax:${i}`,
        text: `${r.name}: ${r.why}`,
      })),
      ...agent.verdict.picks
        .filter((p) => Boolean(p.riskNotes?.trim()))
        .map((p) => ({
          evidenceId: `pick-risk:${p.vin.toUpperCase()}`,
          text: p.riskNotes!.trim(),
        })),
    ],
    unknowns: Object.entries(sourcesCheckedByVin)
      .map(([vin, rows]) => {
        const line = formatSourcesCheckedLine(rows);
        return line ? `${vin}: ${line}` : null;
      })
      .filter((line): line is string => Boolean(line)),
    no_serv_step: false,
    serv_steps: servStepsFromJournalCalls(agent.journal ?? []),
    second_pass: {
      status: "not_run",
      action: null,
      objection: "Second check not run: agentic Resale loop path.",
      evidenceIds: [],
      confidenceBefore: null,
      confidenceAfter: null,
    },
    serv_spend: {
      calls: journal.servCalls,
      costNote: `SERV calls this Resale run: ${journal.servCalls} (agentic loop + plan).`,
    },
  });

  const checkpoint: ResaleSettleCheckpoint = {
    phaseCompleted: "shopper",
    journal,
    rankedAll: candidates,
    ordered: candidates,
    shortlist: candidates.slice(0, 8),
    best: publishedBest,
    alternatives,
    verdictAction: publishedBest ? verdictAction : "pass",
    confidence,
    agentVerdict,
    trail: [],
    secondPass: agentVerdict.second_pass!,
    agentConfidence: agent.verdict.confidence,
    ranJudge: false,
    ranDecide: true,
    trace: null,
    proofRecords: [],
    budgetUsd: input.searchInput.budgetUsd,
    timeToSellPref: input.searchInput.timeToSell,
  };

  const delivery: ResaleSearchOkBody = {
    ok: true,
    sample: false,
    chargedCredit: false,
    budgetUsd: input.searchInput.budgetUsd,
    best: publishedBest,
    alternatives,
    verdictAction: publishedBest ? verdictAction : "pass",
    verdictLabel: buyer.verdictLabel,
    confidence,
    reviewNote: publishedBest ? null : findChainNoPickCopy({ found: 0, passedLimits: 0, triagePicked: 0, shortlistCount: 0, shortlistStatus: "triage_empty" }).objection,
    agentVerdict,
    journal,
    proofRecords: [],
    headline: buyer.headline,
    message: buyer.message,
    nextStep: publishedBest
      ? "Review the costs, confirm the title, and inspect the car before you buy."
      : "Raise the budget or clear optional filters, then search again (1 report credit).",
    providerQueriesUsed: input.providerQueriesUsed ?? 0,
    scope: input.scope ?? null,
    emptyReason: publishedBest ? null : "no_flip_candidates",
    // Charge on chosen flip OR documented nothing-fits (agent summary present).
    creditNote: publishedBest
      ? resaleCardCopy.creditNote
      : "No report credit charged — nothing fit; the reserved credit was released.",
    sourcesCheckedByVin,
  };

  return { delivery, checkpoint, candidates };
}
