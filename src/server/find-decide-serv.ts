/**
 * C3 find_decide + C4 find_challenge SERV runner.
 * Published confidence = min(C3, C4, guardrails). Code pick fallback when C3 fails.
 */
import { buildCarDossier, dossierEvidenceIds, type CarDossier } from "@/domain/car-dossier";
import { dossierInputFromCandidate, govFromCandidate } from "@/domain/car-dossier-inputs";
import type { SellerTextResult } from "@/domain/seller-claims";
import type {
  AgentSecondPassResult,
  AgentVerdict,
  AgentVerdictConfidence,
} from "@/domain/agent-verdict-schema";
import {
  applyFindChallengeRevision,
  publishFindDecideConfidence,
  validateFindChallenge,
  validateFindDecide,
  type FindDecide,
  type FindDecideAction,
  type FindDecideConfidence,
  type FindDecideIssue,
  type FindDecideShortlistMeta,
  type ValidateFindDecideResult,
} from "@/domain/find-decide";
import { isAwdDrivetrain } from "@/domain/find-car-consistency";
import {
  alignPublishedConfidence,
  type BestDealCandidate,
  type BestDealResult,
} from "@/domain/find-best-deal";
import type { FindFreeGovReceipt } from "@/domain/find-free-gov";
import { type StructuredNeed } from "@/domain/need";
import { extractServJson, tryExtractServJson } from "@/domain/serv-json";
import type { Listing } from "@/domain/types";
import {
  buildDecisionProofRecord,
  VERDICT_RUBRIC_ID,
  type DecisionProofRecord,
} from "@/domain/decision-proof-record";
import { providerResponseId, providerResponseIdFromCall } from "@/domain/serv-response-id";
import {
  buildFindPickComputedReport,
  publishBestDeal,
} from "@/server/find-settle-serv";
import { FIND_DECIDE_MIN_MS } from "@/domain/route-budget";
import {
  chatCompletionContent,
  profile,
  type ServDeps,
  type ServResult,
} from "@/server/serv";
import {
  findDecideGraphId,
  runServGraph,
  type GraphRunMeta,
  graphInputRejected,
} from "@/server/serv/graph";
import {
  findDecideGraphInputVersion,
  findDecideGraphMaxCars,
  prepareFindDecideGraphRun,
  resolveFindDecideGraphSlots,
} from "@/server/find-decide-graph-input";
import type { DecisionProofGraphRun } from "@/domain/decision-proof-view";
import {
  callStep,
  DECIDE_STOP_MESSAGE,
  logRejectedServAnswer,
  SECOND_CHECK_MISSED,
} from "@/server/serv/call-step";

function receiptEvidenceId(r: FindFreeGovReceipt): string {
  return `${r.checkId}:${r.make}|${r.model}|${r.year}`.toLowerCase();
}

function mapActionToVerdict(action: FindDecideAction): AgentVerdict["verdict"] {
  if (action === "inspect_first") return "needs_inspection";
  return action;
}

