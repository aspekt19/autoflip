/**
 * Documented agent verdict JSON schema for Find / Check / report / future agent API.
 *
 * Numbers and evidence come from code. The model may choose pick/verdict/confidence
 * language only when every claim cites an evidence id that appears in the supplied set.
 * Consumer UI must never invent trail steps; if a run had no agent step, say so plainly.
 */

import type { DossierCardView } from "./car-dossier";
import type { DecisionAction } from "./decision-action";
import type { FindChoiceConfidence } from "./find-close-call";

export const AGENT_VERDICT_SCHEMA_VERSION = "lemonless.agent_verdict.v1" as const;

export type AgentVerdictConfidence = FindChoiceConfidence;

export type AgentEvidenceRef = {
  /** Stable id from the run's evidence set (check id, receipt id, flag id, etc.). */
  evidenceId: string;
  text: string;
};

export type AgentTrailStep = {
  /**
   * Structured buyer trail — not a raw hop dump.
   * decided → why → changed (null when nothing moved).
   */
  decided: string;
  why: string;
  changed: string | null;
  /** Optional evidence ids supporting this step. */
  evidenceIds?: string[];
  /** SERV model when this step came from a recorded agent call. */
  model?: string | null;
  /** OpenSERV response id when the provider returned one. */
  responseId?: string | null;
  /** Graph run id (OpenServ request id) when this call was a graph run. */
  runId?: string | null;
  /** Whether this HTTP call started a new graph run or resumed a paused one. */
  callKind?: "new" | "resume" | null;
  /** True when the unbilled new-run 502 retry fired for this call. */
  retried?: boolean;
  /** ISO timestamp when the call was recorded. */
  recordedAt?: string | null;
  /** Raw SERV response for this step when recorded — never invent. */
  rawResponse?: string | null;
  /**
   * Provenance for "How this decision was made": labeled lines such as
   * who decided, how many shortlisted cars were sent, and the loop's tentative pick (once).
   * The `why` field is the decision reason only — do not repeat these lines there.
   */
  notes?: Array<{ label: string; text: string }> | null;
};

export type AgentMultipathPathId = "price_first" | "risk_first" | "total_cost_first";

export type AgentMultipathPath = {
  id: AgentMultipathPathId;
  label: string;
  pickKey: string | null;
  pickLabel: string | null;
  summary: string;
  evidenceIds: string[];
};

export type AgentMultipathResult = {
  paths: AgentMultipathPath[];
  reconciliation: string;
  finalPickKey: string | null;
  finalPickLabel: string | null;
  /** serv = a separate agent call returned the paths. code = ranked from recorded asks and checks. */
  source: "serv" | "code";
};

export type AgentSecondPassStatus =
  | "agreed"
  | "disagreed"
  | "skipped_no_budget"
  | "skipped_no_key"
  | "ignored_malformed"
  | "ignored_no_evidence"
  | "unavailable"
  | "not_run";

export type AgentSecondPassResult = {
  status: AgentSecondPassStatus;
  /** Challenger's action when parsed and evidence-backed (or agreed). */
  action: Exclude<DecisionAction, "withheld"> | null;
  /**
   * Buyer-facing note. On unavailable, a short label only
   * (`Second check unavailable: <reason>`) — never the raw upstream dump.
   */
  objection: string | null;
  /**
   * Optional raw upstream / diagnostic dump for a collapsible UI field.
   * Never invent; omit or null when nothing was recorded.
   */
  rawDump?: string | null;
  evidenceIds: string[];
  confidenceBefore: AgentVerdictConfidence | null;
  confidenceAfter: AgentVerdictConfidence | null;
  /** SERV profile that produced this second check when known (e.g. resale_challenge). */
  profile?: string | null;
  /** Graph model id (`graph:gr_…`) when the review graph made the final decision. */
  model?: string | null;
  /** Graph name (R_DECIDE, F_DECIDE) when this is a graph decision, not a second check. */
  graphName?: string | null;
  /** Upstream response id for the challenge or graph call — cite in UI when agreed/disagreed. */
  responseId?: string | null;
  /** Graph run id when it differs from responseId. */
  runId?: string | null;
  /** Find: the search produced no shortlist, so nothing was decided and no pick exists to publish. */
  noCar?: boolean;
  /** Cars were found (or a later graph failed) but the chain stopped before a verdict. */
  stoppedBeforeReview?: boolean;
};

