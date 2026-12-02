import { describe, expect, it, vi } from "vitest";
import {
  configuredGraphId,
  graphEnvName,
  clearLoopPhaseFlags,
  loopGraphName,
  loopGraphStep,
  loopGraphsEnabled,
  PROFILE_GRAPH_ROUTES,
  profileGraphRoute,
  GRAPH_NAMES,
  GRAPH_MODE,
} from "./graph-registry";
import { GRAPH_MAX_TOOL_PAUSES, GRAPH_PAUSE_TTL_MS, runGraphWithTools, type GraphPendingRun } from "./graph-session";
import {
  buildLoopGraphRunInput,
  loopGraphHttpDeadlineMs,
  loopGraphTools,
  GRAPH_ROTATE_AFTER_PAUSES,
  planLoopGraphCall,
  postGraphLoopTurn,
  routeLoopTurn,
  SERV_INTAKE_HTTP_DEADLINE_MS,
  stampGraphCalls,
} from "./graph-loop-adapter";
import { stripGraphRunMarks } from "./graph-run-mark";
import { appendResponsesToolRound, responsesUserMessage, type ResponsesInputItem } from "./agent-tool-loop-protocol";
import { buildTaskGraphInput, validateTaskGraphInput } from "./graph-task-input";
import { runServ } from "./run";
import { withGraphMode } from "./graph-mode";
import { PLAIN_SERV_DISABLED, postServResponsesTurn } from "./agent-chat-turn";
import { findDecideGraphId, isDecideGraphV4 } from "./graph";
import { resaleDecideGraphId } from "@/server/resale-graph-decide";
import { RADAR_FLIP_DECIDE_TASK, wrapDecideRunnerAsTask } from "./graph-decide-wrap";
import { unfenceGraphText } from "./graph-profile-route";
import { BASE_MODEL } from "./profiles";

type Sent = { url: string; body: Record<string, unknown> };

/** Fake SERV endpoint: returns the queued payloads in order and records every request body. */
function fakeServ(replies: Array<{ status?: number; body: unknown; runId?: string }>) {
  const sent: Sent[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const next = replies.shift();
    if (!next) throw new Error("no more fake replies");
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json", ...(next.runId ? { "x-openserv-request-id": next.runId } : {}) },
    });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, sent };
}