/** Never store or show the internal fragment "answer unreadable". */
export function scrubDecideFailureDetail(detail: string | null | undefined): string {
  const text = (detail ?? "").trim();
  if (!text) return "the decision answer could not be read";
  return text
    .replace(/\banswer unreadable\b/gi, "the decision answer could not be read")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function plainDecideFailure(judged: ServResult, issues: FindDecideIssue[]): string {
  if (!judged.ok) {
    if (judged.transportErrorClass === "timeout" || judged.transportErrorClass === "abort") {
      return "timed out before an answer";
    }
    if (judged.httpAttempts === 0) return "timed out before asking";
    if (judged.status === 200) {
      return scrubDecideFailureDetail(judged.error) || "the decision answer could not be read";
    }
    return "the decision service returned an error";
  }
  if (issues.some((issue) => issue.field === "pickKey")) {
    return "blocked by rule: the choice was not one of the cars in this search";
  }
  if (issues.length === 1 && issues[0]?.message) return issues[0].message;
  if (issues.length > 0) return "the decision answer failed validation";
  return "the decision answer could not be read";
}

function parseDecidePayload(
  text: string | null | undefined,
  ctx: {
    shortlistKeys: readonly string[];
    allowedEvidenceIds: ReadonlySet<string>;
    askUsd?: number | null;
    fairValueUsd?: number | null;
    fairValueLowUsd?: number | null;
    fairValueHighUsd?: number | null;
    shortlist?: readonly FindDecideShortlistMeta[];
  },
): { payload: unknown; validated: ValidateFindDecideResult; unparseable: boolean } {
  if (!text?.trim()) {
    return {
      payload: null,
      unparseable: true,
      validated: {
        ok: false,
        issues: [{ field: "decide", message: "the decision answer could not be read" }],
      },
    };
  }
  try {
    const payload = extractServJson(text);
    return {
      payload,
      unparseable: false,
      validated: validateFindDecide(payload, ctx),
    };
  } catch {
    return {
      payload: null,
      unparseable: true,
      validated: {
        ok: false,
        issues: [{ field: "decide", message: "the decision answer could not be read" }],
      },
    };
  }
}

export { parseFindDecideGraphOutput } from "@/domain/find-decide-graph-output";
import { parseFindDecideGraphOutput } from "@/domain/find-decide-graph-output";
import { priceRiskFor } from "@/domain/price-risk";

function emptySecondPass(
  objection: string,
  status: AgentSecondPassResult["status"] = "not_run",
): AgentSecondPassResult {
  return {
    status,
    action: null,
    objection,
    evidenceIds: [],
    confidenceBefore: null,
    confidenceAfter: null,
  };
}

/**
 * The price comparison's firmness in plain words, for the dossier and the fact sheet: rough when some similar
 * listings' trims could not be lined up, and how many same-model listings were left out as a different configuration.
 */
export function comparisonQuality(report: { fairConfidence?: string | null; compTrimUncertain?: boolean; compLeftOut?: Record<string, number> }): string | null {
  const bits: string[] = [];
  if (report.compTrimUncertain) bits.push("ROUGH: some similar listings' trims could not be lined up with this car's, so this value is not firm");
  else if (report.fairConfidence === "rough") bits.push("ROUGH: the similar listings vary widely or their history is incomplete");
  const left = Object.entries(report.compLeftOut ?? {}).filter(([, n]) => n > 0);
  const total = left.reduce((sum, [, n]) => sum + n, 0);
  if (total > 0) {
    bits.push(`${total} same-model listing${total === 1 ? " was" : "s were"} left out as a different configuration (${left.map(([k, n]) => `${n} ${k}`).join(", ")})`);
  }
  return bits.length ? `${bits.join(". ")}.` : null;
}

/** Code-computed fact sheet shared by the two-call decide, the decide graph and the loop second check. */
export function buildFindDecideFacts(input: {
  peers: readonly BestDealCandidate[];
  receipts: readonly FindFreeGovReceipt[];
  marketPool: readonly Listing[];
  /** What the seller's page said, by car key (see car-dossier-enrich.ts). A car without an entry is "not checked". */
  sellerText?: ReadonlyMap<string, SellerTextResult>;
}) {
  const peers = [...input.peers];
  const allowedEvidenceIds = new Set<string>();
  for (const row of peers) {
    allowedEvidenceIds.add(`car:${row.key}`);
    if (typeof row.priceUsd === "number") allowedEvidenceIds.add(`ask:${row.key}`);
    allowedEvidenceIds.add(`fair:${row.key}`);
    allowedEvidenceIds.add(`comps:${row.key}`);
  }
  for (const r of input.receipts) allowedEvidenceIds.add(receiptEvidenceId(r));

  const dossiers: CarDossier[] = [];
  const factSheet = peers.map((row) => {
    const report = buildFindPickComputedReport(row, peers, [...input.marketPool]);
    const priceRisk =
      priceRiskFor({
        priceUsd: row.priceUsd,
        fairValueUsd: report.fairValueUsd,
        compCount: report.compSampleSize ?? report.comps.length,
        year: row.year,
        miles: row.miles,
      })?.text ?? null;
    // One dossier per car, from every source we hold. The graph input and the card both read this object.
    const dossier = buildCarDossier(
      dossierInputFromCandidate(row, {
        gov: govFromCandidate(row, report),
        market: {
          fairValueUsd: report.fairValueUsd,
          fairLowUsd: report.fairRangeLowUsd,
          fairHighUsd: report.fairRangeHighUsd,
          compCount: report.compSampleSize ?? report.comps.length,
          priceRisk,
          quality: comparisonQuality(report),
        },
        seller: input.sellerText?.get(row.key) ?? null,
      }),
    );
    dossiers.push(dossier);
    const dossierIds = dossierEvidenceIds(dossier);
    for (const id of dossierIds) allowedEvidenceIds.add(id);
    const mmyReceipts = input.receipts.filter(
      (r) =>
        r.make.toLowerCase() === row.make.toLowerCase() &&
        r.model.toLowerCase() === row.model.toLowerCase() &&
        r.year === row.year,
    );
    const accidents =
      typeof row.accidentCount === "number" && Number.isFinite(row.accidentCount)
        ? Math.max(0, Math.floor(row.accidentCount))
        : null;
    const drivetrain = row.drivetrain?.trim() || null;
    return {
      key: row.key,
      year: row.year,
      make: row.make,
      model: row.model,
      askUsd: row.priceUsd,
      miles: row.miles,
      // Explicit drivetrain + accident facts for SERV (including vPIC-filled drivetrain).
      drivetrain,
      drivetrainConfirmedAwd: isAwdDrivetrain(drivetrain),
      drivetrainSource: drivetrain ? "listing_or_vpic" : "unknown",
      fuel: row.fuel ?? null,
      bodyStyle: null,
      accidentCount: accidents,
      accidentCountReported: accidents,
      cpo: row.cpo ?? null,
      ownerCount: row.ownerCount ?? null,
      distanceMiles: row.distanceMiles ?? null,
      radiusCheck: row.radiusCheck ?? null,
      fairValueUsd: report.fairValueUsd,
      /** How firm the fair value is (live Find 22: the graph took a rough $21,800 at face value for "Buy"). */
      fairValueConfidence: report.fairConfidence ?? null,
      fairValueQuality: comparisonQuality(report),
      fairRangeLowUsd: report.fairRangeLowUsd,
      fairRangeHighUsd: report.fairRangeHighUsd,
      compCount: report.compSampleSize ?? report.comps.length,
      /** Named risk when the ask is far below the comparison (salvage, down payment, bait). */
      priceRisk,
      dossier,
      recallsAvailable: report.recallsAvailable,
      openParkIt: report.openParkIt,
      openParkOutside: report.openParkOutside,
      score: row.score,
      factors: row.factors.slice(0, 8).map((f) => ({ id: f.id, detail: f.detail, points: f.points })),
      freeGov: mmyReceipts.map((r) => ({
        evidenceId: receiptEvidenceId(r),
        checkId: r.checkId,
        status: r.status,
        summary: r.summary,
        riskFacts: r.riskFacts,
        fuelEvidence: r.fuelEvidence,
        vpicDrivetrain: r.vpicSpecs?.drivetrain ?? null,
      })),
      evidenceIds: [
        `car:${row.key}`,
        ...(typeof row.priceUsd === "number" ? [`ask:${row.key}`] : []),
        `fair:${row.key}`,
        `comps:${row.key}`,
        ...mmyReceipts.map(receiptEvidenceId),
        ...dossierIds,
      ],
    };
  });

  const guardrailRules = [
    "Stop-level park-it/park-outside → action ≤ inspect_first and confidence ≤ medium.",
    "Recall data unavailable for the pick → confidence ≤ medium.",
    "Fewer than 3 comps → confidence ≤ medium; word price as limited comparison.",
    "A car whose priceRisk is set (ask under 60% of the fair value) is never a safe buy: name that risk in your reasons; code caps the action at inspect_first and confidence at low.",
    "A buy needs verified facts: with low confidence, or with both accident history and the price comparison unverified, code caps the action at inspect_first.",
    "fairValueUsd null/unknown for the pick → confidence at most medium, and say the price comparison is thin. Low only when the second check did not run.",
    "A fair value whose fairValueQuality starts with ROUGH is not a firm comparison: do not rest a buy on the ask being below it; say it is rough.",
    "Reasons must say why this pick beats the runner-up with concrete fact differences — do not only restate buyer budget/ZIP/years/must-haves.",
    "offerUsd must be ≤ ask and near code fair value when set.",
    "Published confidence = min(C3, C4 revised, guardrail caps).",
  ];

  return { factSheet, allowedEvidenceIds, guardrailRules, dossiers };
}

export type FindDecideFactSheet = ReturnType<typeof buildFindDecideFacts>["factSheet"];

/** JSON run input for find_decide and the decide graph (`{ facts }`). */
export function findDecideInstructions(input: {
  need: StructuredNeed;
  factSheet: FindDecideFactSheet;
  shortlistKeys: readonly string[];
  allowedEvidenceIds: ReadonlySet<string>;
  codeRankedKey: string | null;
  guardrailRules: readonly string[];
}): string {
  return JSON.stringify({
    facts: {
      intent: {
        note: input.need.note ?? null,
        budgetUsd: input.need.budgetUsd ?? null,
        yearMin: input.need.yearMin ?? null,
        yearMax: input.need.yearMax ?? null,
        milesMax: input.need.milesMax ?? null,
        mustHaves: input.need.mustHaves ?? [],
        priorities: input.need.priorities ?? [],
        awdPreference: input.need.awdPreference === true,
      },
      shortlist: input.factSheet,
      shortlistKeys: [...input.shortlistKeys],
      allowedEvidenceIds: [...input.allowedEvidenceIds],
      codeRankedKey: input.codeRankedKey,
      guardrailRules: [
        ...input.guardrailRules,
        "When awdPreference is true, prefer confirmed AWD/4WD (drivetrainConfirmedAwd) over unknown/FWD unless other hard risks dominate.",
        "Use accidentCountReported as a soft risk — do not invent clean history from a zero or null.",
      ],
    },
  });
}

export type FindDecideServResult = {
  bestDeal: BestDealResult;
  decide: FindDecide;
  source: "SERV" | "code";
  agentVerdict: AgentVerdict;
  secondPass: AgentSecondPassResult;
  proofRecords: DecisionProofRecord[];
};

export async function runFindDecideServ(input: {
  need: StructuredNeed;
  bestDeal: BestDealResult;
  shortlistKeys: readonly string[];
  receipts: readonly FindFreeGovReceipt[];
  marketPool?: readonly Listing[];
  servKey?: string | null;
  servBaseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  transportPolicy?: ServDeps["transportPolicy"];
  /** How long this call may wait. The route sets this from the time still left. */
  timeoutMs?: number;
  /** Time left on the route, including this call. A retry runs only when this covers another full wait. */
  remainingMs?: number;
  /**
   * SERV graph id for the decide + challenge graph. `undefined` reads env
   * SERV_GRAPH_FIND_DECIDE_ID; `null` forces the two-call path (eval baseline).
   */
  graphId?: string | null;
}): Promise<FindDecideServResult> {
  const shortlistKeys = [...input.shortlistKeys];
  const rankedByKey = new Map(
    [...(input.bestDeal.allRanked ?? []), ...input.bestDeal.ranked].map((row) => [row.key, row]),
  );
  const shortlistRows: BestDealCandidate[] = shortlistKeys
    .map((key) => rankedByKey.get(key))
    .filter((row): row is BestDealCandidate => Boolean(row))
    .filter((row) => !row.excludedFromPick);
  const peers =
    shortlistRows.length > 0
      ? shortlistRows
      : input.bestDeal.ranked.filter((row) => !row.excludedFromPick);
  const codePick =
    peers.find((row) => !row.excludedFromPick) ??
    input.bestDeal.pick ??
    peers[0] ??
    null;

  const recordedAt = new Date().toISOString();
  const proofRecords: DecisionProofRecord[] = [];
  const { factSheet, allowedEvidenceIds, guardrailRules } = buildFindDecideFacts({
    peers,
    receipts: input.receipts,
    marketPool: input.marketPool ?? [],
  });

  const servKey = input.servKey?.trim() || "";
  let decide: FindDecide | null = null;
  let source: "SERV" | "code" = "code";
  let decideModel: string | null = null;
  let decideResponseId: string | null = null;
  let decideFailureDetail: string | null = null;
  const decideTimeoutMs = input.timeoutMs ?? profile("find_decide").timeoutMs;
  const decideUser = findDecideInstructions({
    need: input.need,
    factSheet,
    shortlistKeys,
    allowedEvidenceIds,
    codeRankedKey: codePick?.key ?? null,
    guardrailRules,
  });

  const shortlistMeta: FindDecideShortlistMeta[] = peers.map((row) => ({
    key: row.key,
    vin: row.vin ?? null,
    year: row.year,
    make: row.make,
    model: row.model,
  }));

  const decideValidateCtx = (pickRow: BestDealCandidate) => {
    const report = buildFindPickComputedReport(pickRow, peers, input.marketPool ?? []);
    return {
      shortlistKeys,
      allowedEvidenceIds,
      askUsd: pickRow.priceUsd ?? null,
      fairValueUsd: report.fairValueUsd ?? null,
      fairValueLowUsd: report.fairRangeLowUsd ?? null,
      fairValueHighUsd: report.fairRangeHighUsd ?? null,
      shortlist: shortlistMeta,
    };
  };

  const pickKeyFromText = (text: string | null | undefined): string => {
    const payload = tryExtractServJson(text);
    if (
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      typeof (payload as { pickKey?: unknown }).pickKey === "string"
    ) {
      return String((payload as { pickKey: string }).pickKey).trim();
    }
    return "";
  };

  const validateDecideText = (text: string) => {
    try {
      const payload = extractServJson(text);
      const pickRow = rankedByKey.get(pickKeyFromText(text)) ?? codePick!;
      const validated = validateFindDecide(payload, decideValidateCtx(pickRow));
      if (validated.ok) return { ok: true as const };
      return { ok: false as const, issues: validated.issues };
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "the decision answer could not be read";
      return { ok: false as const, issues: [{ field: "decide", message }] };
    }
  };

  // Graph Sharding path: one graph run does decide → challenge → keep/revise.
  // Same fact sheet in, same validators out. Any failure falls back to the two-call path below.
  const graphId = input.graphId === undefined ? findDecideGraphId() : input.graphId;
  let graphChallenge: { payload: unknown; meta: GraphRunMeta } | null = null;
  let graphProof: DecisionProofGraphRun | null = null;
  if (
    graphId &&
    servKey &&
    codePick &&
    shortlistKeys.length > 0 &&
    shortlistKeys.length <= findDecideGraphMaxCars(findDecideGraphInputVersion(graphId)) &&
    decideTimeoutMs >= FIND_DECIDE_MIN_MS
  ) {
    // Send the graph its own input schema so the platform runs it as is (no input-mapping call).
    const prepared = prepareFindDecideGraphRun(graphId, {
      need: input.need,
      factSheet,
      shortlistKeys,
      allowedEvidenceIds,
      codeRankedKey: codePick?.key ?? null,
      guardrailRules,
    });
    const graphRun =
      prepared.errors.length > 0
        ? graphInputRejected(graphId, prepared.errors)
        : await runServGraph({
            graphId,
            instructions: JSON.stringify(prepared.input),
            deps: {
              fetch: input.fetchImpl,
              apiKey: servKey,
              baseUrl: input.servBaseUrl,
              timeoutMs: decideTimeoutMs,
            },
          });
    const proofGraph: DecisionProofGraphRun = {
      graphId,
      runId: graphRun.meta.runId,
      steps: graphRun.meta.steps,
    };
    const graphModel = `graph:${graphId}`;
    const graphResponseId = graphRun.meta.runId ?? graphRun.meta.responseId;
    const parsedGraph = graphRun.ok
      ? resolveFindDecideGraphSlots(parseFindDecideGraphOutput(graphRun.text), prepared.slotToKey)
      : null;
    let graphIssues: FindDecideIssue[] = [];
    if (!graphRun.ok) {
      graphIssues = [{ field: "graph", message: graphRun.error }];
    } else if (!parsedGraph) {
      graphIssues = [{ field: "graph", message: "the graph answer could not be read (no pick, action and confidence, or an unknown slot)" }];
    } else {
      const pickRow = rankedByKey.get(
        typeof (parsedGraph.decide as { pickKey?: unknown })?.pickKey === "string"
          ? String((parsedGraph.decide as { pickKey: string }).pickKey).trim()
          : "",
      ) ?? codePick;
      const decideChecked = validateFindDecide(parsedGraph.decide, decideValidateCtx(pickRow));
      const challengeChecked = validateFindChallenge(parsedGraph.challenge, {
        shortlistKeys,
        allowedEvidenceIds,
        shortlist: shortlistMeta,
      });
      if (decideChecked.ok && challengeChecked.ok) {
        decide = decideChecked.decide;
        source = "SERV";
        decideModel = graphModel;
        decideResponseId = providerResponseId(graphResponseId);
        graphChallenge = { payload: parsedGraph.challenge, meta: graphRun.meta };
        graphProof = proofGraph;
        proofRecords.push(
          buildDecisionProofRecord({
            purpose: "find_decide",
            rubricId: VERDICT_RUBRIC_ID,
            status: "ok",
            recordedAt,
            responseId: decideResponseId,
            model: graphModel,
            inputs: {
              shortlistKeys,
              pickKey: decide.pickKey,
              dropped: decideChecked.dropped,
              graph: { graphId, durationMs: graphRun.meta.durationMs },
            },
            verdict: decide.action,
            detail: decide.confidenceWhy,
            rawResponse: graphRun.text,
            graph: proofGraph,
          }),
        );
      } else {
        graphIssues = [
          ...(decideChecked.ok ? [] : decideChecked.issues),
          ...(challengeChecked.ok ? [] : challengeChecked.issues),
        ];
      }
    }
    if (!decide) {
      const detail = scrubDecideFailureDetail(
        graphIssues[0]?.message ?? "the graph answer failed validation",
      );
      console.error(`[choose_car] graph fell back to two-call path: ${detail}`);
      proofRecords.push(
        buildDecisionProofRecord({
          purpose: "find_decide_graph",
          rubricId: VERDICT_RUBRIC_ID,
          status: "failed",
          recordedAt,
          responseId: providerResponseId(graphResponseId),
          model: graphModel,
          inputs: { shortlistKeys, issues: graphIssues.slice(0, 8) },
          detail: `Graph answer not used (${detail}); the two-step decision ran instead.`,
          rawResponse: graphRun.ok ? graphRun.text : null,
          graph: proofGraph,
        }),
      );
    }
  }

  if (decide) {
    // Decided by the graph above.
  } else if (servKey && codePick && shortlistKeys.length > 0 && decideTimeoutMs >= FIND_DECIDE_MIN_MS) {
    const servDeps: ServDeps = {
      fetch: input.fetchImpl,
      apiKey: servKey,
      baseUrl: input.servBaseUrl,
      model: input.model,
      transportPolicy: input.transportPolicy,
      timeoutMs: decideTimeoutMs,
    };
    const step = await callStep({
      profileId: "find_decide",
      user: decideUser,
      critical: true,
      remainingMs: input.remainingMs ?? decideTimeoutMs,
      validate: validateDecideText,
      deps: servDeps,
    });
    const judged = step.result;
    const parsed = parseDecidePayload(
      judged.ok ? judged.text : null,
      decideValidateCtx(rankedByKey.get(pickKeyFromText(judged.ok ? judged.text : null)) ?? codePick),
    );

    const revalidated = parsed.validated;
    const rawResponse =
      chatCompletionContent(judged.proof?.openserv) ?? (judged.ok ? judged.text : null) ?? null;
    decideModel = judged.proof?.modelReported ?? judged.proof?.modelRequested ?? input.model ?? null;
    const providerId =
      typeof judged.proof?.openserv?.id === "string" ? judged.proof.openserv.id : null;
    decideResponseId = providerResponseIdFromCall({
      ok: judged.ok && revalidated.ok,
      id: providerId,
    });
    if (step.status === "ok" && revalidated.ok) {
      decide = revalidated.decide;
      source = "SERV";
      proofRecords.push(
        buildDecisionProofRecord({
          purpose: "find_decide",
          rubricId: VERDICT_RUBRIC_ID,
          status: "ok",
          recordedAt,
          responseId: decideResponseId,
          model: decideModel,
          inputs: {
            shortlistKeys,
            pickKey: decide.pickKey,
            dropped: revalidated.dropped,
            repaired: step.repaired,
          },
          verdict: decide.action,
          detail: decide.confidenceWhy,
          rawResponse,
        }),
      );
    } else {
      const issues =
        step.validationIssues ??
        (revalidated.ok === false ? revalidated.issues : []);
      if (judged.ok && issues.length > 0) {
        logRejectedServAnswer("find_decide", judged.text, issues);
      }
      decideFailureDetail = scrubDecideFailureDetail(plainDecideFailure(judged, issues));
      console.error(`[choose_car] ${decideFailureDetail}`);
      const failedId = providerResponseId(providerId);
      proofRecords.push(
        buildDecisionProofRecord({
          purpose: "find_decide",
          rubricId: VERDICT_RUBRIC_ID,
          status: "failed",
          recordedAt,
          responseId: failedId,
          model: decideModel,
          inputs: {
            shortlistKeys,
            issues,
            repaired: step.repaired,
          },
          detail: decideFailureDetail,
          rawResponse,
        }),
      );
      // Stopped / unreadable decide is not a decision. Do not publish a code verdict.
      if (!judged.ok || step.status === "stopped" || parsed.unparseable || !revalidated.ok) {
        return {
          bestDeal: input.bestDeal,
          decide: {
            pickKey: "",
            action: "pass",
            confidence: "low",
            confidenceWhy: decideFailureDetail,
            reasons: [],
            watchOuts: [],
            askSeller: [],
            alternatives: [],
            offerUsd: null,
          },
          source: "code",
          agentVerdict: {
            schemaVersion: "lemonless.agent_verdict.v1",
            verdict: null,
            confidence: "low",
            pick: null,
            reasons: [],
            risks: [],
            unknowns: [DECIDE_STOP_MESSAGE],
            serv_steps: [],
            no_serv_step: true,
            second_pass: emptySecondPass(decideFailureDetail),
            multipath: null,
            vs_cheapest: null,
            serv_spend: null,
          },
          secondPass: emptySecondPass(decideFailureDetail, "unavailable"),
          proofRecords,
        };
      }
    }
  } else {
    decideFailureDetail = !servKey
      ? null
      : !codePick || shortlistKeys.length === 0
        ? "there was no shortlist to decide"
        : "timed out before asking";
    if (servKey) console.error(`[choose_car] ${decideFailureDetail}`);
    proofRecords.push(
      buildDecisionProofRecord({
        purpose: "find_decide",
        rubricId: VERDICT_RUBRIC_ID,
        status: servKey ? "failed" : "skipped_no_key",
        recordedAt,
        inputs: { shortlistKeys },
        detail: servKey
          ? decideFailureDetail ?? "timed out before asking"
          : "SERV_API_KEY not configured — code pick.",
      }),
    );
  }

  if (!decide && codePick) {
    decide = {
      pickKey: codePick.key,
      action: "negotiate",
      confidence: "low",
      confidenceWhy: "SERV did not decide this one.",
      reasons: [
        {
          text: codePick.factors[0]?.detail || "Leading on the code score among the shortlist.",
          evidenceIds: [`car:${codePick.key}`],
        },
      ],
      watchOuts: [],
      askSeller: codePick.sellerQuestions.slice(0, 4),
      alternatives: shortlistRows
        .filter((row) => row.key !== codePick.key)
        .slice(0, 3)
        .map((row) => ({ key: row.key, whyNot: "Not the code ranking leader." })),
      offerUsd: null,
    };
    source = "code";
  }

  if (!decide || !codePick) {
    // Empty inventory — return the input bestDeal unchanged.
    return {
      bestDeal: input.bestDeal,
      decide: {
        pickKey: "",
        action: "pass",
        confidence: "low",
        confidenceWhy: "No cars to decide among.",
        reasons: [],
        watchOuts: [],
        askSeller: [],
        alternatives: [],
        offerUsd: null,
      },
      source: "code",
      agentVerdict: {
        schemaVersion: "lemonless.agent_verdict.v1",
        verdict: null,
        confidence: "low",
        pick: null,
        reasons: [],
        risks: [],
        unknowns: [
          servKey && codePick
            ? "Our AI couldn't finish this decision; no credit used."
            : "No cars matched. Nothing was charged for a verdict.",
        ],
        serv_steps: [],
        no_serv_step: true,
        second_pass: emptySecondPass("No cars to decide among."),
        multipath: null,
        vs_cheapest: null,
        serv_spend: null,
      },
      secondPass: emptySecondPass("No cars to decide among."),
      proofRecords,
    };
  }

  // C4 challenge
  let challengeAgree = true;
  let secondPass: AgentSecondPassResult = emptySecondPass(
    servKey ? "Second review not required yet." : "Second check not run: SERV_API_KEY not configured.",
    servKey ? "not_run" : "skipped_no_key",
  );
  let revisedConfidence: FindDecideConfidence | null = null;

  if (servKey && source === "SERV") {
    const fromGraph = graphChallenge !== null;
    const challengeStep = graphChallenge
      ? null
      : await callStep({
      profileId: "find_challenge",
      critical: false,
      user: JSON.stringify({
        facts: {
          shortlist: factSheet,
          shortlistKeys,
          allowedEvidenceIds: [...allowedEvidenceIds],
          decide,
          guardrailRules,
        },
      }),
      deps: {
        fetch: input.fetchImpl,
        apiKey: servKey,
        baseUrl: input.servBaseUrl,
        model: input.model,
        transportPolicy: input.transportPolicy,
        timeoutMs: profile("find_challenge").timeoutMs,
      },
    });
    const challenged = challengeStep?.result ?? null;
    if (challengeStep?.degraded) {
      decide = { ...decide, confidence: "low" };
    }
    let payload: unknown = null;
    if (graphChallenge) {
      payload = graphChallenge.payload;
    } else if (challenged?.ok && challenged.text?.trim()) {
      payload = tryExtractServJson(challenged.text);
    }
    const validated = validateFindChallenge(payload, {
      shortlistKeys,
      allowedEvidenceIds,
      shortlist: shortlistMeta,
    });
    const rawResponse = fromGraph
      ? JSON.stringify(payload)
      : (challenged
          ? chatCompletionContent(challenged.proof?.openserv) ?? (challenged.ok ? challenged.text : null)
          : null) ?? null;
    const challengeModel = fromGraph
      ? decideModel
      : challenged?.proof?.modelReported ?? challenged?.proof?.modelRequested ?? input.model ?? null;
    const challengeResponseId = fromGraph
      ? decideResponseId
      : providerResponseIdFromCall({
          ok: Boolean(challenged?.ok) && validated.ok,
          id: typeof challenged?.proof?.openserv?.id === "string" ? challenged.proof.openserv.id : null,
        });
    if (validated.ok) {
      decide = applyFindChallengeRevision(decide, validated.challenge);
      challengeAgree = validated.challenge.agree;
      revisedConfidence = validated.challenge.revised.confidence;
      secondPass = {
        status: validated.challenge.agree ? "agreed" : "disagreed",
        action: mapActionToVerdict(decide.action) as AgentSecondPassResult["action"],
        objection: validated.challenge.agree
          ? "Second review agreed with the pick."
          : validated.challenge.issues[0]?.text || "Second review revised the pick.",
        evidenceIds: validated.challenge.issues.flatMap((issue) => issue.evidenceIds).slice(0, 8),
        confidenceBefore: decide.confidence as AgentVerdictConfidence,
        confidenceAfter: decide.confidence as AgentVerdictConfidence,
      };
      proofRecords.push(
        buildDecisionProofRecord({
          purpose: "find_challenge",
          rubricId: VERDICT_RUBRIC_ID,
          status: "ok",
          recordedAt,
          responseId: challengeResponseId,
          model: challengeModel,
          inputs: {
            agree: validated.challenge.agree,
            dropped: validated.dropped,
          },
          verdict: decide.action,
          detail: secondPass.objection ?? "",
          rawResponse,
          graph: fromGraph ? graphProof : null,
        }),
      );
    } else {
      decide = { ...decide, confidence: "low" };
      secondPass = emptySecondPass(SECOND_CHECK_MISSED, "unavailable");
      proofRecords.push(
        buildDecisionProofRecord({
          purpose: "find_challenge",
          rubricId: VERDICT_RUBRIC_ID,
          status: "failed",
          recordedAt,
          responseId: null,
          model: challengeModel,
          inputs: { issues: validated.ok === false ? validated.issues : [] },
          detail: SECOND_CHECK_MISSED,
          rawResponse,
          graph: fromGraph ? graphProof : null,
        }),
      );
    }
  }

  if (secondPass.status !== "agreed" && secondPass.status !== "disagreed" && decide.confidence !== "low") {
    decide = {
      ...decide,
      confidence: "low",
      confidenceWhy: "A second check did not run, so confidence is Low.",
    };
  }

  // SERV's car is the published car; code never swaps it (it only caps action/confidence below).
  const pick = rankedByKey.get(decide.pickKey) ?? codePick;
  const pickReport = buildFindPickComputedReport(pick, peers, input.marketPool ?? []);
  const hasStop = Boolean(pickReport.openParkIt || pickReport.openParkOutside);
  const recallsUnavailable = !pickReport.recallsAvailable;
  const published = publishFindDecideConfidence({
    c3: decide.confidence,
    c4Revised: challengeAgree ? null : revisedConfidence,
    action: decide.action,
    hasStopRecall: hasStop,
    recallsUnavailable,
    compCount: pickReport.compSampleSize ?? pickReport.comps.length,
    fairValueUsd: pickReport.fairValueUsd ?? null,
    priceUsd: pick.priceUsd,
    year: pick.year,
    miles: pick.miles,
    accidentCount: pick.accidentCount ?? null,
    evidenceSettled: true,
    secondCheckMissed: secondPass.status !== "agreed" && secondPass.status !== "disagreed",
  });
  decide = { ...decide, confidence: published.confidence, action: published.action };

  const publishedBestDeal = alignPublishedConfidence(
    publishBestDeal({
      bestDeal: {
        ...input.bestDeal,
        evidenceSettled: true,
        settlementNote: "Public checks and the decision are finished.",
      },
      pick,
      confidence: published.confidence,
      actor: source,
      servNote: decide.confidenceWhy,
      confidenceCapReason: published.reasons.at(-1) ?? null,
    }),
    published.confidence,
    published.reasons.at(-1) ?? decide.confidenceWhy,
  );

  const pickLabel = `${pick.year} ${pick.make} ${pick.model}`;
  const agentVerdict: AgentVerdict = {
    schemaVersion: "lemonless.agent_verdict.v1",
    verdict: mapActionToVerdict(decide.action),
    confidence: decide.confidence,
    pick: { key: pick.key, label: pickLabel },
    reasons: decide.reasons.map((line) => ({
      evidenceId: line.evidenceIds[0] ?? `car:${pick.key}`,
      text: line.text,
    })),
    risks: decide.watchOuts.map((line) => ({
      evidenceId: line.evidenceIds[0] ?? `car:${pick.key}`,
      text: line.text,
    })),
    unknowns: decide.askSeller.slice(0, 4),
    serv_steps: [
      {
        decided:
          source === "SERV"
            ? `SERV picked ${pickLabel}.`
            : "SERV did not decide this one.",
        why: decide.confidenceWhy,
        changed: null,
        model: decideModel,
        responseId: decideResponseId,
        recordedAt,
      },
      ...(published.capped
        ? [
            {
              decided: published.reasons[0] ?? "Confidence capped by guardrails.",
              why: "Published confidence = min(C3, C4, guardrail caps).",
              changed: "Published confidence adjusted.",
              model: decideModel,
              responseId: decideResponseId,
              recordedAt,
            },
          ]
        : []),
    ],
    no_serv_step: source !== "SERV",
    second_pass: secondPass,
    multipath: null,
    vs_cheapest: null,
    serv_spend: null,
  };

  return {
    bestDeal: publishedBestDeal,
    decide,
    source,
    agentVerdict,
    secondPass,
    proofRecords,
  };
}
