/**
 * SERV graph runs that call our tools (console docs, "Using your tools"; saved Nov 27, 2026):
 * - An agent step asks for one of our tools; the run pauses and answers like a tool-calling model with
 *   `function_call` items in its output.
 * - Our app runs the tool and resumes with `function_call_output` items and `previous_response_id` set to the
 *   paused response. The run carries on to the next pause or the final answer.
 * - A paused run waits at most 10 minutes; a run may pause at most 10 times (an 11th round fails the run).
 * - `stream: true` returns 400; user messages are ignored (the run input goes in `instructions`).
 *
 * Code here only moves data: it never answers a tool call itself and never edits what the graph decided.
 * A run that must stop before its next segment (request time budget) returns a `pending` record that the caller
 * stores in its checkpoint and resumes from the next request, inside the 10-minute window.
 */
import { classifyServTransportError, type ServTransportErrorClass } from "./transport-error";
import { messageText, servApiBase, servErrorSummary } from "./run";
import { extractGraphTrail, GRAPH_REQUEST_ID_HEADER, type GraphStepTrailItem } from "./graph";
import { logGraphIo } from "./graph-io-log";
import { currentRunTag, recordServCall } from "@/io/run-usage-ledger";
import { serviceCallUsage } from "./serv-call-usage";

/** Most tool pauses one graph run may make (platform limit). */
export const GRAPH_MAX_TOOL_PAUSES = 10;
/** A paused run expires after this long on the platform side. */
export const GRAPH_PAUSE_TTL_MS = 10 * 60_000;
/** We resume only with this much of the pause window left, so a slow request never resumes an expired run. */
export const GRAPH_PAUSE_RESUME_MARGIN_MS = 60_000;

export type GraphToolDef = {
  type: "function";
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  strict?: boolean;
};

export type GraphFunctionCall = { callId: string; name: string; arguments: string };

export type GraphCallMeta = {
  graphId: string;
  runId: string | null;
  responseId: string | null;
  steps: GraphStepTrailItem[] | null;
  durationMs: number;
  httpStatus: number | null;
  usage: Record<string, unknown> | null;
  /** True when this result is from the one allowed unbilled new-run 502 retry. */
  retriedUnbilled502?: boolean;
};

export type GraphCallResult =
  | { ok: true; payload: unknown; calls: GraphFunctionCall[]; text: string; meta: GraphCallMeta }
  | {
      ok: false;
      error: string;
      transportErrorClass: ServTransportErrorClass | "empty" | "invalid_input";
      payload: unknown;
      meta: GraphCallMeta;
    };

export type GraphPostDeps = {
  fetch?: typeof fetch;
  apiKey: string;
  baseUrl?: string;
  timeoutMs: number;
  /** Injectable clock for the unbilled-502 retry delay (tests). */
  sleepMs?: (ms: number) => Promise<void>;
};

/** Function calls in a Responses payload (call_id preferred; `serv_` feature tools are never ours). */
export function graphFunctionCalls(payload: unknown): GraphFunctionCall[] {
  const output = payload && typeof payload === "object" ? (payload as { output?: unknown }).output : null;
  if (!Array.isArray(output)) return [];
  const out: GraphFunctionCall[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.type !== "function_call") continue;
    const name = typeof row.name === "string" ? row.name : "";
    if (!name || name.startsWith("serv_")) continue;
    const callId =
      typeof row.call_id === "string" && row.call_id ? row.call_id : typeof row.id === "string" && row.id ? row.id : "";
    if (!callId) continue;
    const args = typeof row.arguments === "string" ? row.arguments : JSON.stringify(row.arguments ?? {});
    out.push({ callId, name, arguments: args });
  }
  return out;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Exact platform message on the unbilled new-run 502 flake (R_SEARCH run cc845170, Dec 1, 2026). */
export const UNBILLED_NEW_RUN_502_MESSAGE = "Graph run failed. Please retry.";

/**
 * Least remaining call budget required to start the one allowed retry of that flake.
 * Timing safety, not judgment: a retry that would be aborted immediately is skipped.
 */
export const GRAPH_UNBILLED_502_RETRY_MIN_REMAINING_MS = 1_000;
/** Wait this long before the one allowed unbilled new-run 502 retry, so a brief SERV flake is not hammered. */
export const GRAPH_UNBILLED_502_RETRY_DELAY_MS = 1_000;

export async function defaultGraphSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when a failed graph POST is the unbilled new-run 502 flake and the timing budget still allows one retry. */
export function shouldRetryUnbilledNewRun502(input: {
  previousResponseId?: string;
  httpStatus: number | null;
  usage: Record<string, unknown> | null;
  error: string;
  timeoutMs: number;
  elapsedMs: number;
}): boolean {
  if (input.previousResponseId) return false;
  if (input.httpStatus !== 502) return false;
  if (input.usage != null) return false;
  if (!input.error.includes(UNBILLED_NEW_RUN_502_MESSAGE)) return false;
  return input.timeoutMs - input.elapsedMs >= GRAPH_UNBILLED_502_RETRY_MIN_REMAINING_MS;
}

