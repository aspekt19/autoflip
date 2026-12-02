import { afterEach, describe, expect, it } from "vitest";
import { graphTextToolCalls, postGraphLoopTurn } from "./graph-loop-adapter";
import { responsesUserMessage } from "./agent-tool-loop-protocol";

const OFFERED = ["ask_shopper", "record_shopper_facts", "submit_brief"];

function textPayload(text: string) {
  return { id: "resp_t", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] };
}

function callsOf(payload: unknown) {
  return ((payload as { output: Array<Record<string, unknown>> }).output).filter((item) => item.type === "function_call");
}

describe("graph final text written as a tool call (tool step generated as a script)", () => {
  it("maps one JSON call naming an offered tool", () => {
    const out = graphTextToolCalls(textPayload(JSON.stringify({ tool: "ask_shopper", arguments: { question: "What is your budget?" } })), OFFERED);
    expect(callsOf(out)).toEqual([
      { type: "function_call", call_id: "resp_t_text_1", name: "ask_shopper", arguments: JSON.stringify({ question: "What is your budget?" }) },
    ]);
  });

  it("maps a fenced list and string arguments", () => {
    const text = "```json\n" + JSON.stringify([
      { name: "record_shopper_facts", arguments: JSON.stringify({ zip: "85001" }) },
      { name: "submit_brief", args: { summary: "x" } },
    ]) + "\n```";
    expect(callsOf(graphTextToolCalls(textPayload(text), OFFERED)).map((c) => c.name)).toEqual(["record_shopper_facts", "submit_brief"]);
  });

  it("keeps plain text, unknown tools and partial matches as text", () => {
    for (const text of [
      "What is your budget?",
      JSON.stringify({ tool: "search_listings", arguments: {} }),
      JSON.stringify([{ tool: "ask_shopper", arguments: { question: "q" } }, { tool: "nope", arguments: {} }]),
      JSON.stringify({ tool: "ask_shopper" }),
    ]) {
      expect(callsOf(graphTextToolCalls(textPayload(text), OFFERED))).toEqual([]);
    }
  });

  it("leaves real function_call pauses alone", () => {
    const payload = { id: "r", output: [{ type: "function_call", call_id: "c1", name: "ask_shopper", arguments: "{}" }] };
    expect(graphTextToolCalls(payload, OFFERED)).toBe(payload);
  });
});

describe("postGraphLoopTurn with a text-written call", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("returns the call as a function_call item without a resume mark", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify(textPayload(JSON.stringify({ tool: "ask_shopper", arguments: { question: "Budget?" } }))), { status: 200 });
    const turn = await postGraphLoopTurn({
      graph: "F_INTAKE",
      graphId: "gr_intake",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      body: {
        instructions: "app rules",
        input: [responsesUserMessage("I need a car in Phoenix")],
        tools: OFFERED.map((name) => ({ type: "function", name, parameters: { type: "object" } })),
      },
    });
    expect(turn.ok).toBe(true);
    const calls = callsOf(turn.payload);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("ask_shopper");
    expect(calls[0]!.graph_run).toBeUndefined();
  });
});
