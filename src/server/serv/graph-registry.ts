/**
 * Graph Sharding registry (Expansion Round, Dec 2026): one set of SERV graphs per mode.
 *
 *   Find:   F_INTAKE, F_SEARCH, F_TRIAGE, F_SCREEN, F_SHORTLIST, F_DECIDE
 *   Resale: R_INTAKE, R_SEARCH, R_TRIAGE, R_SCREEN, R_DECIDE
 *   Radar:  D_TRIAGE, D_ALERT
 *   Check:  C_CHECK
 *
 * Each graph is switched on by its own env name `SERV_GRAPH_<NAME>_ID` holding the `gr_` id copied from the
 * console. Unset → the current path stays exactly as it is, so production does not change until the graphs exist.
 * `SERV_GRAPH_ONLY=1` means no product path may call a plain (non-`gr_`) SERV model. Auxiliary platform
 * features and leftover legacy settle calls are skipped when the mode's graphs are configured, so the
 * product still works. Internal probes still fail closed if they would have called a plain model.
 *
 * Prompts and console checklists: docs/graphs/expansion/.
 */
import type { ProfileId } from "./profiles";

export const GRAPH_NAMES = [
  "F_INTAKE",
  "F_SEARCH",
  "F_TRIAGE",
  "F_SHORTLIST",
  "F_SCREEN",
  "F_DECIDE",
  "R_INTAKE",
  "R_SEARCH",
  "R_TRIAGE",
  "R_SCREEN",
  "R_DECIDE",
  "D_TRIAGE",
  "D_ALERT",
  "C_CHECK",
] as const;

export type GraphName = (typeof GRAPH_NAMES)[number];

/** Product mode a graph belongs to. Graphs are never shared across modes. */
export type GraphMode = "find" | "resale" | "radar" | "check";

export const GRAPH_MODE: Readonly<Record<GraphName, GraphMode>> = {
  F_INTAKE: "find",
  F_SEARCH: "find",
  F_TRIAGE: "find",
  F_SHORTLIST: "find",
  F_SCREEN: "find",
  F_DECIDE: "find",
  R_INTAKE: "resale",
  R_SEARCH: "resale",
  R_TRIAGE: "resale",
  R_SCREEN: "resale",
  R_DECIDE: "resale",
  D_TRIAGE: "radar",
  D_ALERT: "radar",
  C_CHECK: "check",
};

type Env = Record<string, string | undefined>;

export function graphEnvName(name: GraphName): string {
  return `SERV_GRAPH_${name}_ID`;
}

function isGr(value: string | undefined): value is string {
  return typeof value === "string" && /^gr_[A-Za-z0-9_-]+$/.test(value.trim());
}

/** The configured `gr_` id for one graph, or null when its env name is unset or malformed. */
export function configuredGraphId(name: GraphName, env: Env = process.env): string | null {
  const raw = env[graphEnvName(name)]?.trim();
  return isGr(raw) ? raw : null;
}

/** True when `SERV_GRAPH_ONLY=1`: plain SERV calls (non-graph models) fail closed. */
export function servGraphOnly(env: Env = process.env): boolean {
  return env.SERV_GRAPH_ONLY?.trim() === "1";
}

/** The agent-loop step a graph runs. Mirrors resolveAgentServStep plus the forced terminal hop. */
export type LoopGraphStep = "intake" | "search" | "select";

/**
 * Which graph runs one turn of the Find or Resale agent loop.
 * - intake: the brief is not confirmed yet (ask, record facts, submit the brief).
 * - search: searching and checking cars.
 * - select: the dedicated selection hop (selectionHop or verdict step).
 * forceTerminalTool only requires a tool call on the current graph. It must not skip
 * F_SEARCH: intake can set that flag on a text-only turn, and a search-hop repair
 * must stay on F_SEARCH so the search graph can call search_listings.
 * Resale has no separate select graph: R_SEARCH also submits the loop's picks, and R_SCREEN then chooses the
 * shortlist from the whole market before R_DECIDE.
 */
export function loopGraphName(product: "find" | "resale", step: LoopGraphStep): GraphName {
  if (product === "find") {
    if (step === "intake") return "F_INTAKE";
    if (step === "select") return "F_SHORTLIST";
    return "F_SEARCH";
  }
  if (step === "intake") return "R_INTAKE";
  return "R_SEARCH";
}