/**
 * One HTTP call to a graph: a new run (`instructions` = run input) or a resume (`previousResponseId` + outputs).
 * Tools are sent on every call, as in the console example.
 *
 * A new run that comes back as an unbilled 502 "Graph run failed. Please retry." is retried exactly once when
 * the call budget still has time left. Resumes and billed turns are never retried.
 */
async function postServGraphOnce(input: {
  graphId: string;
  instructions?: string;
  previousResponseId?: string;
  toolOutputs?: ReadonlyArray<{ callId: string; output: string }>;
  tools?: readonly GraphToolDef[];
  deps: GraphPostDeps;
}): Promise<GraphCallResult> {
  const started = Date.now();
  const meta: GraphCallMeta = {
    graphId: input.graphId,
    runId: null,
    responseId: null,
    steps: null,
    durationMs: 0,
    httpStatus: null,
    usage: null,
  };
  const body: Record<string, unknown> = { model: input.graphId };
  if (input.previousResponseId) {
    body.previous_response_id = input.previousResponseId;
    body.input = (input.toolOutputs ?? []).map((row) => ({
      type: "function_call_output",
      call_id: row.callId,
      output: row.output,
    }));
  } else {
    body.instructions = input.instructions ?? "";
  }
  if (input.tools && input.tools.length) body.tools = input.tools;
  const doFetch = input.deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, input.deps.timeoutMs));
  try {
    const res = await doFetch(`${servApiBase(input.deps.baseUrl)}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.deps.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    meta.httpStatus = res.status;
    meta.runId = str(res.headers?.get?.(GRAPH_REQUEST_ID_HEADER));
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch (err) {
      if (controller.signal.aborted) throw err;
      payload = null;
    }
    meta.durationMs = Date.now() - started;
    const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    meta.responseId = str(record.id);
    meta.steps = extractGraphTrail(payload);
    meta.usage = record.usage && typeof record.usage === "object" ? (record.usage as Record<string, unknown>) : null;
    const callUsage = serviceCallUsage({
      payload,
      usage: meta.usage,
      headers: res.headers,
      responseId: meta.responseId,
      graphRunId: meta.runId,
      graphId: input.graphId,
      callKind: input.previousResponseId ? "resume" : "new",
      httpStatus: meta.httpStatus,
      durationMs: meta.durationMs,
    });
    recordServCall(callUsage);
    const io = (extra: { ok: boolean; error?: string | null; text?: string | null; calls?: { name: string; arguments?: string }[] }) => {
      logGraphIo({
        usage: callUsage.usage,
        cost: callUsage.cost,
        runTag: currentRunTag(),
        graphId: input.graphId,
        callKind: input.previousResponseId ? "resume" : "new",
        instructions: input.instructions,
        tools: input.tools,
        ok: extra.ok,
        httpStatus: meta.httpStatus,
        durationMs: meta.durationMs,
        responseId: meta.responseId,
        error: extra.error,
        text: extra.text,
        calls: extra.calls,
      });
    };
    if (!res.ok) {
      const error = servErrorSummary(payload) || `graph HTTP ${res.status}`;
      if (/script_error|Script step/i.test(error)) {
        console.warn(
          `[serv_graph] script_error graphId=${input.graphId} httpStatus=${res.status} durationMs=${meta.durationMs} error=${error}`,
        );
      }
      io({ ok: false, error });
      return {
        ok: false,
        error,
        transportErrorClass: res.status >= 500 ? "http_5xx" : "http_4xx",
        payload,
        meta,
      };
    }
    const calls = graphFunctionCalls(payload);
    const text = calls.length ? "" : messageText(payload, "structured");
    if (!calls.length && !text) {
      io({ ok: false, error: "graph returned no text" });
      return { ok: false, error: "graph returned no text", transportErrorClass: "empty", payload, meta };
    }
    io({ ok: true, text, calls });
    return { ok: true, payload, calls, text, meta };
  } catch (err) {
    meta.durationMs = Date.now() - started;
    const classified = classifyServTransportError(err);
    const error = controller.signal.aborted ? "graph call timed out waiting for a response." : classified.detail;
    logGraphIo({
      graphId: input.graphId,
      callKind: input.previousResponseId ? "resume" : "new",
      instructions: input.instructions,
      tools: input.tools,
      ok: false,
      httpStatus: meta.httpStatus,
      durationMs: meta.durationMs,
      responseId: meta.responseId,
      error,
    });
    return {
      ok: false,
      error,
      transportErrorClass: controller.signal.aborted ? "timeout" : classified.class,
      payload: null,
      meta,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function postServGraph(input: {
  graphId: string;
  instructions?: string;
  previousResponseId?: string;
  toolOutputs?: ReadonlyArray<{ callId: string; output: string }>;
  tools?: readonly GraphToolDef[];
  deps: GraphPostDeps;
}): Promise<GraphCallResult> {
  const started = Date.now();
  const first = await postServGraphOnce(input);
  if (first.ok) return first;
  if (
    !shouldRetryUnbilledNewRun502({
      previousResponseId: input.previousResponseId,
      httpStatus: first.meta.httpStatus,
      usage: first.meta.usage,
      error: first.error,
      timeoutMs: input.deps.timeoutMs,
      elapsedMs: Date.now() - started,
    })
  ) {
    return first;
  }
  console.warn(
    `[serv_graph] unbilled_502_retry graphId=${input.graphId} httpStatus=${first.meta.httpStatus ?? ""} durationMs=${first.meta.durationMs} delayMs=${GRAPH_UNBILLED_502_RETRY_DELAY_MS}`,
  );
  const sleep = input.deps.sleepMs ?? defaultGraphSleep;
  await sleep(GRAPH_UNBILLED_502_RETRY_DELAY_MS);
  const remainingMs = Math.max(1, input.deps.timeoutMs - (Date.now() - started));
  const retry = await postServGraphOnce({
    ...input,
    deps: { ...input.deps, timeoutMs: remainingMs },
  });
  // Duration is the whole wait, including the failed first attempt.
  retry.meta = { ...retry.meta, durationMs: Date.now() - started, retriedUnbilled502: true };
  return retry;
}

/** A paused run kept across requests (store it in the caller's checkpoint; it holds no secret). */
export type GraphPendingRun = {
  v: 1;
  graphId: string;
  responseId: string;
  /** Tool pauses so far in this run. */
  pauses: number;
  /** When the platform paused the run (ms since epoch); the pause expires GRAPH_PAUSE_TTL_MS later. */
  pausedAtMs: number;
  /** The calls still to answer, in the graph's order. */
  calls: GraphFunctionCall[];
  /** Outputs already computed for some calls (a request may end between tools). */
  outputs: Array<{ callId: string; output: string }>;
};

export type GraphToolRunner = (call: GraphFunctionCall) => Promise<unknown>;

export type GraphToolRunResult =
  | { ok: true; text: string; payload: unknown; pauses: number; calls: GraphCallMeta[] }
  | { ok: false; pending: GraphPendingRun; pauses: number; calls: GraphCallMeta[]; reason: "time_budget" }
  | {
      ok: false;
      pending: null;
      error: string;
      transportErrorClass: ServTransportErrorClass | "empty" | "invalid_input" | "too_many_pauses" | "pause_expired";
      pauses: number;
      calls: GraphCallMeta[];
      payload: unknown;
    };

/** True when a pending run can still be resumed (inside its pause window, with a margin). */
export function graphPendingResumable(pending: GraphPendingRun, nowMs: number = Date.now()): boolean {
  return nowMs - pending.pausedAtMs < GRAPH_PAUSE_TTL_MS - GRAPH_PAUSE_RESUME_MARGIN_MS;
}

function toolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return JSON.stringify({ error: "tool output could not be serialized" });
  }
}

/**
 * Run a graph to its final answer, answering its tool calls with `runTool`.
 *
 * `mayContinue(nextCallMs)` is asked before every graph HTTP call and every tool; when it says no, the run stops
 * and returns `pending` so the next request can resume it with `resume`. Tool errors are returned to the graph as
 * `{ error }` outputs (the graph decides what to do); code never invents a tool result.
 */
export async function runGraphWithTools(input: {
  graphId: string;
  /** Run input JSON (new run). Ignored when `resume` is given. */
  runInput?: unknown;
  resume?: GraphPendingRun | null;
  tools: readonly GraphToolDef[];
  runTool: GraphToolRunner;
  deps: GraphPostDeps;
  maxPauses?: number;
  mayContinue?: () => boolean;
  now?: () => number;
  /**
   * When true, every unanswered function_call in a pause is run at once, then we resume once.
   * The agreed chain: the graph returns the full plan of tool calls; code executes them in
   * parallel and resumes with the results.
   */
  parallelTools?: boolean;
}): Promise<GraphToolRunResult> {
  const now = input.now ?? Date.now;
  const maxPauses = Math.min(input.maxPauses ?? GRAPH_MAX_TOOL_PAUSES, GRAPH_MAX_TOOL_PAUSES);
  const may = input.mayContinue ?? (() => true);
  const metas: GraphCallMeta[] = [];
  let pending: GraphPendingRun | null = input.resume ?? null;
  let pauses = pending?.pauses ?? 0;

  if (pending && !graphPendingResumable(pending, now())) {
    return {
      ok: false,
      pending: null,
      error: "the paused graph run expired before it could be resumed",
      transportErrorClass: "pause_expired",
      pauses,
      calls: metas,
      payload: null,
    };
  }

  let result: GraphCallResult | null = null;
  if (!pending) {
    if (!may()) {
      return {
        ok: false,
        pending: null,
        error: "no time left to start the graph run",
        transportErrorClass: "timeout",
        pauses,
        calls: metas,
        payload: null,
      };
    }
    result = await postServGraph({
      graphId: input.graphId,
      instructions: JSON.stringify(input.runInput ?? {}),
      tools: input.tools,
      deps: input.deps,
    });
    metas.push(result.meta);
    if (!result.ok) {
      return { ok: false, pending: null, error: result.error, transportErrorClass: result.transportErrorClass, pauses, calls: metas, payload: result.payload };
    }
    if (!result.calls.length) return { ok: true, text: result.text, payload: result.payload, pauses, calls: metas };
    pauses += 1;
    if (pauses > maxPauses) {
      return {
        ok: false,
        pending: null,
        error: `graph asked for more than ${maxPauses} tool rounds`,
        transportErrorClass: "too_many_pauses",
        pauses,
        calls: metas,
        payload: result.payload,
      };
    }
    pending = {
      v: 1,
      graphId: input.graphId,
      responseId: result.meta.responseId ?? "",
      pauses,
      pausedAtMs: now(),
      calls: result.calls,
      outputs: [],
    };
  }

  for (;;) {
    if (!pending) {
      return {
        ok: false,
        pending: null,
        error: "graph paused without a response id, so the run cannot be resumed",
        transportErrorClass: "empty",
        pauses,
        calls: metas,
        payload: result?.payload ?? null,
      };
    }
    const open: GraphPendingRun = pending;
    if (!open.responseId) {
      return {
        ok: false,
        pending: null,
        error: "graph paused without a response id, so the run cannot be resumed",
        transportErrorClass: "empty",
        pauses,
        calls: metas,
        payload: result?.payload ?? null,
      };
    }
    // Answer every call of this pause (some may already be answered from an earlier request).
    const unanswered = open.calls.filter((call) => !open.outputs.some((row) => row.callId === call.callId));
    if (input.parallelTools) {
      if (unanswered.length && !may()) return { ok: false, pending: open, pauses, calls: metas, reason: "time_budget" };
      const extras = await Promise.all(
        unanswered.map(async (call) => {
          let output: unknown;
          try {
            output = await input.runTool(call);
          } catch (err) {
            output = { error: err instanceof Error ? err.message : "tool failed" };
          }
          return { callId: call.callId, output: toolOutputText(output) };
        }),
      );
      pending = { ...open, outputs: [...open.outputs, ...extras] };
    } else {
      let current = open;
      for (const call of unanswered) {
        if (!may()) return { ok: false, pending: current, pauses, calls: metas, reason: "time_budget" };
        let output: unknown;
        try {
          output = await input.runTool(call);
        } catch (err) {
          output = { error: err instanceof Error ? err.message : "tool failed" };
        }
        current = { ...current, outputs: [...current.outputs, { callId: call.callId, output: toolOutputText(output) }] };
      }
      pending = current;
    }
    const answered: GraphPendingRun = pending;
    if (!may()) return { ok: false, pending: answered, pauses, calls: metas, reason: "time_budget" };
    if (!graphPendingResumable(answered, now())) {
      return {
        ok: false,
        pending: null,
        error: "the paused graph run expired before it could be resumed",
        transportErrorClass: "pause_expired",
        pauses,
        calls: metas,
        payload: null,
      };
    }
    const ordered = answered.calls.map(
      (call) => answered.outputs.find((row) => row.callId === call.callId) ?? { callId: call.callId, output: "{}" },
    );
    result = await postServGraph({
      graphId: answered.graphId,
      previousResponseId: answered.responseId,
      toolOutputs: ordered,
      tools: input.tools,
      deps: input.deps,
    });
    metas.push(result.meta);
    if (!result.ok) {
      return { ok: false, pending: null, error: result.error, transportErrorClass: result.transportErrorClass, pauses, calls: metas, payload: result.payload };
    }
    if (!result.calls.length) return { ok: true, text: result.text, payload: result.payload, pauses, calls: metas };
    pauses += 1;
    if (pauses > maxPauses) {
      return {
        ok: false,
        pending: null,
        error: `graph asked for more than ${maxPauses} tool rounds`,
        transportErrorClass: "too_many_pauses",
        pauses,
        calls: metas,
        payload: result.payload,
      };
    }
    pending = {
      v: 1,
      graphId: answered.graphId,
      responseId: result.meta.responseId ?? "",
      pauses,
      pausedAtMs: now(),
      calls: result.calls,
      outputs: [],
    };
  }
}
