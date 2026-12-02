import { describe, expect, it, vi } from "vitest";
import { appendResponsesToolRound, responsesUserMessage, type ResponsesInputItem } from "./agent-tool-loop-protocol";
import {
  buildLoopGraphRunInput,
  planLoopGraphCall,
  postGraphLoopTurn,
  stampGraphCalls,
  SEARCH_GRAPH_NEW_RUN_REQUEST_MAX_CHARS,
} from "./graph-loop-adapter";
import {
  GRAPH_SEARCH_MAX_RESUMES,
  GRAPH_SEARCH_MAX_RUNS,
  SEARCH_PHASE_BOUND_ERROR,
  graphSearchMaxResumes,
  searchPhaseBoundNote,
  searchPhaseRequestField,
  searchPhaseShouldEnd,
  searchPhaseShouldRefuseResume,
} from "./search-phase";

type Sent = { url: string; body: Record<string, unknown> };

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
  output: calls.map((c) => ({
    type: "function_call",
    call_id: c.callId,
    name: c.name,
    arguments: JSON.stringify(c.args ?? {}),
  })),
});

describe("search phase bounds", () => {
  it("allows a new run plus two resumes, then stops", () => {
    expect(graphSearchMaxResumes({})).toBe(2);
    expect(graphSearchMaxResumes({ SERV_GRAPH_SEARCH_MAX_RESUMES: "1" })).toBe(1);
    expect(searchPhaseShouldEnd(1)).toBe(false);
    expect(searchPhaseShouldEnd(2)).toBe(false);
    expect(searchPhaseShouldEnd(3)).toBe(true);
    expect(searchPhaseShouldRefuseResume(2)).toBe(false);
    expect(searchPhaseShouldRefuseResume(3)).toBe(true);
    expect(GRAPH_SEARCH_MAX_RESUMES).toBe(2);
    expect(GRAPH_SEARCH_MAX_RUNS).toBe(1);
  });

  it("resumes every tool output from one pause together", () => {
    const stamped = stampGraphCalls(
      pause("resp_plan", [
        { callId: "s1", name: "search_listings" },
        { callId: "s2", name: "search_listings" },
        { callId: "s3", name: "search_listings" },
        { callId: "s4", name: "search_listings" },
      ]),
      { graph_id: "gr_rs", response_id: "resp_plan", pauses: 1, paused_at_ms: 0 },
    ) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({
      priorInput: [responsesUserMessage("Dallas 75201")],
      responseOutput: stamped.output,
      outputs: [
        { callId: "s1", output: { returned: 20 } },
        { callId: "s2", output: { returned: 18 } },
        { callId: "s3", output: { returned: 22 } },
        { callId: "s4", output: { returned: 15 } },
      ],
    });
    const plan = planLoopGraphCall({ graphId: "gr_rs", items, nowMs: 1 });
    expect(plan.kind).toBe("resume");
    if (plan.kind !== "resume") return;
    expect(plan.pauses).toBe(1);
    expect(plan.outputs.map((row) => row.callId)).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("puts a compact search_phase contract on a new-run request", () => {
    const run = buildLoopGraphRunInput({
      graph: "R_SEARCH",
      product: "resale",
      instructions: "rules",
      items: [responsesUserMessage("CONFIRMED Dallas 75201, 75 mi, 15000")],
    });
    const request = JSON.parse(run.request) as { search_phase: ReturnType<typeof searchPhaseRequestField> };
    expect(request.search_phase).toEqual(searchPhaseRequestField(2));
    expect(JSON.stringify(run).length).toBeLessThan(SEARCH_GRAPH_NEW_RUN_REQUEST_MAX_CHARS);
  });

  it("refuses a third resume without another SERV call", async () => {
    const stamped = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_rs",
      response_id: "resp_a",
      pauses: 3,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({
      priorInput: [],
      responseOutput: stamped.output,
      outputs: [{ callId: "c1", output: "x" }],
    });
    const serv = fakeServ([]);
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
    expect(turn.searchPhaseEnded).toBe(true);
    expect(turn.error).toBe(SEARCH_PHASE_BOUND_ERROR);
    expect(serv.sent).toHaveLength(0);
    expect(searchPhaseBoundNote(38).reason).toBe("phase_bound");
  });

  it("does not start a rotated search run after a resume 502", async () => {
    const stamped = stampGraphCalls(pause("resp_a", [{ callId: "c1", name: "search_listings" }]), {
      graph_id: "gr_rs",
      response_id: "resp_a",
      pauses: 1,
      paused_at_ms: 0,
    }) as { output: ResponsesInputItem[] };
    const items = appendResponsesToolRound({
      priorInput: [],
      responseOutput: stamped.output,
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
    expect(turn.searchPhaseEnded).toBeFalsy();
    expect(turn.error).toMatch(/Graph run failed/);
    expect(serv.sent).toHaveLength(1);
    expect(serv.sent[0]!.body.previous_response_id).toBe("resp_a");
  });
});