export function loopGraphStep(input: {
  servStep: "intake" | "search" | "verdict";
  selectionHop: boolean;
  /** Kept in the signature: callers still pass it for tool_choice, not for graph routing. */
  forceTerminalTool: boolean;
}): LoopGraphStep {
  if (input.servStep === "intake") return "intake";
  if (input.servStep === "verdict" || input.selectionHop) return "select";
  return "search";
}

/** Intake-phase flags must not leak past brief confirm and skip F_SEARCH. */
export function clearLoopPhaseFlags(): {
  submitNudgeSent: false;
  selectionHop: false;
  forceTerminalTool: false;
  capacityRefineNudgeSent: false;
} {
  return { submitNudgeSent: false, selectionHop: false, forceTerminalTool: false, capacityRefineNudgeSent: false };
}

/** True when any loop graph of this product is configured; the loop then uses tools mode only (no chat fallback). */
export function loopGraphsEnabled(product: "find" | "resale", env: Env = process.env): boolean {
  const names: GraphName[] = product === "find" ? ["F_INTAKE", "F_SEARCH", "F_SHORTLIST"] : ["R_INTAKE", "R_SEARCH"];
  return names.some((name) => configuredGraphId(name, env) != null);
}

/**
 * Single-call SERV profiles and the graph that replaces each, per mode. A profile that is not listed for a mode
 * keeps its plain call while graphs are optional, and fails closed under SERV_GRAPH_ONLY.
 *
 * Not listed on purpose (legacy pipelines that the graph decide path replaced; see docs/graphs/expansion/README.md):
 * find_decide / find_challenge (two-call path used only when no decide graph is set), find_pick,
 * find_close_call_multipath, flip_feasibility, flip_judge, resale_triage, resale_pick, resale_challenge.
 */
export const PROFILE_GRAPH_ROUTES: Readonly<Record<GraphMode, Partial<Record<ProfileId, GraphName>>>> = {
  find: {
    find_plan: "F_INTAKE",
    find_triage: "F_SHORTLIST",
    listing_claims: "F_SHORTLIST",
  },
  resale: {
    find_plan: "R_INTAKE",
    resale_plan_search: "R_INTAKE",
    resale_screen: "R_SCREEN",
    listing_claims: "R_SCREEN",
  },
  radar: {
    radar_guard: "D_TRIAGE",
    radar_review: "D_TRIAGE",
    resale_screen: "D_TRIAGE",
    verdict_decide: "D_ALERT",
    verdict_challenge: "D_ALERT",
    listing_claims: "D_ALERT",
  },
  check: {
    check_guard: "C_CHECK",
    listing_extract: "C_CHECK",
    listing_claims: "C_CHECK",
    check_rules: "C_CHECK",
    report_guard: "C_CHECK",
    report_explain: "C_CHECK",
    agent_guard: "C_CHECK",
    agent_explain: "C_CHECK",
    verdict_decide: "C_CHECK",
    verdict_challenge: "C_CHECK",
  },
};

/** The graph that replaces a single-call profile in this mode, when that graph is configured. */
export function profileGraphRoute(
  id: ProfileId,
  mode: GraphMode | null,
  env: Env = process.env,
): { name: GraphName; graphId: string } | null {
  if (!mode) return null;
  const name = PROFILE_GRAPH_ROUTES[mode][id];
  if (!name) return null;
  const graphId = configuredGraphId(name, env);
  return graphId ? { name, graphId } : null;
}

/** Decide graph for a mode: the per-mode graph when set, else the shared v4/v3 ids already in production. */
export function modeDecideGraphId(mode: "find" | "resale" | "radar", env: Env = process.env): string | null {
  if (mode === "find") return configuredGraphId("F_DECIDE", env);
  if (mode === "resale") return configuredGraphId("R_DECIDE", env);
  return configuredGraphId("D_ALERT", env);
}

/** Every per-mode decide graph that answers in the v4 format (pick, second, third, offer). */
export function perModeDecideGraphIds(env: Env = process.env): string[] {
  return (["F_DECIDE", "R_DECIDE", "D_ALERT"] as const)
    .map((name) => configuredGraphId(name, env))
    .filter((id): id is string => id != null);
}