export type AgentServSpend = {
  /** Paid agent calls recorded for this run (Find hop count or report profile calls). */
  calls: number;
  /** Plain cost note when a figure was recorded; otherwise null. Never invent a dollar amount. */
  costNote: string | null;
};

/**
 * Canonical verdict object exported for UI and future agent API.
 * Field names are stable; prefer snake_case mirrors in JSON export.
 */
export type AgentVerdict = {
  schemaVersion: typeof AGENT_VERDICT_SCHEMA_VERSION;
  pick: { key: string; label: string } | null;
  verdict: DecisionAction | null;
  reasons: AgentEvidenceRef[];
  risks: AgentEvidenceRef[];
  confidence: AgentVerdictConfidence | null;
  unknowns: string[];
  /** Structured trail: what the agent decided → why → what changed. */
  serv_steps: AgentTrailStep[];
  second_pass: AgentSecondPassResult | null;
  multipath: AgentMultipathResult | null;
  /** One-line comparison vs just picking the cheapest usable ask. */
  vs_cheapest: string | null;
  serv_spend: AgentServSpend | null;
  /** True when this run never invoked an agent step. */
  no_serv_step: boolean;
  /** The picked car's evidence dossier as the card shows it: key facts with sources, seller claims, conflicts, not checked. */
  dossier?: DossierCardView | null;
  /**
   * The review graph's own ranking of the cars it was given (v4 graphs), best first, each with its reason.
   * Absent when the graph gave none or its ranking failed validation (then the trail says why).
   */
  ranking?: Array<{ key: string; rank: number; reason: string | null }> | null;
  /**
   * The example offer shown with the pick (never a seller quote): the graph's when it validated, else the one our
   * profit math uses, with the note saying which and why.
   */
  offer?: { usd: number; reason: string | null; source: "graph" | "code"; note: string | null } | null;
  /** How many of the eligible cars the review graph reviewed (group rounds + final when there were more than five). */
  review?: {
    reviewed: number;
    eligible: number;
    note: string;
    /** VINs a graph round judged. */
    reviewedKeys: string[];
    /** VINs that reached the final round (empty when there was a single round). */
    finalistKeys: string[];
    /**
     * The screening model's own documented choice (live Flip 11): it read every eligible car in one call and chose the
     * shortlist, with a reason per car and a note on the rest. Null/absent when no screening ran.
     */
    screen?: ResaleScreenSummary | null;
    /** Shortlisted cars set aside before the review graph: the hard limit, the exact late fact and its source. */
    setAside?: Array<{ key: string; car: string | null; reason: string; fact: string | null; source: string | null; stage?: "after_shortlist" | "between_rounds" }>;
    /** Dollar figures in the screening and graph prose that contradict the computed figures (live Flip 14). */
    numberChecks?: {
      retry: "none" | "used" | "failed";
      lines: Array<{ key: string; where: string; line: string; amountUsd: number; meaning: string; computed: number[] }>;
    };
    /** Every graph round as it ran: ids, status, attempts, times and the exact failure. */
    rounds?: Array<{
      kind: "group" | "final" | "single";
      level: number;
      index: number | null;
      keys: string[];
      status: "ok" | "failed";
      responseId: string | null;
      responseIds: string[];
      attempts: number;
      pickKey: string | null;
      reason: string | null;
      firstFailure: string | null;
      durationMs: number | null;
      attemptTimes: Array<{ timeoutMs: number; durationMs: number }>;
      /** The graph's own written reason and ranking for this round, as written (absent on older runs). */
      written?: { why: string | null; ranking: Array<{ key: string; rank: number; reason: string | null }> | null } | null;
    }>;
  } | null;
};

/** JSON Schema (draft-07 style) for documentation and future agent API validation. */
export type ResaleScreenTargetDrop = {
  key: string;
  profitHighUsd: number;
  targetUsd: number;
  line: string;
};

export type ResaleScreenSummary =
  | {
      ok: true;
      read: number;
      eligible: number;
      /** In the model's order; `car` is the car's name (year, make, model, ask) when known. */
      shortlist: Array<{ key: string; reason: string; car?: string | null }>;
      others: string;
      ignoredKeys: string[];
      droppedForTarget?: ResaleScreenTargetDrop[];
      responseId: string | null;
      durationMs: number;
    }
  | {
      ok: false;
      read: number;
      eligible: number;
      reason: string;
      responseId: string | null;
      durationMs: number;
      limit?: "profit_target";
      droppedForTarget?: ResaleScreenTargetDrop[];
    };

