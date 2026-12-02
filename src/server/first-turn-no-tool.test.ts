import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { restoreFindChatSession, runFindChatTurn, storeFindChatSession, type FindChatSession } from "@/server/find-chat";
import { runResaleChatTurn } from "@/server/resale-chat";
import { parseAskShopperArgs } from "@/server/find-agent/tools";
import { FIRST_TURN_RETRY_MESSAGE, isUsableShopperFacingText, noToolReplyOf } from "@/server/serv/first-turn-reply";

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
        limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: 100000, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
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

  it("drops a platform placeholder and leaves a normal intake question untouched", () => {
    expect(noToolReplyOf(textOnly("redacted")).text).toBeNull();
    expect(noToolReplyOf(textOnly("Redacted")).text).toBeNull();
    expect(noToolReplyOf(textOnly("[redacted]")).text).toBeNull();
    expect(isUsableShopperFacingText("redacted")).toBe(false);
    const question = "What's your ZIP, and is a 50-mile radius around Atlanta okay?";
    expect(noToolReplyOf(textOnly(question)).text).toBe(question);
    expect(isUsableShopperFacingText(question)).toBe(true);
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


describe("ask_shopper and first-turn chat refuse platform placeholders", () => {
  it("rejects ask_shopper({ question: \"redacted\" }) and accepts a real question", () => {
    expect(parseAskShopperArgs({ question: "redacted" }).ok).toBe(false);
    const ok = parseAskShopperArgs({ question: "What ZIP should I search from?" });
    expect(ok).toEqual({ ok: true, value: { question: "What ZIP should I search from?" } });
  });

  it("Find chat does not show the literal word redacted; a normal intake reply still becomes the question", async () => {
    const kv = new MemoryKv();
    const blocked = serv([textOnly("redacted"), textOnly("redacted"), textOnly("redacted")]);
    const out = await runFindChatTurn({ ...base, kv, message: MESSAGE, fetchImpl: blocked.fetchImpl });
    expect(out.ok).toBe(true);
    expect(out.body.status).toBe("ask");
    expect(out.body.question).toBe(FIRST_TURN_RETRY_MESSAGE);
    expect(JSON.stringify(out.body)).not.toMatch(/\bredacted\b/i);
    expect(out.body.sessionId).toBeTruthy();

    const asked = serv([textOnly("What ZIP should I search from?")]);
    const ok = await runFindChatTurn({
      ...base,
      kv: new MemoryKv(),
      message: "Reliable family SUV under $25k near Atlanta, 90k miles, 50 miles.",
      fetchImpl: asked.fetchImpl,
    });
    expect(ok.body.status).toBe("ask");
    expect(ok.body.question).toBe("What ZIP should I search from?");
  });
});


describe("restoreFindChatSession", () => {
  it("returns the stored transcript for the owner and hides it from another account", async () => {
    const kv = new MemoryKv();
    const session = {
      sessionId: "sess_restore",
      userId: "u1",
      messages: [
        { role: "user", content: "Family SUV under $25k near Atlanta." },
        { role: "assistant", content: "What ZIP should I search from?" },
      ],
      checkpoint: null,
      status: "awaiting_user",
      pendingQuestion: "What ZIP should I search from?",
      pendingBrief: null,
      confirmedBrief: null,
      spendKey: "sk",
      idempotencyKey: "sess_restore",
      reserved: false,
      charged: false,
      result: null,
      error: null,
      updatedAt: new Date().toISOString(),
    } as FindChatSession;
    await storeFindChatSession(kv, session);
    const own = await restoreFindChatSession(kv, "u1", "sess_restore");
    expect(own).toMatchObject({
      ok: true,
      status: "ask",
      question: "What ZIP should I search from?",
      messages: session.messages,
    });
    expect(await restoreFindChatSession(kv, "other", "sess_restore")).toBeNull();
  });
});