const pause = (id: string, calls: Array<{ callId: string; name: string; args?: unknown }>) => ({
  id,
  output: calls.map((c) => ({ type: "function_call", call_id: c.callId, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
});
const final = (id: string, text: string) => ({
  id,
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
});

const ENV_ALL = Object.fromEntries(GRAPH_NAMES.map((name, i) => [graphEnvName(name), `gr_test${i}`]));

describe("graph registry", () => {
  it("names one env var per graph and keeps every graph inside one mode", () => {
    expect(graphEnvName("F_SEARCH")).toBe("SERV_GRAPH_F_SEARCH_ID");
    expect(new Set(GRAPH_NAMES).size).toBe(14);
    for (const [mode, routes] of Object.entries(PROFILE_GRAPH_ROUTES)) {
      for (const graph of Object.values(routes)) expect(GRAPH_MODE[graph!]).toBe(mode);
    }
  });

  it("is off until the env name holds a gr_ id", () => {
    expect(configuredGraphId("C_CHECK", {})).toBeNull();
    expect(configuredGraphId("C_CHECK", { SERV_GRAPH_C_CHECK_ID: BASE_MODEL })).toBeNull();
    expect(configuredGraphId("C_CHECK", { SERV_GRAPH_C_CHECK_ID: " gr_abc " })).toBe("gr_abc");
    expect(profileGraphRoute("verdict_decide", "check", {})).toBeNull();
    expect(profileGraphRoute("verdict_decide", null, ENV_ALL)).toBeNull();
  });

  it("sends a shared profile to the graph of the mode that called it", () => {
    expect(profileGraphRoute("verdict_decide", "check", ENV_ALL)?.name).toBe("C_CHECK");
    expect(profileGraphRoute("verdict_decide", "radar", ENV_ALL)?.name).toBe("D_ALERT");
    expect(profileGraphRoute("resale_screen", "resale", ENV_ALL)?.name).toBe("R_SCREEN");
    expect(profileGraphRoute("resale_screen", "radar", ENV_ALL)?.name).toBe("D_TRIAGE");
    expect(profileGraphRoute("listing_claims", "find", ENV_ALL)?.name).toBe("F_SHORTLIST");
    expect(profileGraphRoute("find_plan", "resale", ENV_ALL)?.name).toBe("R_INTAKE");
  });

  it("maps loop steps to the loop graphs", () => {
    expect(loopGraphName("find", loopGraphStep({ servStep: "intake", selectionHop: false, forceTerminalTool: false }))).toBe("F_INTAKE");
    expect(loopGraphName("find", loopGraphStep({ servStep: "search", selectionHop: false, forceTerminalTool: false }))).toBe("F_SEARCH");
    // forceTerminalTool must not skip F_SEARCH (intake can leak that flag; a search-hop repair stays on F_SEARCH).
    expect(loopGraphName("find", loopGraphStep({ servStep: "search", selectionHop: false, forceTerminalTool: true }))).toBe("F_SEARCH");
    expect(loopGraphName("find", loopGraphStep({ servStep: "search", selectionHop: true, forceTerminalTool: false }))).toBe("F_SHORTLIST");
    expect(loopGraphName("find", loopGraphStep({ servStep: "verdict", selectionHop: true, forceTerminalTool: true }))).toBe("F_SHORTLIST");
    expect(clearLoopPhaseFlags()).toEqual({
      submitNudgeSent: false,
      selectionHop: false,
      forceTerminalTool: false,
      capacityRefineNudgeSent: false,
    });
    expect(loopGraphName("resale", "select")).toBe("R_SEARCH");
    expect(loopGraphsEnabled("find", {})).toBe(false);
    expect(loopGraphsEnabled("resale", { SERV_GRAPH_R_SEARCH_ID: "gr_x" })).toBe(true);
  });
});

describe("task-style input", () => {
  it("has exactly task, request and reply_format", () => {
    const input = buildTaskGraphInput({ task: "check_rules", request: "{}", replyFormat: "text" });
    expect(validateTaskGraphInput(input)).toEqual([]);
    expect(validateTaskGraphInput({ ...input, extra: 1 })).toEqual(["unexpected fields: extra"]);
    expect(validateTaskGraphInput({ task: "", request: "x", reply_format: JSON.stringify({ format: "y" }) })).toEqual(["task must be a non-empty string"]);
    expect(validateTaskGraphInput({ task: "t", request: "{}", reply_format: "plain English" })).toEqual(["reply_format must be JSON.parse-able"]);
  });

  it("removes a Markdown fence around a JSON answer", () => {
    expect(unfenceGraphText('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(unfenceGraphText('{"a":1}')).toBe('{"a":1}');
  });
});

describe("runGraphWithTools (pause and resume)", () => {
  const tools = [{ type: "function" as const, name: "search_listings" }];

  it("answers every pause with our tool and resumes with previous_response_id", async () => {
    const serv = fakeServ([
      { body: pause("resp_1", [{ callId: "c1", name: "search_listings", args: { q: "a" } }, { callId: "c2", name: "search_listings" }]) },
      { body: pause("resp_2", [{ callId: "c3", name: "search_listings" }]) },
      { body: final("resp_3", "done") },
    ]);
    const runTool = vi.fn(async (call: { callId: string }) => (call.callId === "c2" ? Promise.reject(new Error("boom")) : { rows: 3 }));
    const out = await runGraphWithTools({
      graphId: "gr_s",
      runInput: { task: "t", request: "{}", reply_format: "x" },
      tools,
      runTool,
      deps: { apiKey: "k", baseUrl: "https://serv.example/v1", fetch: serv.fetch, timeoutMs: 1000 },
    });
    expect(out.ok && out.text).toBe("done");
    expect(out.pauses).toBe(2);
    expect(serv.sent[0]!.body.instructions).toBe(JSON.stringify({ task: "t", request: "{}", reply_format: "x" }));
    expect(serv.sent[1]!.body).toMatchObject({ model: "gr_s", previous_response_id: "resp_1" });
    expect(serv.sent[1]!.body.input).toEqual([
      { type: "function_call_output", call_id: "c1", output: JSON.stringify({ rows: 3 }) },
      { type: "function_call_output", call_id: "c2", output: JSON.stringify({ error: "boom" }) },
    ]);
    expect(serv.sent[2]!.body.previous_response_id).toBe("resp_2");
    expect(serv.sent.every((row) => !("stream" in row.body))).toBe(true);
  });

  it("stops with a checkpointable pending run when time runs out, and the next request resumes it", async () => {
    const serv = fakeServ([{ body: pause("resp_1", [{ callId: "c1", name: "search_listings" }, { callId: "c2", name: "search_listings" }]) }]);
    let budget = 2; // new run + first tool, then out of time
    const first = await runGraphWithTools({
      graphId: "gr_s",
      runInput: {},
      tools,
      runTool: async () => "r",
      deps: { apiKey: "k", fetch: serv.fetch, timeoutMs: 1000 },
      mayContinue: () => budget-- > 0,
      now: () => 1_000,
    });
    expect(first.ok).toBe(false);
    const pending = (first as { pending: GraphPendingRun }).pending;
    expect(pending).toMatchObject({ responseId: "resp_1", pauses: 1, outputs: [{ callId: "c1", output: "r" }] });
    const stored = JSON.parse(JSON.stringify(pending)) as GraphPendingRun; // survives the KV checkpoint

    const serv2 = fakeServ([{ body: final("resp_2", "ok") }]);
    const ran: string[] = [];
    const second = await runGraphWithTools({
      graphId: "gr_s",
      resume: stored,
      tools,
      runTool: async (call) => {
        ran.push(call.callId);
        return "r2";
      },
      deps: { apiKey: "k", fetch: serv2.fetch, timeoutMs: 1000 },
      now: () => 5_000,
    });
    expect(second.ok && second.text).toBe("ok");
    expect(ran).toEqual(["c2"]);
    expect(serv2.sent[0]!.body.input).toEqual([
      { type: "function_call_output", call_id: "c1", output: "r" },
      { type: "function_call_output", call_id: "c2", output: "r2" },
    ]);
  });

  it("refuses an expired pause and more than 10 pauses", async () => {
    const expired = await runGraphWithTools({
      graphId: "gr_s",
      resume: { v: 1, graphId: "gr_s", responseId: "r", pauses: 1, pausedAtMs: 0, calls: [], outputs: [] },
      tools,
      runTool: async () => null,
      deps: { apiKey: "k", fetch: fakeServ([]).fetch, timeoutMs: 1000 },
      now: () => GRAPH_PAUSE_TTL_MS,
    });
    expect(!expired.ok && "transportErrorClass" in expired && expired.transportErrorClass).toBe("pause_expired");

    const replies = Array.from({ length: GRAPH_MAX_TOOL_PAUSES + 1 }, (_, i) => ({ body: pause(`resp_${i}`, [{ callId: `c${i}`, name: "search_listings" }]) }));
    const many = await runGraphWithTools({
      graphId: "gr_s",
      runInput: {},
      tools,
      runTool: async () => "r",
      deps: { apiKey: "k", fetch: fakeServ(replies).fetch, timeoutMs: 1000 },
    });
    expect(!many.ok && "transportErrorClass" in many && many.transportErrorClass).toBe("too_many_pauses");
  });
});

describe("agent loops on graphs", () => {
  const bodyTools = [
    { type: "function", name: "serv_prompt_guard" },
    { type: "function", name: "search_listings", description: "d", parameters: { type: "object" } },
    { type: "function", name: "submit_picks", parameters: { type: "object" } },
    { type: "function", name: "get_vin_decode", parameters: { type: "object" } },
    { type: "function", name: "ask_shopper", parameters: { type: "object" } },
  ];

  it("sends each graph only its own tools and never a SERV feature tool", () => {
    expect(loopGraphTools("F_SEARCH", bodyTools).map((t) => t.name)).toEqual(["search_listings", "get_vin_decode"]);
    expect(loopGraphTools("F_SHORTLIST", bodyTools).map((t) => t.name)).toEqual(["submit_picks"]);
    expect(loopGraphTools("F_INTAKE", bodyTools).map((t) => t.name)).toEqual(["ask_shopper"]);
  });

  it("starts with the task-style input, then resumes across a JSON checkpoint with only the tool outputs", async () => {
    const serv = fakeServ([
      { body: pause("resp_a", [{ callId: "call_1", name: "search_listings", args: { make: "Honda" } }]), runId: "run_1" },
      { body: final("resp_b", "Searched; 12 cars found.") },
    ]);
    let items: ResponsesInputItem[] = [responsesUserMessage("Find me a Honda under $15k near 85004")];
    const first = await postGraphLoopTurn({
      graph: "F_SEARCH",
      graphId: "gr_fs",
      product: "find",
      body: { instructions: "LOOP RULES", input: items, tools: bodyTools },
      apiKey: "k",
      fetch: serv.fetch,
      now: () => 10_000,
    });
    expect(first.ok).toBe(true);
    expect(first.graph).toMatchObject({ name: "F_SEARCH", runId: "run_1", resumed: false, pauses: 1 });
    const sentInput = JSON.parse(String(serv.sent[0]!.body.instructions)) as { task: string; request: string };
    expect(sentInput.task).toBe("find_search");
    expect(JSON.parse(sentInput.request)).toMatchObject({ product: "find", app_instructions: "LOOP RULES", conversation: ["Find me a Honda under $15k near 85004"] });
    expect((serv.sent[0]!.body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["search_listings", "get_vin_decode"]);

    // The loop runs the tool and appends the round, exactly as it does for a plain model; the checkpoint is JSON.
    items = appendResponsesToolRound({
      priorInput: items,
      responseOutput: (first.payload as { output: unknown }).output,
      outputs: [{ callId: "call_1", output: { listings: 12 } }],
    });
    items = JSON.parse(JSON.stringify(items)) as ResponsesInputItem[];
    expect(planLoopGraphCall({ graphId: "gr_fs", items, nowMs: 20_000 }).kind).toBe("resume");

    const second = await postGraphLoopTurn({
      graph: "F_SEARCH",
      graphId: "gr_fs",
      product: "find",
      body: { instructions: "LOOP RULES", input: items, tools: bodyTools },
      apiKey: "k",
      fetch: serv.fetch,
      now: () => 20_000,
    });
    expect(second.ok).toBe(true);
    expect(serv.sent[1]!.body).toMatchObject({
      model: "gr_fs",
      previous_response_id: "resp_a",
      input: [{ type: "function_call_output", call_id: "call_1", output: JSON.stringify({ listings: 12 }) }],
    });
    expect(serv.sent[1]!.body.instructions).toBeUndefined();
  });

  it("starts a new run (with the history) for another graph, a user message after the pause, or an expired pause", () => {
    const stamped = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_fs",
      response_id: "resp_a",
      pauses: 1,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const base = appendResponsesToolRound({ priorInput: [], responseOutput: stamped.output, outputs: [{ callId: "c1", output: "x" }] });
    expect(planLoopGraphCall({ graphId: "gr_other", items: base, nowMs: 1 }).kind).toBe("new");
    expect(planLoopGraphCall({ graphId: "gr_fs", items: [...base, responsesUserMessage("nudge")], nowMs: 1 }).kind).toBe("new");
    expect(planLoopGraphCall({ graphId: "gr_fs", items: base, nowMs: GRAPH_PAUSE_TTL_MS }).kind).toBe("new");
    expect(planLoopGraphCall({ graphId: "gr_fs", items: base.slice(0, 1), nowMs: 1 }).kind).toBe("new");
    const input = buildLoopGraphRunInput({ graph: "F_SHORTLIST", product: "find", instructions: "R", items: base });
    expect(JSON.parse(input.request).tool_history).toEqual([{ tool: "search_listings", arguments: "{}", result: "x" }]);
  });

  it("does not start a rotated F_SEARCH run when the platform refuses a late resume", async () => {
    const stamped = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_fs",
      response_id: "resp_a",
      pauses: 1,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({ priorInput: [], responseOutput: stamped.output, outputs: [{ callId: "c1", output: "x" }] });
    const serv = fakeServ([{ status: 400, body: { error: { message: "run is not waiting" } } }]);
    const turn = await postGraphLoopTurn({ graph: "F_SEARCH", graphId: "gr_fs", product: "find", body: { input: items, tools: [] }, apiKey: "k", fetch: serv.fetch, now: () => 1 });
    expect(turn.ok).toBe(false);
    expect(serv.sent).toHaveLength(1);
    expect(serv.sent[0]!.body.previous_response_id).toBe("resp_a");
    expect(turn.error).toMatch(/not waiting/);
  });

  it("starts a new run when the current one is already at the rotate-after-pauses mark", () => {
    const stamped = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_fs",
      response_id: "resp_a",
      pauses: GRAPH_ROTATE_AFTER_PAUSES,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({
      priorInput: [],
      responseOutput: stamped.output,
      outputs: [{ callId: "c1", output: "x" }],
    });
    expect(planLoopGraphCall({ graphId: "gr_fs", items, nowMs: 1 }).kind).toBe("new");
    const earlier = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_fs",
      response_id: "resp_a",
      pauses: GRAPH_ROTATE_AFTER_PAUSES - 1,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const earlyItems = appendResponsesToolRound({
      priorInput: [],
      responseOutput: earlier.output,
      outputs: [{ callId: "c1", output: "x" }],
    });
    expect(planLoopGraphCall({ graphId: "gr_fs", items: earlyItems, nowMs: 1 }).kind).toBe("resume");
  });

  it("does not start a rotated R_SEARCH run when a resume returns a server_error Graph run failed", async () => {
    const stamped7 = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_rs",
      response_id: "resp_a",
      pauses: 1,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({
      priorInput: [],
      responseOutput: stamped7.output,
      outputs: [{ callId: "c1", output: "x" }],
    });
    const serv = fakeServ([
      { status: 502, body: { error: { type: "server_error", message: "Graph run failed. Please retry." } } },
    ]);
    const turn = await postGraphLoopTurn({
      graph: "R_SEARCH",
      graphId: "gr_rs",
      product: "resale",
      body: { input: items, tools: [] },
      apiKey: "k",
      fetch: serv.fetch,
      now: () => 1,
    });
    expect(turn.ok).toBe(false);
    expect(serv.sent).toHaveLength(1);
    expect(serv.sent[0]!.body.previous_response_id).toBe("resp_a");
    expect(turn.error).toMatch(/Graph run failed/);
  });

  it("keeps the plain Responses call when the step's graph is not configured, without graph stamps", async () => {
    const serv = fakeServ([{ body: final("r", "plain") }]);
    const stamped = { type: "function_call", call_id: "c", name: "x", arguments: "{}", graph_run: { graph_id: "g" } };
    await routeLoopTurn({
      product: "find",
      servStep: "search",
      selectionHop: false,
      forceTerminalTool: false,
      body: { model: BASE_MODEL, input: [stamped] },
      apiKey: "k",
      fetch: serv.fetch,
      env: {},
    });
    expect(serv.sent[0]!.body.model).toBe(BASE_MODEL);
    expect(serv.sent[0]!.body.input).toEqual([{ type: "function_call", call_id: "c", name: "x", arguments: "{}" }]);
    expect(stripGraphRunMarks("x")).toBe("x");
  });
});

describe("single-call profiles on mode graphs", () => {
  it("answers a Check profile from C_CHECK with the profile's reply format and returns the text to the caller's validator", async () => {
    const serv = fakeServ([{ body: final("r", '```json\n{"ok":true}\n```'), runId: "run_c" }]);
    const result = await withGraphMode("check", () =>
      runServ("check_rules", { user: '{"facts":{}}' }, { apiKey: "k", fetch: serv.fetch, env: { SERV_GRAPH_C_CHECK_ID: "gr_check" } }),
    );
    expect(result.ok && result.text).toBe('{"ok":true}');
    expect(result.ok && result.model).toBe("graph:gr_check");
    expect(serv.sent[0]!.body.model).toBe("gr_check");
    const runInput = JSON.parse(String(serv.sent[0]!.body.instructions)) as Record<string, string>;
    expect(Object.keys(runInput).sort()).toEqual(["reply_format", "request", "task"]);
    const request = JSON.parse(runInput.request) as { facts: object; check_evidence: Array<{ id: string; content: string }> };
    expect(request.facts).toEqual({});
    expect(request.check_evidence).toEqual([{ id: "facts", content: "{}" }]);
    expect(runInput.task).toBe("check_rules");
    expect(runInput.task).not.toMatch(/You are|Apply the listing/);
  });

  it("treats a tool request from a task graph as a failure", async () => {
    const serv = fakeServ([{ body: pause("r", [{ callId: "c", name: "x" }]) }]);
    const result = await withGraphMode("radar", () =>
      runServ("radar_guard", { user: "hi" }, { apiKey: "k", fetch: serv.fetch, env: { SERV_GRAPH_D_TRIAGE_ID: "gr_t" } }),
    );
    expect(result.ok).toBe(false);
  });

  it("sends radar_guard as the short task name with a watches JSON request", async () => {
    const serv = fakeServ([{ body: final("r", "allow"), runId: "run_g" }]);
    const user = JSON.stringify({
      watches: [{ id: "w1", label: "Dallas SUVs", mode: "personal", zip: "75201", budget: 20000, brief: "family SUV" }],
    });
    const result = await withGraphMode("radar", () =>
      runServ("radar_guard", { user }, { apiKey: "k", fetch: serv.fetch, env: { SERV_GRAPH_D_TRIAGE_ID: "gr_t" } }),
    );
    expect(result.ok && result.text).toBe("allow");
    const runInput = JSON.parse(String(serv.sent[0]!.body.instructions)) as Record<string, string>;
    expect(runInput.task).toBe("radar_guard");
    expect(JSON.parse(runInput.request)).toEqual(JSON.parse(user));
    expect(JSON.parse(runInput.reply_format)).toBe("allow or block");
  });

  it("sends D_ALERT verdict_decide as the short task name, not the stuffed legacy system prompt", async () => {
    const serv = fakeServ([{ body: final("r", '{"report_verdict_decision":{"verdict":"needs_inspection","note":"Check the ask."}}'), runId: "run_d" }]);
    const result = await withGraphMode("radar", () =>
      runServ("verdict_decide", { user: '{"facts":{"vin":"1G1ZE5ST4HF118731","priceUsd":1000}}' }, { apiKey: "k", fetch: serv.fetch, env: { SERV_GRAPH_D_ALERT_ID: "gr_10a387239becbc80" } }),
    );
    expect(result.ok && result.text).toContain("needs_inspection");
    expect(serv.sent[0]!.body.model).toBe("gr_10a387239becbc80");
    const runInput = JSON.parse(String(serv.sent[0]!.body.instructions)) as Record<string, string>;
    expect(runInput.task).toBe("verdict_decide");
    expect(runInput.task).not.toMatch(/You are/);
  });

  it("fails closed without any HTTP under SERV_GRAPH_ONLY when no graph covers the call", async () => {
    const serv = fakeServ([]);
    const result = await runServ("find_pick", { user: "{}" }, { apiKey: "k", fetch: serv.fetch, env: { SERV_GRAPH_ONLY: "1" } });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe(PLAIN_SERV_DISABLED);
    expect(serv.sent).toHaveLength(0);

    const prev = process.env.SERV_GRAPH_ONLY;
    process.env.SERV_GRAPH_ONLY = "1";
    try {
      const turn = await postServResponsesTurn({ apiKey: "k", fetch: serv.fetch, body: { model: BASE_MODEL } });
      expect(turn).toMatchObject({ ok: false, error: PLAIN_SERV_DISABLED });
      expect(serv.sent).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env.SERV_GRAPH_ONLY;
      else process.env.SERV_GRAPH_ONLY = prev;
    }
  });
});

describe("per-mode decide graphs", () => {
  it("prefers each mode's own decide graph and reads it in the v4 format", () => {
    const env = { SERV_GRAPH_FIND_DECIDE_V4_ID: "gr_v4", SERV_GRAPH_RESALE_DECIDE_V4_ID: "gr_v4", SERV_GRAPH_F_DECIDE_ID: "gr_f", SERV_GRAPH_R_DECIDE_ID: "gr_r", SERV_GRAPH_D_ALERT_ID: "gr_d" };
    expect(findDecideGraphId(env)).toBe("gr_f");
    expect(resaleDecideGraphId(env)).toBe("gr_r");
    expect(findDecideGraphId({ SERV_GRAPH_FIND_DECIDE_V4_ID: "gr_v4" })).toBe("gr_v4");
    for (const id of ["gr_f", "gr_r", "gr_d"]) expect(isDecideGraphV4(id, env)).toBe(true);
  });

  it("wraps Radar's flip decide input as a task-style D_ALERT run", async () => {
    const base = vi.fn(async (input: { graphId: string; instructions: string }) => ({ ok: true, text: "Pick: car_1", payload: null, meta: {} }) as never);
    const run = wrapDecideRunnerAsTask(RADAR_FLIP_DECIDE_TASK, base as never);
    await run({ graphId: "gr_d", instructions: '{"cars":[]}', deps: { apiKey: "k", timeoutMs: 1 } });
    const sent = JSON.parse(base.mock.calls[0]![0].instructions) as Record<string, string>;
    expect(sent.task).toBe("radar_flip_decide");
    expect(JSON.parse(sent.request)).toEqual({ cars: [], check_evidence: [] });
    expect(sent.reply_format).toContain("Pick:");
  });
});

describe("intake HTTP deadline (live Find #4)", () => {
  it("gives F_INTAKE and R_INTAKE a short deadline instead of the 210s search wait", () => {
    expect(SERV_INTAKE_HTTP_DEADLINE_MS).toBe(45_000);
    expect(loopGraphHttpDeadlineMs("F_INTAKE")).toBe(45_000);
    expect(loopGraphHttpDeadlineMs("R_INTAKE")).toBe(45_000);
    expect(loopGraphHttpDeadlineMs("F_SEARCH")).toBeGreaterThan(120_000);
    expect(loopGraphHttpDeadlineMs("F_SHORTLIST")).toBe(loopGraphHttpDeadlineMs("F_SEARCH"));
  });
});