export const AGENT_VERDICT_JSON_SCHEMA = {
  $id: "https://lemonless.app/schemas/agent-verdict.v1.json",
  title: "LemonlessAgentVerdict",
  description:
    "Documented agent verdict for Find shortlist picks and Check/report shopper actions. Claims must cite evidence ids from the run. Exported for future agent API use.",
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "pick",
    "verdict",
    "reasons",
    "risks",
    "confidence",
    "unknowns",
    "serv_steps",
    "second_pass",
    "multipath",
    "vs_cheapest",
    "serv_spend",
    "no_serv_step",
  ],
  properties: {
    schemaVersion: { type: "string", const: AGENT_VERDICT_SCHEMA_VERSION },
    pick: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["key", "label"],
          properties: {
            key: { type: "string" },
            label: { type: "string" },
          },
        },
      ],
    },
    verdict: {
      oneOf: [
        { type: "null" },
        {
          type: "string",
          enum: ["buy", "negotiate", "pass", "needs_inspection", "withheld"],
        },
      ],
    },
    reasons: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId", "text"],
        properties: {
          evidenceId: { type: "string" },
          text: { type: "string" },
        },
      },
    },
    risks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId", "text"],
        properties: {
          evidenceId: { type: "string" },
          text: { type: "string" },
        },
      },
    },
    confidence: {
      oneOf: [{ type: "null" }, { type: "string", enum: ["high", "medium", "low"] }],
    },
    unknowns: { type: "array", items: { type: "string" } },
    serv_steps: {
      type: "array",
      description: "Structured trail: what the agent decided → why → what changed after revisit/second pass.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["decided", "why", "changed"],
        properties: {
          decided: { type: "string" },
          why: { type: "string" },
          changed: { oneOf: [{ type: "string" }, { type: "null" }] },
          evidenceIds: { type: "array", items: { type: "string" } },
        },
      },
    },
    second_pass: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "status",
            "action",
            "objection",
            "evidenceIds",
            "confidenceBefore",
            "confidenceAfter",
          ],
          properties: {
            status: {
              type: "string",
              enum: [
                "agreed",
                "disagreed",
                "skipped_no_budget",
                "skipped_no_key",
                "ignored_malformed",
                "ignored_no_evidence",
                "unavailable",
                "not_run",
              ],
            },
            action: {
              oneOf: [
                { type: "null" },
                {
                  type: "string",
                  enum: ["buy", "negotiate", "pass", "needs_inspection"],
                },
              ],
            },
            objection: { oneOf: [{ type: "string" }, { type: "null" }] },
            rawDump: { oneOf: [{ type: "string" }, { type: "null" }] },
            evidenceIds: { type: "array", items: { type: "string" } },
            confidenceBefore: {
              oneOf: [{ type: "null" }, { type: "string", enum: ["high", "medium", "low"] }],
            },
            confidenceAfter: {
              oneOf: [{ type: "null" }, { type: "string", enum: ["high", "medium", "low"] }],
            },
            profile: { oneOf: [{ type: "string" }, { type: "null" }] },
            responseId: { oneOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      ],
    },
    multipath: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["paths", "reconciliation", "finalPickKey", "finalPickLabel", "source"],
          properties: {
            paths: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "label", "pickKey", "pickLabel", "summary", "evidenceIds"],
                properties: {
                  id: {
                    type: "string",
                    enum: ["price_first", "risk_first", "total_cost_first"],
                  },
                  label: { type: "string" },
                  pickKey: { oneOf: [{ type: "string" }, { type: "null" }] },
                  pickLabel: { oneOf: [{ type: "string" }, { type: "null" }] },
                  summary: { type: "string" },
                  evidenceIds: { type: "array", items: { type: "string" } },
                },
              },
            },
            reconciliation: { type: "string" },
            finalPickKey: { oneOf: [{ type: "string" }, { type: "null" }] },
            finalPickLabel: { oneOf: [{ type: "string" }, { type: "null" }] },
            source: { type: "string", enum: ["serv", "code"] },
          },
        },
      ],
    },
    vs_cheapest: { oneOf: [{ type: "string" }, { type: "null" }] },
    serv_spend: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["calls", "costNote"],
          properties: {
            calls: { type: "integer", minimum: 0 },
            costNote: { oneOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      ],
    },
    no_serv_step: { type: "boolean" },
    dossier: {
      description: "The picked car's evidence dossier as the card shows it (optional).",
      oneOf: [{ type: "null" }, { type: "object" }],
    },
    ranking: {
      description: "The review graph's ranking of the cars it was given, best first (optional).",
      oneOf: [
        { type: "null" },
        {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["key", "rank", "reason"],
            properties: { key: { type: "string" }, rank: { type: "integer", minimum: 1 }, reason: { oneOf: [{ type: "string" }, { type: "null" }] } },
          },
        },
      ],
    },
    review: {
      description: "How many of the eligible cars the review graph reviewed, with the plain note shown on the page (optional).",
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["reviewed", "eligible", "note", "reviewedKeys", "finalistKeys"],
          properties: {
            reviewed: { type: "integer", minimum: 0 },
            eligible: { type: "integer", minimum: 0 },
            note: { type: "string" },
            reviewedKeys: { type: "array", items: { type: "string" } },
            finalistKeys: { type: "array", items: { type: "string" } },
            setAside: {
              description: "Shortlisted cars set aside before the review graph, each with the hard limit, the exact late fact and its source.",
              type: "array",
              items: { type: "object" },
            },
            numberChecks: {
              description: "Dollar figures in the screening and review-graph prose checked against the computed figures: each mismatch with both numbers, and whether the graph was asked once more.",
              type: "object",
            },
            screen: {
              description: "The screening model's documented choice: every eligible car read in one call, the shortlist with a reason per car, and its note on the rest.",
              oneOf: [{ type: "null" }, { type: "object" }],
            },
            rounds: {
              description: "Every graph round as it ran: response ids, status, attempts, times (ms) and the exact failure.",
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["kind", "level", "index", "keys", "status", "responseId", "responseIds", "attempts", "pickKey", "reason", "firstFailure", "durationMs", "attemptTimes"],
                properties: {
                  kind: { enum: ["group", "final", "single"] },
                  level: { type: "integer", minimum: 1 },
                  index: { type: ["integer", "null"] },
                  keys: { type: "array", items: { type: "string" } },
                  status: { enum: ["ok", "failed"] },
                  responseId: { type: ["string", "null"] },
                  responseIds: { type: "array", items: { type: "string" } },
                  attempts: { type: "integer", minimum: 1 },
                  pickKey: { type: ["string", "null"] },
                  reason: { type: ["string", "null"] },
                  firstFailure: { type: ["string", "null"] },
                  durationMs: { type: ["number", "null"] },
                  written: {
                    description: "What the graph wrote in this round: its reason for the choice and its own ranking lines, as written (optional).",
                    oneOf: [{ type: "null" }, { type: "object" }],
                  },
                  attemptTimes: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["timeoutMs", "durationMs"],
                      properties: { timeoutMs: { type: "number" }, durationMs: { type: "number" } },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    },
    offer: {
      description: "Example offer for the pick (not a seller quote): the graph's when valid, else the profit math's (optional).",
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["usd", "reason", "source", "note"],
          properties: {
            usd: { type: "number" },
            reason: { oneOf: [{ type: "string" }, { type: "null" }] },
            source: { type: "string", enum: ["graph", "code"] },
            note: { oneOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      ],
    },
  },
} as const;

export function emptyAgentVerdict(partial?: Partial<AgentVerdict>): AgentVerdict {
  return {
    schemaVersion: AGENT_VERDICT_SCHEMA_VERSION,
    pick: null,
    verdict: null,
    reasons: [],
    risks: [],
    confidence: null,
    unknowns: [],
    serv_steps: [],
    second_pass: null,
    multipath: null,
    vs_cheapest: null,
    serv_spend: null,
    no_serv_step: true,
    ...partial,
  };
}

export function lowerConfidenceOneLevel(
  level: AgentVerdictConfidence | null,
): AgentVerdictConfidence | null {
  if (level === "high") return "medium";
  if (level === "medium") return "low";
  if (level === "low") return "low";
  return null;
}

export function confidenceLabel(level: AgentVerdictConfidence | null): string {
  if (level === "high") return "High";
  if (level === "medium") return "Medium";
  if (level === "low") return "Low";
  return "Not rated";
}

const CONF_RANK: Record<AgentVerdictConfidence, number> = { high: 3, medium: 2, low: 1 };

/** Prefer the lower of two confidence labels (screening vs agent). */
export function moreConservativeConfidence(
  a: AgentVerdictConfidence | null | undefined,
  b: AgentVerdictConfidence | null | undefined,
): AgentVerdictConfidence | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return CONF_RANK[a] <= CONF_RANK[b] ? a : b;
}
