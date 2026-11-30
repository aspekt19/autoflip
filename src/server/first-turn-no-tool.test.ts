import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { runFindChatTurn } from "@/server/find-chat";
import { runResaleChatTurn } from "@/server/resale-chat";
import { FIRST_TURN_RETRY_MESSAGE, noToolReplyOf } from "@/server/serv/first-turn-reply";

/**
 * Prod resale chat ba3dacdf (2026-11-28 14:36 UTC): the very first SERV turn came back with
 * status "incomplete" / incomplete_details.reason "content_filter" and the text "I can't share that."
 * (no function_call). The runner returned "First tools-mode response had no function_call items." and the
 * chat layer ended the session, so the shopper lost the chat and the input. Reproduced against live SERV:
 * about 1 in 10 identical first turns is refused this way; the rest return submit_brief.
 */
const filtered = () => ({
  id: "resp_filtered",
  status: "incomplete",
  incomplete_details: { reason: "content_filter" },
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "I can't share that.", annotations: [] }] }],
});
const textOnly = (text: string) => ({
  id: "resp_text",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }],
});
const emptyOutput = () => ({ id: "resp_empty", status: "completed", output: [] });
const briefCall = () => ({
  id: "resp_brief",
  status: "completed",
  output: [
    {
      type: "function_call",
      call_id: "call_1",
      name: "submit_brief",
      arguments: JSON.stringify({
        summary: "Find used sedans near Dallas under $15,000 and 100,000 miles.",
        budget: { maxUsd: 15000, userQuote: "Buy at $15,000 or less" },
        zip: "75201",
        radiusMi: 50,
        notes: "Proposed radius 50 miles.",
        limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
        budgetOnly: false,
        hardConstraints: [{ key: "bodyStyle", value: "sedan" }],
        riskNotes: [{ key: "bodyStyle", risk: "Sedan-only inventory may limit profitable opportunities." }],
      }),
    },
  ],
});

function serv(replies: Array<Record<string, unknown>>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (!String(input).includes(["", "responses"].join("/"))) return new Response("{}", { status: 404 });
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const next = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
    return new Response(JSON.stringify(next), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetchImpl, bodies };
}

const MESSAGE = "I want to flip used sedans near Dallas, TX, ZIP 75201. Buy at $15,000 or less, under 100,000 miles, aim for about $1,500 profit after fees.";
const base = { userId: "u1", skipCredit: true, servKey: "k", autodevKey: "a" };

type Turn = typeof runResaleChatTurn;
const surfaces: Array<[string, Turn | typeof runFindChatTurn]> = [
  ["Resale", runResaleChatTurn],
  ["Find", runFindChatTurn],
];

describe("noToolReplyOf", () => {
  it("never surfaces a content-filter refusal as chat text; passes real text through", () => {
    expect(noToolReplyOf(filtered())).toEqual({ text: null, contentFiltered: true });
    expect(noToolReplyOf(textOnly("I can't share that.")).text).toBeNull();
    expect(noToolReplyOf(textOnly("What is your budget?")).text).toBe("What is your budget?");
    expect(noToolReplyOf(emptyOutput()).text).toBeNull();
  });
});

describe.each(surfaces)("%s chat: a first reply without a function call never kills the chat", (_name, run) => {
  const turn = run as (input: Record<string, unknown>) => Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;

  it("a one-off content-filter refusal is retried and the shopper gets the brief card", async () => {
    const s = serv([filtered(), briefCall()]);
    const out = await turn({ ...base, kv: new MemoryKv(), message: MESSAGE, fetchImpl: s.fetchImpl });
    expect(s.bodies).toHaveLength(2);
    expect(out.body.status).toBe("brief");
    expect(out.body.brief).toBeTruthy();
  });

  it("an empty output is retried; the second retry forces a tool call (tool_choice required)", async () => {
    const s = serv([emptyOutput(), emptyOutput(), briefCall()]);
    const out = await turn({ ...base, kv: new MemoryKv(), message: MESSAGE, fetchImpl: s.fetchImpl });
    expect(s.bodies.map((b) => b.tool_choice)).toEqual(["auto", "auto", "required"]);
    expect(out.body.status).toBe("brief");
  });

  it("a real text answer becomes a normal chat message and the chat continues from it", async () => {
    const kv = new MemoryKv();
    const s = serv([textOnly("How far from Dallas should I look?"), textOnly("How far from Dallas should I look?"), textOnly("How far from Dallas should I look?")]);
    const out = await turn({ ...base, kv, message: MESSAGE, fetchImpl: s.fetchImpl });
    expect(out.ok).toBe(true);
    expect(out.body.status).toBe("ask");
    expect(out.body.question).toBe("How far from Dallas should I look?");
    expect(JSON.stringify(out.body)).not.toMatch(/function_call|tools-mode/i);
    // The shopper replies and the same chat goes on to the brief.
    const s2 = serv([briefCall()]);
    const next = await turn({ ...base, kv, sessionId: out.body.sessionId, message: "50 miles is fine", fetchImpl: s2.fetchImpl });
    expect(next.body.status).toBe("brief");
  });

  it("persistent refusals leave a plain-English message, the chat open, and no raw internals", async () => {
    const kv = new MemoryKv();
    const s = serv([filtered(), filtered(), filtered()]);
    const out = await turn({ ...base, kv, message: MESSAGE, fetchImpl: s.fetchImpl });
    expect(s.bodies.length).toBeLessThanOrEqual(3);
    expect(out.ok).toBe(true);
    expect(out.body.status).toBe("ask");
    expect(out.body.question).toBe(FIRST_TURN_RETRY_MESSAGE);
    expect(JSON.stringify(out.body)).not.toMatch(/function_call|tools-mode|content_filter|incomplete/i);
    expect(out.body.result).toBeUndefined();
    expect(out.body.charged).toBe(false);
    // Resending in the same chat works (the session is not done, input is kept).
    const s2 = serv([briefCall()]);
    const again = await turn({ ...base, kv, sessionId: out.body.sessionId, message: MESSAGE, fetchImpl: s2.fetchImpl });
    expect(again.body.status).toBe("brief");
    expect(again.body.sessionId).toBe(out.body.sessionId);
  });
});
