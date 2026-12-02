import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyFindAgentGuardrails, validateFindAgentVerdict, validateFindSubmitPicks } from "@/domain/find-agent";
import { TtlCache } from "@/io/cache";
import { MemoryCounter } from "@/io/quota";
import type { Listing } from "@/domain/types";
import { isServChatCompletionsUrl, isServResponsesUrl } from "@/server/serv/agent-chat-turn";
import type { AgentLoopCheckpoint } from "@/server/serv/agent-loop-checkpoint";
import { responsesUserMessage } from "@/server/serv/agent-tool-loop-protocol";
import { runFindAgentLoop } from "./loop";

const VIN = "JTMRWRFV0KJ123456";

function listing(partial?: Partial<Listing>): Listing {
  return {
    vin: VIN,
    year: 2021,
    make: "Toyota",
    model: "RAV4",
    trim: "XLE",
    miles: 42000,
    priceUsd: 24_500,
    city: "Miami",
    state: "FL",
    zip: "33101",
    dealer: "Test Dealer",
    vdp: "https://example.com/vdp",
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: false,
    accidentCount: 0,
    oneOwner: true,
    ownerCount: 1,
    usageType: null,
    fuel: "Gasoline",
    engine: null,
    drivetrain: "AWD",
    bodyStyle: "SUV",
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "autodev",
    ...partial,
  };
}

function autodevListingsPayload(rows: Listing[]) {
  return {
    data: rows.map((row) => ({
      vin: row.vin,
      vehicle: {
        year: row.year,
        make: row.make,
        model: row.model,
        trim: row.trim,
        fuel: row.fuel,
        drivetrain: row.drivetrain,
        bodyStyle: row.bodyStyle,
      },
      retailListing: {
        price: row.priceUsd,
        miles: row.miles,
        used: true,
        vdp: row.vdp,
      },
      dealer: { name: row.dealer, city: row.city, state: row.state, zip: row.zip },
    })),
  };
}


const PICKS = JSON.stringify({
  summary: "Buy the RAV4 in budget.",
  confidence: "high",
  picks: [{ vin: VIN, label: "2021 Toyota RAV4", action: "buy", offerUsd: 24_000, why: "Clean asking price under budget." }],
  relaxedConditions: [],
  passReason: null,
});

