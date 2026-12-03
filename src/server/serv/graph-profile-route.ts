/**
 * A single-call SERV profile answered by its mode's task-style graph (see PROFILE_GRAPH_ROUTES).
 *
 * The run input is the task-style input. `task` is the short profile name only (`verdict_decide`, `check_rules`,
 * `find_plan`, …). Stuffing the legacy system prompt into task (`"id: <prompt>"`) returns a 502 on console graphs
 * ("Unsupported leading task name"). `request` is exactly the user payload the profile already builds, and
 * `reply_format` is the profile's JSON schema. The answer comes back as a ServResult, so every caller keeps its
 * own validator: a reply that does not match is rejected there, never repaired here.
 */
import { buildServProof, recordServProof } from "./proof";
import { profile, type ProfileId } from "./profiles";
import { buildTaskGraphInput, profileReplyFormat, validateTaskGraphInput } from "./graph-task-input";
import { postServGraph } from "./graph-session";
import type { GraphName } from "./graph-registry";
import { normalizeResaleScreenGraphRequest } from "./graph-resale-screen-request";
import { normalizeRadarGuardRequest, RADAR_GUARD_REPLY_FORMAT, RADAR_GUARD_TASK } from "./graph-radar-guard-request";
import type { ServDeps, ServResult } from "./run";

/** A graph's last step may wrap JSON in a Markdown fence; the payload inside is the answer. */

/** Copy the facts we already send onto `check_evidence` so C_CHECK can read the field its prompt names. Nothing is invented. */
export function normalizeCheckGraphRequest(user: string): string {
  try {
    const parsed = JSON.parse(user) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return user;
    const row = parsed as Record<string, unknown>;
    // The challenge job reads the choice it must review from `proposed_action`; our payload names it `primaryAction`.
    // Sent only as `primaryAction` the graph answered "No proposed action was provided to assess" (live Check 3 Dec),
    // so the same code-computed value is copied under the name the graph reads. Nothing is invented.
    const named =
      typeof row.primaryAction === "string" && row.primaryAction && row.proposed_action == null
        ? { ...row, proposed_action: row.primaryAction }
        : row;
    if (Array.isArray(named.check_evidence)) return named === row ? user : JSON.stringify(named);
    const facts = named.facts ?? parsed;
    const content = typeof facts === "string" ? facts : JSON.stringify(facts);
    return JSON.stringify({ ...named, check_evidence: [{ id: "facts", content }] });
  } catch {
    return user;
  }
}

export function unfenceGraphText(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export async function runProfileViaGraph(input: {
  id: ProfileId;
  graph: GraphName;
  graphId: string;
  user: string;
  deps: ServDeps;
}): Promise<ServResult> {
  const entry = profile(input.id);
  const transportPolicy = input.deps.transportPolicy ?? "production";
  const runInput = buildTaskGraphInput({
    task: input.id,
    request:
      input.id === "radar_guard"
        ? normalizeRadarGuardRequest(input.user)
        : input.graph === "R_SCREEN"
          ? normalizeResaleScreenGraphRequest(input.user)
          : input.graph === "C_CHECK"
            ? normalizeCheckGraphRequest(input.user)
            : input.user,
    replyFormat:
      input.id === "radar_guard"
        ? RADAR_GUARD_REPLY_FORMAT
        : profileReplyFormat(input.id, input.deps.jsonSchemaOverride ?? null),
  });
  const body = { model: input.graphId, instructions: "(task-style run input)", tools: [] as unknown[] };
  const proofBase = {
    purpose: input.id,
    body,
    headers: new Headers(),
    streamed: false,
    endpoint: "/responses",
    reasoningEffort: null,
    applicationTool: null,
    jsonSchema: (input.deps.jsonSchemaOverride ?? entry.jsonSchema)?.name ?? null,
    codeComputed: [...entry.codeComputed],
    contentFilter: entry.contentFilter,
    promptCache: entry.promptCache,
  };
  const fail = (error: string, status: number, upstream: string, payload: unknown, latencyMs: number, httpAttempts: number): ServResult => ({
    ok: false,
    error,
    status,
    proof: recordServProof(buildServProof({ ...proofBase, payload, status, ok: false, text: "", latencyMs, fallbackUsed: true })),
    fallback: entry.fallback,
    upstream,
    httpAttempts,
    transportPolicy,
    responseShape: null,
    failureDiag: null,
  });
  const invalid = validateTaskGraphInput(runInput);
  if (invalid.length) return fail(`graph input rejected: ${invalid.join("; ")}`, 0, "graph_input_invalid", null, 0, 0);
  if (!input.deps.apiKey) return fail("SERV is not configured (no API key).", 0, "missing_key", null, 0, 0);
  if (input.deps.beforeHttp) {
    const gate = await input.deps.beforeHttp();
    if (!gate.ok) return fail(gate.message, 0, "before_http_denied", null, 0, 0);
  }
  const result = await postServGraph({
    graphId: input.graphId,
    instructions: JSON.stringify(runInput),
    deps: {
      apiKey: input.deps.apiKey,
      baseUrl: input.deps.baseUrl,
      fetch: input.deps.fetch,
      timeoutMs: input.deps.timeoutMs ?? entry.timeoutMs,
    },
  });
  if (!result.ok) {
    return fail(`SERV graph ${input.graph}: ${result.error}`, result.meta.httpStatus ?? 0, `graph_${result.transportErrorClass}`, result.payload, result.meta.durationMs, 1);
  }
  if (result.calls.length) {
    return fail(`SERV graph ${input.graph} asked for a tool, but this step offers none.`, result.meta.httpStatus ?? 200, "graph_tool_call", result.payload, result.meta.durationMs, 1);
  }
  const text = unfenceGraphText(result.text);
  return {
    ok: true,
    text,
    model: `graph:${input.graphId}`,
    shadowOutcome: "not_exposed",
    rawStatus: result.meta.httpStatus ?? 200,
    proof: recordServProof(
      buildServProof({ ...proofBase, payload: result.payload, status: result.meta.httpStatus ?? 200, ok: true, text, latencyMs: result.meta.durationMs }),
    ),
    httpAttempts: 1,
    transportPolicy,
    responseShape: null,
  };
}
