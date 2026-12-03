import { describe, expect, it, vi } from "vitest";
import {
  GRAPH_UNBILLED_502_RETRY_DELAY_MS,
  GRAPH_UNBILLED_502_RETRY_MIN_REMAINING_MS,
  postServGraph,
  shouldRetryUnbilledNewRun502,
  UNBILLED_NEW_RUN_502_MESSAGE,
} from "./graph-session";

const FLAKE_BODY = {
  error: { type: "server_error", message: UNBILLED_NEW_RUN_502_MESSAGE },
};

function flakeCheck(over: Partial<Parameters<typeof shouldRetryUnbilledNewRun502>[0]> = {}) {
  return shouldRetryUnbilledNewRun502({
    httpStatus: 502,
    usage: null,
    error: `server_error: ${UNBILLED_NEW_RUN_502_MESSAGE}`,
    timeoutMs: 30_000,
    elapsedMs: 12_000,
    ...over,
  });
}

describe("shouldRetryUnbilledNewRun502", () => {
  it("allows exactly the unbilled new-run 502 flake when time remains", () => {
    expect(flakeCheck()).toBe(true);
  });

  it("never retries a resume, a billed turn, a different status, or a different message", () => {
    expect(flakeCheck({ previousResponseId: "resp_1" })).toBe(false);
    expect(flakeCheck({ usage: { input_tokens: 100 } })).toBe(false);
    expect(flakeCheck({ httpStatus: 500 })).toBe(false);
    expect(flakeCheck({ error: "server_error: Graph run failed." })).toBe(false);
  });

  it("does not retry when the remaining timing budget is too small", () => {
    expect(
      flakeCheck({ timeoutMs: 13_000, elapsedMs: 13_000 - GRAPH_UNBILLED_502_RETRY_MIN_REMAINING_MS + 1 }),
    ).toBe(false);
    expect(
      flakeCheck({ timeoutMs: 13_000, elapsedMs: 13_000 - GRAPH_UNBILLED_502_RETRY_MIN_REMAINING_MS }),
    ).toBe(true);
  });
});

describe("postServGraph unbilled 502 retry", () => {
  const okBody = {
    id: "resp_ok",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
    usage: { input_tokens: 10, output_tokens: 2 },
  };

  it("retries a new unbilled 502 once and returns the second response", async () => {
    const fetchImpl = vi.fn(async () => {
      if (fetchImpl.mock.calls.length === 1) {
        return new Response(JSON.stringify(FLAKE_BODY), { status: 502 });
      }
      return new Response(JSON.stringify(okBody), {
        status: 200,
        headers: { "x-openserv-request-id": "run_retry" },
      });
    });
    const slept: number[] = [];
    const result = await postServGraph({
      graphId: "gr_test",
      instructions: "{}",
      deps: {
        apiKey: "k",
        fetch: fetchImpl as unknown as typeof fetch,
        timeoutMs: 30_000,
        sleepMs: async (ms) => {
          slept.push(ms);
        },
      },
    });
    expect(slept).toEqual([GRAPH_UNBILLED_502_RETRY_DELAY_MS]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe("done");
    expect(result.meta.runId).toBe("run_retry");
    expect(result.meta.retriedUnbilled502).toBe(true);
    const sent = (fetchImpl.mock.calls as unknown as Array<[unknown, RequestInit | undefined]>).map(([, init]) =>
      JSON.parse(String(init?.body)) as Record<string, unknown>,
    );
    expect(sent[0]?.previous_response_id).toBeUndefined();
    expect(sent[1]?.previous_response_id).toBeUndefined();
    expect(sent[1]?.instructions).toBe("{}");
  });

  it("does not retry a resume that returns the same 502", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(FLAKE_BODY), { status: 502 }));
    const result = await postServGraph({
      graphId: "gr_test",
      previousResponseId: "resp_paused",
      toolOutputs: [{ callId: "c1", output: "{}" }],
      deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch, timeoutMs: 30_000 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.meta.httpStatus).toBe(502);
    expect(result.meta.retriedUnbilled502).toBeUndefined();
    expect(result.error).toContain(UNBILLED_NEW_RUN_502_MESSAGE);
  });

  it("does not retry a billed 502", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...FLAKE_BODY, usage: { input_tokens: 80, output_tokens: 0 } }), { status: 502 }),
    );
    const result = await postServGraph({
      graphId: "gr_test",
      instructions: "{}",
      deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch, timeoutMs: 30_000 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
  });

  it("surfaces a nested graph script_error in the error and in the log", async () => {
    const body = {
      error: { type: "server_error", message: UNBILLED_NEW_RUN_502_MESSAGE },
      steps: [
        {
          name: "count_table_rows",
          details: 'Script step "count_table_rows" failed (script_error): request must contain a string confirmed_brief and an array cars',
        },
      ],
    };
    const warnings: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line) => {
      warnings.push(String(line));
    });
    const result = await postServGraph({
      graphId: "gr_triage",
      instructions: "{}",
      previousResponseId: "resp_paused",
      toolOutputs: [{ callId: "c1", output: "{}" }],
      deps: { apiKey: "k", fetch: async () => new Response(JSON.stringify(body), { status: 502 }), timeoutMs: 30_000 },
    });
    spy.mockRestore();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("script_error");
    expect(result.error).toContain("confirmed_brief");
    expect(warnings.some((line) => line.includes("[serv_graph] script_error") && line.includes("count_table_rows"))).toBe(true);
  });

});

describe("postServGraph usage", () => {
  it("logs the usage object as returned on [serv_graph] io, with the run id, and adds the call to the ledger", async () => {
    const { currentRunUsage, withRunUsage } = await import("@/io/run-usage-ledger");
    const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
    const body = { id: "resp_u_1", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }], usage };
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await withRunUsage(async () => {
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "x-openserv-request-id": "run_u" } }));
        await postServGraph({ graphId: "gr_test", instructions: "{}", deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch, timeoutMs: 30_000 } });
        const tag = currentRunUsage()!.runId;
        const line = info.mock.calls.map((row) => String(row[0])).find((text) => text.startsWith("[serv_graph] io"))!;
        expect(line).toContain(`appRunId=${tag}`);
        expect(line).toContain(`usage=${JSON.stringify(usage)}`);
        expect(line).toContain("cost=none");
        expect(currentRunUsage()!.serv).toMatchObject([{ responseId: "resp_u_1", graphRunId: "run_u", tokens: { total: 12 }, cost: null }]);
      });
    } finally {
      info.mockRestore();
    }
  });
});