describe("Find agent loop on SERV graphs (F_SEARCH → F_SHORTLIST)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SERV_GRAPH_F_SEARCH_ID = "gr_fsearch";
    process.env.SERV_GRAPH_F_SHORTLIST_ID = "gr_fshort";
    process.env.SERV_GRAPH_ONLY = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("searches on F_SEARCH with a tool pause and resume, then submits the picks on F_SHORTLIST; no plain SERV call", async () => {
    const graphBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/zip/")) {
        return new Response(JSON.stringify({ success: true, payload: { zip: "33101", city: "Miami", state: "FL", latitude: 25.7, longitude: -80.2 } }), { status: 200 });
      }
      if (url.includes("/listings")) return new Response(JSON.stringify(autodevListingsPayload([listing()])), { status: 200 });
      if (isServResponsesUrl(url) || isServChatCompletionsUrl(url)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        graphBodies.push(body);
        const tools = (body.tools as Array<{ name: string }> | undefined)?.map((t) => t.name) ?? [];
        if (body.model === "gr_fsearch") {
          expect(tools).not.toContain("submit_picks");
          expect(tools.some((name) => name.startsWith("serv_"))).toBe(false);
          if (!body.previous_response_id) {
            return new Response(
              JSON.stringify({
                id: "resp_search_1",
                output: [
                  {
                    type: "function_call",
                    call_id: "call_s1",
                    name: "search_listings",
                    arguments: JSON.stringify({ make: "Toyota", model: "RAV4", bodyStyle: null, bodyFamily: "suv", priceMaxUsd: 26000, milesMax: 60000, yearMin: 2019, yearMax: 2022, zip: "33101", radiusMi: 100, transmission: null, fuel: null, drivetrain: null, sort: null, limit: 10 }),
                  },
                ],
              }),
              { status: 200, headers: { "x-openserv-request-id": "run_search" } },
            );
          }
          return new Response(
            JSON.stringify({ id: "resp_search_2", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "One RAV4 found within budget." }] }] }),
            { status: 200 },
          );
        }
        if (body.model === "gr_fshort") {
          expect(tools).toContain("submit_picks");
          expect(tools).not.toContain("search_listings");
          return new Response(
            JSON.stringify({ id: `resp_short_${graphBodies.length}`, output: [{ type: "function_call", call_id: `call_pick_${graphBodies.length}`, name: "submit_picks", arguments: PICKS }] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { message: `unexpected model ${String(body.model)}` } }), { status: 400 });
      }
      return new Response("{}", { status: 404 });
    };

    const result = await runFindAgentLoop({
      note: "Toyota RAV4 under $26k near Miami 33101",
      mode: "next_action",
      deps: {
        servKey: "test-serv",
        autodevKey: "test-autodev",
        fetch: fetchImpl,
        budgetUsd: 26_000,
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      maxRounds: 10,
    });

    expect(graphBodies.every((body) => String(body.model).startsWith("gr_"))).toBe(true);
    expect(result.agentMode).toBe("tools"); // graphs force the tool loop even when next_action was asked
    const resume = graphBodies.find((body) => body.previous_response_id === "resp_search_1");
    expect(resume?.input).toEqual([expect.objectContaining({ type: "function_call_output", call_id: "call_s1" })]);
    expect(resume?.instructions).toBeUndefined();
    const firstShort = graphBodies.find((body) => body.model === "gr_fshort");
    const shortInput = JSON.parse(String(firstShort?.instructions)) as { task: string; request: string };
    expect(shortInput.task).toBe("find_shortlist");
    expect(JSON.parse(shortInput.request).earlier_tool_calls[0].tool).toBe("search_listings");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verdict.picks[0]?.vin).toBe(VIN);
    expect(result.journal.some((row) => row.kind === "serv" && String((row as { model?: string }).model).startsWith("graph:gr_"))).toBe(true);
  });

  it("a first F_INTAKE reply in plain text is the shopper question, with no re-run of the graph", async () => {
    process.env.SERV_GRAPH_F_INTAKE_ID = "gr_fintake";
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (isServResponsesUrl(String(input))) {
        calls += 1;
        return new Response(
          JSON.stringify({ id: "resp_i", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "What is your budget?" }] }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const result = await runFindAgentLoop({
      note: "I need a reliable used car for commuting in Phoenix",
      mode: "tools",
      requireBriefConfirm: true,
      deps: { servKey: "test-serv", autodevKey: "", fetch: fetchImpl, budgetUsd: null },
      maxRounds: 5,
    });
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    expect((result as { awaitKind?: string }).awaitKind).toBe("ask");
    expect((result as { question?: string }).question).toBe("What is your budget?");
  });

  it("after brief confirm, a leaked intake forceTerminalTool flag still starts on F_SEARCH, not F_SHORTLIST", async () => {
    process.env.SERV_GRAPH_F_INTAKE_ID = "gr_fintake";
    const models: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/zip/")) {
        return new Response(JSON.stringify({ success: true, payload: { zip: "30303", city: "Atlanta", state: "GA", latitude: 33.75, longitude: -84.39 } }), { status: 200 });
      }
      if (url.includes("/listings")) return new Response(JSON.stringify(autodevListingsPayload([listing({ zip: "30303", city: "Atlanta", state: "GA", priceUsd: 18_500 })])), { status: 200 });
      if (isServResponsesUrl(url) || isServChatCompletionsUrl(url)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        models.push(String(body.model));
        if (body.model === "gr_fsearch") {
          if (!body.previous_response_id) {
            return new Response(
              JSON.stringify({
                id: "resp_search_confirm_1",
                output: [
                  {
                    type: "function_call",
                    call_id: "call_confirm_s1",
                    name: "search_listings",
                    arguments: JSON.stringify({ make: null, model: null, bodyStyle: null, bodyFamily: "suv", priceMaxUsd: 20000, milesMax: 90000, yearMin: null, yearMax: null, zip: "30303", radiusMi: 50, transmission: "automatic", fuel: null, drivetrain: null, sort: null, limit: 10 }),
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({ id: "resp_search_confirm_2", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Found SUVs." }] }] }),
            { status: 200 },
          );
        }
        if (body.model === "gr_fshort") {
          const picks = JSON.stringify({
            summary: "Buy the RAV4 in budget.",
            confidence: "high",
            picks: [{ vin: VIN, label: "2021 Toyota RAV4", action: "buy", offerUsd: 18_000, why: "Clean asking price under budget." }],
            relaxedConditions: [],
            passReason: null,
          });
          return new Response(
            JSON.stringify({ id: "resp_short_confirm", output: [{ type: "function_call", call_id: "call_pick_confirm", name: "submit_picks", arguments: picks }] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { message: `unexpected model ${String(body.model)}` } }), { status: 400 });
      }
      return new Response("{}", { status: 404 });
    };

    const checkpoint: AgentLoopCheckpoint = {
      v: 1,
      product: "find",
      phase: "tools",
      toolRounds: 2,
      roundsCompleted: 2,
      responsesInput: [responsesUserMessage("reliable family SUV within 50 mi of 30303, <= $20,000")],
      messages: [{ role: "user", content: "reliable family SUV within 50 mi of 30303, <= $20,000" }],
      journal: [],
      knownVins: [],
      listingsByVin: [],
      submitNudgeSent: true,
      selectionHop: false,
      forceTerminalTool: true,
      firstTurn: false,
      featureRejections: [],
      pendingBrief: {
        summary: "A reliable family SUV near Atlanta.",
        budget: { maxUsd: 20_000, userQuote: "$20,000" },
        zip: "30303",
        radiusMi: 50,
        notes: null,
        hardConstraints: [{ key: "transmission", value: "automatic" }],
        limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], milesMax: 90_000, yearMin: null, yearMax: null, radiusWidened: false, judged: ["reliable family SUV"], minProfitUsd: null },
      },
      briefConfirmed: false,
    };

    const result = await runFindAgentLoop({
      note: "reliable family SUV within 50 mi of 30303, <= $20,000, automatic",
      mode: "tools",
      briefConfirmed: true,
      requireBriefConfirm: true,
      checkpoint,
      deps: {
        servKey: "test-serv",
        autodevKey: "test-autodev",
        fetch: fetchImpl,
        budgetUsd: 20_000,
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      maxRounds: 10,
    });

    expect(models[0]).toBe("gr_fsearch");
    expect(models).not.toContain("gr_fintake");
    expect(result.ok).toBe(true);
  });
});
