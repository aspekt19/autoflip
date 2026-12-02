import { describe, expect, it } from "vitest";
import {
  declaredToolName,
  boundGraphHandover,
  FIRST_SHORTLIST_BATCH,
  loopEvidenceFromItems,
  pickedVins,
  FIND_REVIEW_CAPACITY_CARS,
  R_SEARCH_HANDOVER_MAX_CARS,
  RESALE_REVIEW_CAPACITY_CARS,
  SHORTLIST_GRAPH_MAX_CARS,
  SHORTLIST_HANDOVER_MAX_CARS,
  listingsForReview,
  marketSummaryFromListings,
  reviewCapacityInfo,
  shortlistBatch,
} from "./graph-loop-evidence";
import { eligibilityFromConfirmedFacts } from "@/domain/find-hard-eligibility";
import { buildLoopGraphRunInput, LOOP_GRAPH_REPLY_FORMAT, mapDeclaredToolNames, planLoopGraphCall, postGraphLoopTurn, SHORTLIST_BATCH_CHAIN_BUDGET_MS, stampGraphCalls } from "./graph-loop-adapter";
import { stripGraphRunMarks } from "./graph-run-mark";
import { appendResponsesToolRound, responsesUserMessage, type ResponsesInputItem } from "./agent-tool-loop-protocol";

const vin = (n: number) => `VIN${String(n).padStart(14, "0")}`;
const car = (n: number) => ({ vin: vin(n), year: 2020, make: "Toyota", model: "Camry", price: 20_000 + n });

function searchRound(id: string, nums: number[], args: Record<string, unknown> = { make: "Toyota" }): ResponsesInputItem[] {
  return [
    { type: "function_call", call_id: id, name: "search_listings", arguments: JSON.stringify(args) },
    { type: "function_call_output", call_id: id, output: JSON.stringify({ listings: nums.map(car), returned: nums.length, count: 99, truncated: false, nextPage: null }) },
  ];
}

describe("top-level evidence for F_SEARCH / F_SHORTLIST", () => {
  it("copies inventory (first-seen order, one row per VIN), attempted filters and check results", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Camry in Phoenix"),
      ...searchRound("s1", [1, 2]),
      ...searchRound("s2", [2, 3], { make: "Toyota", yearMin: 2018 }),
      { type: "function_call", call_id: "c1", name: "get_vin_decode", arguments: JSON.stringify({ vins: [vin(1)] }) },
      { type: "function_call_output", call_id: "c1", output: JSON.stringify({ ok: true }) },
      { type: "function_call", call_id: "a1", name: "ask_shopper", arguments: "{}" },
      { type: "function_call_output", call_id: "a1", output: "{}" },
      { type: "function_call", call_id: "p1", name: "get_market_comps", arguments: "{}" },
    ];
    const ev = loopEvidenceFromItems(items);
    expect(ev.inventory.map((row) => row.vin)).toEqual([vin(1), vin(2), vin(3)]);
    expect(ev.attempted_filters).toEqual([
      { filters: { make: "Toyota" }, returned: 2, provider_count: 99, truncated: false, next_page: null, error: null },
      { filters: { make: "Toyota", yearMin: 2018 }, returned: 2, provider_count: 99, truncated: false, next_page: null, error: null },
    ]);
    expect(ev.check_evidence).toEqual([{ tool: "get_vin_decode", arguments: { vins: [vin(1)] }, result: JSON.stringify({ ok: true }) }]);

    const run = buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items });
    const request = JSON.parse(run.request) as Record<string, unknown>;
    expect(Object.keys(request)).toEqual(expect.arrayContaining(["inventory", "attempted_filters", "check_evidence", "earlier_tool_calls"]));
    const intake = JSON.parse(buildLoopGraphRunInput({ graph: "F_INTAKE", product: "find", instructions: "rules", items }).request);
    expect(intake.inventory).toBeUndefined();
  });
});

describe("F_SHORTLIST batches (50-step budget, timing safety)", () => {
  const inventory = Array.from({ length: 40 }, (_, i) => car(i + 1));

  it("keeps a small field in one run with no batch info", () => {
    const batch = shortlistBatch(inventory.slice(0, SHORTLIST_GRAPH_MAX_CARS), FIRST_SHORTLIST_BATCH);
    expect(batch).toMatchObject({ final: true, info: null });
    expect(batch.cars).toHaveLength(SHORTLIST_GRAPH_MAX_CARS);
  });

  it("splits a large field in arrival order and carries the graph's picks", () => {
    const first = shortlistBatch(inventory, FIRST_SHORTLIST_BATCH);
    expect(first.cars.map((row) => row.vin)).toEqual(inventory.slice(0, SHORTLIST_GRAPH_MAX_CARS).map((row) => row.vin));
    expect(first.info).toMatchObject({ batch: 1, cars_total: 40, final_batch: false, cars_not_yet_shown_after_this_batch: 40 - SHORTLIST_GRAPH_MAX_CARS });
    const second = shortlistBatch(inventory, { index: 1, offset: first.nextOffset, carried: [vin(3), vin(9)] });
    expect(second.cars.map((row) => row.vin).slice(0, 3)).toEqual([vin(3), vin(9), vin(SHORTLIST_GRAPH_MAX_CARS + 1)]);
    expect(second.cars).toHaveLength(SHORTLIST_GRAPH_MAX_CARS);
    expect(second.nextOffset).toBe(SHORTLIST_GRAPH_MAX_CARS + 8); // 2 carried + 8 fresh
    const last = shortlistBatch(inventory, { index: 4, offset: 34, carried: [vin(20)] });
    expect(last.final).toBe(true);
    expect(last.cars[0]!.vin).toBe(vin(20));
    expect(last.info?.final_batch).toBe(true);
  });

  it("reads picked VINs from submit_picks arguments", () => {
    expect(pickedVins(JSON.stringify({ picks: [{ vin: "abc" }, { vin: "" }, {}] }))).toEqual(["ABC"]);
    expect(pickedVins("not json")).toEqual([]);
  });

  it("chains batches inside one turn: earlier picks are carried, only the last batch's call reaches the loop", async () => {
    const items: ResponsesInputItem[] = [responsesUserMessage("Camry"), ...searchRound("s1", inventory.map((_, i) => i + 1))];
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const request = JSON.parse(JSON.parse(String(body.instructions)).request) as { inventory: Array<{ vin: string }> };
      const pick = request.inventory[request.inventory.length - 1]!.vin;
      return new Response(
        JSON.stringify({ id: `r${sent.length}`, output: [{ type: "function_call", call_id: `c${sent.length}`, name: "submit_picks", arguments: JSON.stringify({ picks: [{ vin: pick }] }) }] }),
        { status: 200 },
      );
    };
    const turn = await postGraphLoopTurn({
      graph: "F_SHORTLIST",
      graphId: "gr_short",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      body: { instructions: "rules", input: items, tools: [{ type: "function", name: "submit_picks" }, { type: "function", name: "get_vin_decode" }] },
    });
    // Carried picks occupy a slot, so 40 eligible cars take more than four batches of 10.
    expect(sent.length).toBeGreaterThanOrEqual(4);
    const requests = sent.map((body) => JSON.parse(JSON.parse(String(body.instructions)).request));
    expect(requests[0].shortlist_handover.cars_found).toBe(40);
    expect(requests[0].shortlist_handover.cars_meeting_hard_limits).toBe(40);
    expect(requests[0].shortlist_handover.cars_in_this_run).toBe(40);
    expect(requests[0].shortlist_handover.cars_meeting_limits_not_in_this_run).toBe(0);
    expect(requests[1].shortlist_batch.carried_from_earlier_batches).toEqual([vin(SHORTLIST_GRAPH_MAX_CARS)]);
    expect(requests.at(-1)!.shortlist_batch.final_batch).toBe(true);
    expect(turn.ok).toBe(true);
    const out = (turn.payload as { output: Array<{ name: string; call_id: string }> }).output;
    expect(out[0]!.call_id).toBe(`c${sent.length}`);
  });

  it("parks a finished batch when the request budget is spent and the next turn starts at the following offset", async () => {
    const inventory = Array.from({ length: 40 }, (_, i) => car(i + 1));
    const items: ResponsesInputItem[] = [responsesUserMessage("Camry"), ...searchRound("s1", inventory.map((_, i) => i + 1))];
    const sent: Array<Record<string, unknown>> = [];
    let nowMs = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const request = JSON.parse(JSON.parse(String(body.instructions)).request) as { inventory: Array<{ vin: string }> };
      const pick = request.inventory[request.inventory.length - 1]!.vin;
      nowMs = SHORTLIST_BATCH_CHAIN_BUDGET_MS;
      return new Response(
        JSON.stringify({ id: `r${sent.length}`, output: [{ type: "function_call", call_id: `c${sent.length}`, name: "submit_picks", arguments: JSON.stringify({ picks: [{ vin: pick }] }) }] }),
        { status: 200 },
      );
    };
    const first = await postGraphLoopTurn({
      graph: "F_SHORTLIST",
      graphId: "gr_short",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      now: () => nowMs,
      body: { instructions: "rules", input: items, tools: [{ type: "function", name: "submit_picks" }, { type: "function", name: "get_vin_decode" }] },
    });
    expect(first.ok).toBe(true);
    expect(first.shortlistContinue).toEqual({
      index: 1,
      offset: SHORTLIST_GRAPH_MAX_CARS,
      carried: [vin(SHORTLIST_GRAPH_MAX_CARS)],
    });
    expect(sent).toHaveLength(1);
    const continued = appendResponsesToolRound({
      priorInput: items,
      responseOutput: first.payload,
      outputs: [{ callId: "c1", output: { ok: true, status: "shortlist_batch_carried", next: first.shortlistContinue } }],
    });
    sent.length = 0;
    nowMs = 0;
    const second = await postGraphLoopTurn({
      graph: "F_SHORTLIST",
      graphId: "gr_short",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      now: () => nowMs,
      body: { instructions: "rules", input: continued, tools: [{ type: "function", name: "submit_picks" }, { type: "function", name: "get_vin_decode" }] },
    });
    expect(sent).toHaveLength(1);
    const request = JSON.parse(JSON.parse(String(sent[0]!.instructions)).request);
    expect(request.shortlist_batch.batch).toBe(2);
    expect(request.shortlist_batch.carried_from_earlier_batches).toEqual([vin(SHORTLIST_GRAPH_MAX_CARS)]);
    expect(second.shortlistContinue).toMatchObject({ index: 2 });
  });
});


describe("bounded graph handover (objective limits, then arrival-order cap)", () => {
  it("filters by the brief's budget and keeps arrival order, not a cheaper-first ranking", () => {
    const inventory = [
      ...Array.from({ length: 12 }, (_, i) => ({ vin: vin(i + 1), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 19_000, miles: 40_000, bodyStyle: "SUV" })),
      ...Array.from({ length: 12 }, (_, i) => ({ vin: vin(i + 13), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 11_000, miles: 40_000, bodyStyle: "SUV" })),
      ...Array.from({ length: 20 }, (_, i) => ({ vin: vin(i + 25), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 40_000, miles: 40_000, bodyStyle: "SUV" })),
    ];
    const eligibility = eligibilityFromConfirmedFacts({ budgetUsd: 20_000 });
    const handover = boundGraphHandover(inventory, { eligibility, maxCars: SHORTLIST_HANDOVER_MAX_CARS, perBatch: SHORTLIST_GRAPH_MAX_CARS });
    expect(handover.foundCount).toBe(44);
    expect(handover.eligibleCount).toBe(24);
    expect(handover.omittedCount).toBe(4);
    expect(handover.cars).toHaveLength(SHORTLIST_HANDOVER_MAX_CARS);
    // First 12 at $19k then the first 8 at $11k — not the 20 cheapest.
    expect(handover.cars.map((row) => row.vin)).toEqual([
      ...inventory.slice(0, 12).map((row) => row.vin),
      ...inventory.slice(12, 20).map((row) => row.vin),
    ]);
    expect(handover.cars.map((row) => row.vin)).not.toContain(vin(21));
    expect(handover.cars.some((row) => row.vin === vin(25))).toBe(false);
    expect(handover.info?.reason).toMatch(/hard limits/);
  });

  it("keeps every eligible car when no one-shot cap is set", () => {
    const inventory = [
      ...Array.from({ length: 12 }, (_, i) => ({ vin: vin(i + 1), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 19_000, miles: 40_000, bodyStyle: "SUV" })),
      ...Array.from({ length: 12 }, (_, i) => ({ vin: vin(i + 13), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 11_000, miles: 40_000, bodyStyle: "SUV" })),
      ...Array.from({ length: 20 }, (_, i) => ({ vin: vin(i + 25), year: 2020, make: "Toyota", model: "RAV4", priceUsd: 40_000, miles: 40_000, bodyStyle: "SUV" })),
    ];
    const eligibility = eligibilityFromConfirmedFacts({ budgetUsd: 20_000 });
    const handover = boundGraphHandover(inventory, { eligibility, perBatch: SHORTLIST_GRAPH_MAX_CARS });
    expect(handover.eligibleCount).toBe(24);
    expect(handover.omittedCount).toBe(0);
    expect(handover.cars).toHaveLength(24);
    expect(handover.cars.map((row) => row.vin)).toEqual(inventory.slice(0, 24).map((row) => row.vin));
    expect(handover.info?.cars_meeting_limits_not_in_this_run).toBe(0);
    expect(handover.info?.reason).toMatch(/later requests/);
  });

  it("caps R_SEARCH to two batches of the graph's item cap", () => {
    const inventory = Array.from({ length: 80 }, (_, i) => ({ vin: vin(i + 1), year: 2018, make: "Honda", model: "Civic", priceUsd: 10_000, miles: 60_000 }));
    const handover = boundGraphHandover(inventory, { maxCars: R_SEARCH_HANDOVER_MAX_CARS, perBatch: 8 });
    expect(handover.cars).toHaveLength(R_SEARCH_HANDOVER_MAX_CARS);
    expect(handover.omittedCount).toBe(80 - R_SEARCH_HANDOVER_MAX_CARS);
    expect(handover.cars[0]!.vin).toBe(vin(1));
    expect(handover.cars.at(-1)!.vin).toBe(vin(R_SEARCH_HANDOVER_MAX_CARS));
  });
});

describe("tool names the graph emitted", () => {
  const declared = ["search_listings", "get_vin_decode", "get_recalls_complaints", "get_market_comps"];
  it("maps only from the declared names", () => {
    expect(declaredToolName("get_vin_decode", declared)).toBe("get_vin_decode");
    expect(declaredToolName("GET_VIN_DECODE", declared)).toBe("get_vin_decode");
    expect(declaredToolName("retrieve_vin_decode", declared)).toBe("get_vin_decode");
    expect(declaredToolName("retrieve_recalls_complaints", declared)).toBe("get_recalls_complaints");
    expect(declaredToolName("search_live_inventory", declared)).toBe("search_live_inventory");
    expect(declaredToolName("retrieve_market_comparisons", declared)).toBe("retrieve_market_comparisons");
  });

  it("renames a function_call and keeps the emitted name, stripped before any plain call", () => {
    const mapped = mapDeclaredToolNames({ output: [{ type: "function_call", call_id: "c", name: "retrieve_vin_decode", arguments: "{}" }] }, declared) as {
      output: Array<Record<string, unknown>>;
    };
    expect(mapped.output[0]).toMatchObject({ name: "get_vin_decode", graph_tool_name: "retrieve_vin_decode" });
    expect(stripGraphRunMarks(mapped.output)).toEqual([{ type: "function_call", call_id: "c", name: "get_vin_decode", arguments: "{}" }]);
  });
});

describe("runs that use every tool round", () => {
  it("stops starting new runs after two exhausted runs of the same graph", async () => {
    const exhaustedCall = (run: string): ResponsesInputItem => ({
      type: "function_call",
      call_id: `c_${run}`,
      name: "get_vin_decode",
      arguments: "{}",
      graph_run: { graph_id: "gr_short", response_id: `resp_${run}_10`, pauses: 10, paused_at_ms: Date.now() },
    });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("{}", { status: 500 });
    };
    const turn = await postGraphLoopTurn({
      graph: "F_SHORTLIST",
      graphId: "gr_short",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      body: {
        input: [
          exhaustedCall("a"),
          { type: "function_call_output", call_id: "c_a", output: "{}" },
          exhaustedCall("b"),
          { type: "function_call_output", call_id: "c_b", output: "{}" },
        ],
        tools: [{ type: "function", name: "get_vin_decode" }],
      },
    });
    expect(calls).toBe(0);
    expect(turn.ok).toBe(false);
    expect(turn.error).toMatch(/2 runs used all 10 tool rounds/);
  });
});

describe("real F_SHORTLIST pause (live run Dec 1, 2026)", () => {
  it("parses the parallel function_call pause and stamps every call for resume", async () => {
    const { readFileSync } = await import("node:fs");
    const real = JSON.parse(readFileSync(new URL("./__fixtures__/graph-f-shortlist-pause-2026-12-01.json", import.meta.url), "utf8"));
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify(real), { status: 200 });
    const declared = ["get_recalls_complaints", "get_safety_ratings", "get_vin_decode", "get_fuel_economy", "get_market_comps", "submit_picks", "submit_nothing_fits"];
    const turn = await postGraphLoopTurn({
      graph: "F_SHORTLIST",
      graphId: "gr_35d29ac9d54976f7",
      product: "find",
      apiKey: "k",
      fetch: fetchImpl,
      body: { input: [responsesUserMessage("Corolla")], tools: declared.map((name) => ({ type: "function", name })) },
    });
    expect(turn.ok).toBe(true);
    const calls = (turn.payload as { output: Array<Record<string, unknown>> }).output.filter((item) => item.type === "function_call");
    expect(calls).toHaveLength(10);
    expect(calls.every((call) => declared.includes(String(call.name)))).toBe(true);
    expect(calls.every((call) => (call.graph_run as { response_id: string }).response_id === real.id)).toBe(true);
  });
});

import { attachResaleOwnDecideFields, isResaleOwnDecideGraph, resaleDecideInstructionsPayload, validateResaleOwnDecideInput } from "./graph-resale-decide-input";
import { F_SEARCH_ITEM_CAP, GRAPH_ITEM_CAPS, R_SEARCH_ITEM_CAP } from "./graph-batch-caps";
import { capSearchListingsHandover } from "./graph-loop-evidence";
import { LOOP_GRAPH_TOOLS } from "./graph-loop-adapter";

describe("R_DECIDE required fields", () => {
  const v3 = {
    shopper_requirements: "flip",
    permitted_car_keys: ["VIN1"],
    cars: [],
    evidence_records: [
      { id: "ask:VIN1", content: "asks $10,000" },
      { id: "nhtsa:VIN1", content: "no open recall" },
    ],
  };

  it("sends only the v2 required fields, with check_evidence as { id, content }, for the own graph", () => {
    const env = { SERV_GRAPH_R_DECIDE_ID: "gr_resale_own" };
    expect(isResaleOwnDecideGraph("gr_resale_own", env)).toBe(true);
    expect(isResaleOwnDecideGraph("gr_28beee6b8bffe5a9", env)).toBe(false);
    const own = resaleDecideInstructionsPayload("gr_resale_own", v3 as never, env);
    expect(own.errors).toEqual([]);
    const payload = own.payload as {
      shopper_requirements: string;
      check_evidence: Array<{ id: string; content: string }>;
      cars: unknown[];
    };
    expect(Object.keys(payload).sort()).toEqual(["cars", "check_evidence", "permitted_car_keys", "shopper_requirements"]);
    expect(payload).not.toHaveProperty("shopper_is_reseller");
    expect(payload).not.toHaveProperty("evidence_records");
    expect(payload.check_evidence.map((row) => row.id)).toEqual(["nhtsa:VIN1"]);
    const shared = resaleDecideInstructionsPayload("gr_28beee6b8bffe5a9", v3 as never, env);
    expect(shared.payload).toHaveProperty("evidence_records");
    expect(shared.payload).not.toHaveProperty("check_evidence");
  });

  it("rejects a missing or mistyped check_evidence list and unexpected root fields", () => {
    expect(validateResaleOwnDecideInput(attachResaleOwnDecideFields(v3 as never))).toEqual([]);
    expect(validateResaleOwnDecideInput({
      shopper_requirements: "flip",
      permitted_car_keys: ["VIN1"],
      cars: [],
      check_evidence: "nope",
    })).toEqual(["check_evidence must be an array"]);
    expect(validateResaleOwnDecideInput({
      shopper_requirements: "flip",
      permitted_car_keys: ["VIN1"],
      cars: [],
      check_evidence: [],
      shopper_is_reseller: true,
    })).toEqual(["unexpected fields: shopper_is_reseller"]);
  });
});

describe("loop request aliases the scripts read", () => {
  it("gives F_SHORTLIST cars and judgments arrays, copying inventory", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Shopper CONFIRMED the search brief: commuting in Phoenix."),
      ...searchRound("s1", [1, 2, 3]),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "F_SHORTLIST", product: "find", instructions: "rules", items }).request) as {
      inventory: unknown[];
      cars: unknown[];
      judgments: unknown[];
      confirmed_brief: string;
      tool_history: unknown[];
      check_evidence: unknown[];
    };
    expect(Array.isArray(request.cars)).toBe(true);
    expect(Array.isArray(request.judgments)).toBe(true);
    expect(request.judgments).toEqual([]);
    expect(request.cars).toEqual(request.inventory);
    expect(request.cars).toHaveLength(3);
    expect(request.cars[0]).toMatchObject({ vin: vin(1), key: vin(1), price: 20_001, asking_price: 20_001 });
    expect(request.confirmed_brief).toMatch(/CONFIRMED/);
    expect(request.tool_history.length).toBeGreaterThan(0);
    expect(Array.isArray(request.check_evidence)).toBe(true);
  });

  it("does not duplicate instructions/messages/tool_calls, and scopes reply_format to the final handoff", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Shopper CONFIRMED the search brief: commuting in Phoenix."),
      ...searchRound("s1", [1]),
    ];
    const resale = buildLoopGraphRunInput({
      graph: "R_SEARCH",
      product: "resale",
      instructions: "You are Lemonless Resale's flip shopper agent on SERV.",
      items,
    });
    const request = JSON.parse(resale.request) as Record<string, unknown>;
    expect(request.app_instructions).toBe("You are Lemonless Resale's flip shopper agent on SERV.");
    expect(request).not.toHaveProperty("instructions");
    expect(request).not.toHaveProperty("messages");
    expect(request).not.toHaveProperty("tool_calls");
    expect(request.conversation).toEqual(expect.any(Array));
    expect(request.earlier_tool_calls).toEqual(request.tool_history);
    expect(resale.reply_format).toBe(LOOP_GRAPH_REPLY_FORMAT.R_SEARCH);
    expect(resale.reply_format).toMatch(/submit_picks or submit_nothing_fits/);
    expect(resale.reply_format).not.toMatch(/plain-text note/);
    expect(LOOP_GRAPH_REPLY_FORMAT.F_SEARCH).toMatch(/final handoff/);
    expect(LOOP_GRAPH_REPLY_FORMAT.F_INTAKE).toMatch(/ask_shopper or submit_brief/);
    expect(LOOP_GRAPH_REPLY_FORMAT.R_INTAKE).toBe(LOOP_GRAPH_REPLY_FORMAT.F_INTAKE);
    expect(LOOP_GRAPH_REPLY_FORMAT.F_SHORTLIST).toBe(LOOP_GRAPH_REPLY_FORMAT.R_SEARCH);
  });

  it("copies inventory as cars for F_SEARCH and still sends attempted_filters", () => {
    const items: ResponsesInputItem[] = [responsesUserMessage("x"), ...searchRound("s1", [1, 2])];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items }).request);
    expect(request.cars).toEqual(request.inventory);
    expect(request.inventory).toHaveLength(2);
    expect(Array.isArray(request.attempted_filters)).toBe(true);
    expect(Array.isArray(request.check_evidence)).toBe(true);
  });
});

describe("F_SEARCH inventory cap (50-step budget)", () => {
  it("sends only the cap of already-found cars and states the rest exist", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Phoenix"),
      ...searchRound("s1", Array.from({ length: 20 }, (_, i) => i + 1)),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items }).request) as {
      inventory: unknown[];
      search_inventory_cap: { cars_total: number; cars_in_this_run: number };
    };
    expect(request.inventory).toHaveLength(F_SEARCH_ITEM_CAP.cap);
    expect(request.search_inventory_cap).toMatchObject({ cars_total: 20, cars_in_this_run: F_SEARCH_ITEM_CAP.cap });
    const small = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items: [responsesUserMessage("x"), ...searchRound("s1", [1, 2])] }).request);
    expect(small.search_inventory_cap).toBeUndefined();
    expect(small.inventory).toHaveLength(2);
  });
});

describe("published caps", () => {
  it("records the generated step costs", () => {
    expect(GRAPH_ITEM_CAPS.F_SHORTLIST).toMatchObject({ cap: 10, stepsPerItem: 4 });
    expect(GRAPH_ITEM_CAPS.D_TRIAGE).toMatchObject({ cap: 12, stepsPerItem: 3 });
    expect(GRAPH_ITEM_CAPS.R_SCREEN).toMatchObject({ cap: 16, stepsPerItem: 2 });
    expect(GRAPH_ITEM_CAPS.R_INTAKE).toMatchObject({ cap: 12, stepsPerItem: 3 });
    expect(GRAPH_ITEM_CAPS.R_SEARCH).toMatchObject({ cap: 8, stepsPerItem: 3, fixedSteps: 9 });
    expect(GRAPH_ITEM_CAPS.R_SEARCH!.fixedSteps + GRAPH_ITEM_CAPS.R_SEARCH!.stepsPerItem * 14).toBe(51);
    expect(GRAPH_ITEM_CAPS.R_SEARCH!.fixedSteps + GRAPH_ITEM_CAPS.R_SEARCH!.stepsPerItem * GRAPH_ITEM_CAPS.R_SEARCH!.cap).toBeLessThanOrEqual(50);
  });
});


describe("resume protocol when the full Responses payload is passed (not only output[])", () => {
  it("keeps graph_run marks and plans a resume with previous_response_id and every call_id", () => {
    const payload = {
      id: "resp_paused_1",
      output: [
        { type: "function_call", call_id: "call_a", name: "get_vin_decode", arguments: "{}" },
        { type: "function_call", call_id: "call_b", name: "get_safety_ratings", arguments: "{}" },
      ],
    };
    const stamped = stampGraphCalls(payload, {
      graph_id: "gr_short",
      response_id: "resp_paused_1",
      pauses: 1,
      paused_at_ms: Date.now(),
    });
    // The live smoke of Dec 1 passed this full payload into appendResponsesToolRound. Before the fix,
    // the helper only accepted an output array, dropped the marks, and every later turn started a new run.
    const items = appendResponsesToolRound({
      priorInput: [responsesUserMessage("Phoenix commuter")],
      responseOutput: stamped,
      outputs: [
        { callId: "call_a", output: { ok: true } },
        { callId: "call_b", output: { ok: true } },
      ],
    });
    const marked = items.filter((item) => item.type === "function_call");
    expect(marked).toHaveLength(2);
    expect(marked.every((item) => (item.graph_run as { response_id: string }).response_id === "resp_paused_1")).toBe(true);
    const plan = planLoopGraphCall({ graphId: "gr_short", items, nowMs: Date.now() });
    expect(plan).toEqual({
      kind: "resume",
      responseId: "resp_paused_1",
      pauses: 1,
      outputs: [
        { callId: "call_a", output: JSON.stringify({ ok: true }) },
        { callId: "call_b", output: JSON.stringify({ ok: true }) },
      ],
    });
  });
});



describe("review capacity (informational; a later triage desk chooses the review set)", () => {
  it("names the eligible count versus the Find review capacity", () => {
    const over = reviewCapacityInfo({ eligibleCount: 360, capacity: FIND_REVIEW_CAPACITY_CARS, perBatch: SHORTLIST_GRAPH_MAX_CARS });
    expect(over.fits).toBe(false);
    expect(over.review_capacity_cars).toBe(20);
    expect(over.reason).toMatch(/later triage desk/);
    expect(over.reason).not.toMatch(/sort, narrower radius, years, price band, or specific models/);
    const fits = reviewCapacityInfo({ eligibleCount: 15, capacity: FIND_REVIEW_CAPACITY_CARS, perBatch: SHORTLIST_GRAPH_MAX_CARS });
    expect(fits.fits).toBe(true);
  });

  it("puts review_capacity on F_SEARCH when the already-found field is over capacity", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Shopper CONFIRMED the search brief: family SUV near Atlanta."),
      ...searchRound("s1", Array.from({ length: 40 }, (_, i) => i + 1)),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items }).request) as {
      review_capacity: { cars_meeting_hard_limits: number; review_capacity_cars: number; fits: boolean };
      attempted_filters: Array<Record<string, unknown> & { search_inventory_cap?: { cars_total: number; cars_in_this_run: number } }>;
    };
    expect(request.review_capacity).toEqual(expect.objectContaining({
      cars_meeting_hard_limits: 40,
      review_capacity_cars: FIND_REVIEW_CAPACITY_CARS,
      fits: false,
    }));
    // F_SEARCH's first script reads attempted_filters. market_summary is first so the graph
    // can see the shape of the latest field; review_capacity follows.
    expect(request.attempted_filters[0]).toEqual(expect.objectContaining({
      kind: "market_summary",
      cars_meeting_hard_limits: 40,
      review_capacity_cars: FIND_REVIEW_CAPACITY_CARS,
      fits: false,
    }));
    expect(request.attempted_filters[0].search_inventory_cap).toEqual(expect.objectContaining({
      cars_total: 40,
      cars_in_this_run: F_SEARCH_ITEM_CAP.cap,
    }));
    expect(request.attempted_filters.some((row) => row.kind === "review_capacity" && row.fits === false)).toBe(true);
  });

  it("tells F_SEARCH that a later triage desk chooses the review set when the field is large", () => {
    expect(LOOP_GRAPH_REPLY_FORMAT.F_SEARCH).toMatch(/later triage desk/i);
    expect(LOOP_GRAPH_REPLY_FORMAT.F_SEARCH).not.toMatch(/do not finish/i);
    expect(LOOP_GRAPH_REPLY_FORMAT.F_SEARCH).not.toMatch(/review_capacity\.fits is true/);
  });

  it("marks F_SEARCH review_capacity as fitting when the eligible set is small", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Shopper CONFIRMED the search brief."),
      ...searchRound("s1", [1, 2, 3]),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items }).request) as {
      review_capacity: { fits: boolean; cars_meeting_hard_limits: number };
    };
    expect(request.review_capacity).toMatchObject({ fits: true, cars_meeting_hard_limits: 3 });
  });
});

describe("R_SEARCH v3 step-limit safety", () => {
  it("offers only search and finish tools", () => {
    expect([...LOOP_GRAPH_TOOLS.R_SEARCH!]).toEqual(["search_listings", "get_flip_pnl", "submit_picks", "submit_nothing_fits"]);
  });

  it("does not start inventory review when the eligible set is over capacity; review_capacity stays informational", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("CONFIRMED flip brief ZIP 85004"),
      ...searchRound("s1", Array.from({ length: 20 }, (_, i) => i + 1)),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "R_SEARCH", product: "resale", instructions: "rules", items }).request) as {
      inventory: Array<{ vin: string }>;
      inventory_batch?: unknown;
      attempted_filters: Array<Record<string, unknown>>;
      review_capacity: { cars_meeting_hard_limits: number; review_capacity_cars: number; fits: boolean; reason: string };
    };
    expect(request.review_capacity).toMatchObject({
      cars_meeting_hard_limits: 20,
      review_capacity_cars: RESALE_REVIEW_CAPACITY_CARS,
      fits: false,
    });
    expect(request.review_capacity.reason).toMatch(/later triage desk/);
    expect(request.review_capacity.reason).not.toMatch(/Refine your own search filters/);
    expect(request.inventory_batch).toBeUndefined();
    expect(request.inventory).toHaveLength(R_SEARCH_ITEM_CAP.cap);
    expect(request.attempted_filters[0]).toEqual(expect.objectContaining({
      kind: "market_summary",
      fits: false,
      review_capacity_cars: RESALE_REVIEW_CAPACITY_CARS,
    }));
    expect(request.attempted_filters.some((row) => row.kind === "review_capacity" && row.fits === false)).toBe(true);
  });

  it("batches already-found cars once the eligible set fits capacity", () => {
    const items: ResponsesInputItem[] = [
      responsesUserMessage("CONFIRMED flip brief ZIP 85004"),
      ...searchRound("s1", Array.from({ length: 12 }, (_, i) => i + 1)),
    ];
    const request = JSON.parse(buildLoopGraphRunInput({ graph: "R_SEARCH", product: "resale", instructions: "rules", items }).request) as {
      inventory: Array<{ vin: string }>;
      inventory_batch: { cars_total: number; cars_in_batch: number; final_batch: boolean };
      review_capacity: { fits: boolean; review_capacity_cars: number };
    };
    expect(request.review_capacity).toMatchObject({ fits: true, review_capacity_cars: RESALE_REVIEW_CAPACITY_CARS });
    expect(request.inventory).toHaveLength(R_SEARCH_ITEM_CAP.cap);
    expect(request.inventory_batch).toMatchObject({
      cars_total: 12,
      cars_in_batch: R_SEARCH_ITEM_CAP.cap,
      final_batch: false,
    });
  });

  it("caps a search_listings resume handover and keeps later cars out of that payload", () => {
    const rows = Array.from({ length: 20 }, (_, i) => car(i + 1));
    const raw = JSON.stringify({ listings: rows, returned: 20, count: 40, truncated: false });
    const capped = JSON.parse(capSearchListingsHandover(raw)) as {
      listings: unknown[];
      returned: number;
      handover_cap: { cars_total: number; cars_in_this_handover: number; cars_not_in_this_handover: number };
    };
    expect(capped.listings).toHaveLength(R_SEARCH_ITEM_CAP.cap);
    expect(capped.returned).toBe(20);
    expect(capped.handover_cap).toMatchObject({ cars_total: 20, cars_in_this_handover: 8, cars_not_in_this_handover: 12 });
    expect(capSearchListingsHandover(JSON.stringify({ listings: rows.slice(0, 3) }))).toBe(JSON.stringify({ listings: rows.slice(0, 3) }));
  });
});


describe("latest-search review field (live Find #2, Dec 2 2026)", () => {
  it("counts only the latest search, not the union of earlier broader searches", () => {
    const listings = new Map(
      Array.from({ length: 50 }, (_, i) => {
        const row = car(i + 1);
        return [row.vin, row] as const;
      }),
    );
    expect(listingsForReview(listings, null)).toHaveLength(50);
    const latest = [vin(48), vin(49), vin(50)];
    expect(listingsForReview(listings, latest).map((row) => row.vin)).toEqual(latest);
    expect(listingsForReview(listings, [])).toHaveLength(0);
    const capacity = reviewCapacityInfo({
      foundCount: latest.length,
      eligibleCount: latest.length,
      capacity: FIND_REVIEW_CAPACITY_CARS,
      perBatch: SHORTLIST_GRAPH_MAX_CARS,
    });
    expect(capacity.fits).toBe(true);
    expect(reviewCapacityInfo({ eligibleCount: 0, capacity: FIND_REVIEW_CAPACITY_CARS, perBatch: SHORTLIST_GRAPH_MAX_CARS }).fits).toBe(false);
  });

  it("gives F_SEARCH a factual market summary in attempted_filters, and uses reviewVins as the field", () => {
    const broad = Array.from({ length: 40 }, (_, i) => i + 1);
    const narrow = [41, 42, 43, 44];
    const items: ResponsesInputItem[] = [
      responsesUserMessage("Shopper CONFIRMED the search brief: family SUV near Atlanta."),
      ...searchRound("s1", broad),
      ...searchRound("s2", narrow, { make: "Mazda", model: "CX-30", radius: 5 }),
    ];
    const reviewVins = narrow.map(vin);
    const request = JSON.parse(
      buildLoopGraphRunInput({
        graph: "F_SEARCH",
        product: "find",
        instructions: "rules",
        items,
        handover: { reviewVins, carsSeen: 44 },
      }).request,
    ) as {
      review_capacity: { cars_meeting_hard_limits: number; cars_found: number; fits: boolean };
      market_summary: {
        kind: string;
        cars_meeting_hard_limits: number;
        earlier_unique_cars_seen: number;
        by_make: Array<{ make: string; count: number }>;
        by_model: Array<{ make: string; model: string; count: number }>;
        order_rule: string;
      };
      attempted_filters: Array<Record<string, unknown>>;
      inventory: Array<{ vin: string }>;
    };
    expect(request.review_capacity).toMatchObject({ cars_meeting_hard_limits: 4, cars_found: 4, fits: true });
    expect(request.inventory.map((row) => row.vin)).toEqual(reviewVins);
    expect(request.market_summary.kind).toBe("market_summary");
    expect(request.market_summary.cars_meeting_hard_limits).toBe(4);
    expect(request.market_summary.earlier_unique_cars_seen).toBe(40);
    expect(request.market_summary.by_make).toEqual([{ make: "Toyota", count: 4 }]);
    expect(request.market_summary.order_rule).toMatch(/not a ranking/i);
    expect(request.attempted_filters[0]).toEqual(expect.objectContaining({ kind: "market_summary", fits: true }));
    // Without reviewVins the union would still be over capacity (the Find #2 bug).
    const union = JSON.parse(buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items }).request) as {
      review_capacity: { cars_meeting_hard_limits: number; fits: boolean };
    };
    expect(union.review_capacity.cars_meeting_hard_limits).toBe(44);
    expect(union.review_capacity.fits).toBe(false);
  });

  it("summarizes counts alphabetically, not by cheapest price", () => {
    const summary = marketSummaryFromListings({
      latestEligible: [
        { vin: "A", make: "Mazda", model: "CX-30", year: 2024, priceUsd: 28_000, miles: 10_000, distanceMiles: 8 },
        { vin: "B", make: "Honda", model: "CR-V", year: 2022, priceUsd: 18_000, miles: 70_000, distanceMiles: 40 },
        { vin: "C", make: "Honda", model: "HR-V", year: 2023, priceUsd: 19_000, miles: 40_000, distanceMiles: 12 },
      ],
      latestSearchCount: 3,
      earlierUniqueSeen: 600,
      capacity: FIND_REVIEW_CAPACITY_CARS,
    });
    expect(summary.by_make.map((row) => row.make)).toEqual(["Honda", "Mazda"]);
    expect(summary.by_model.map((row) => `${row.make} ${row.model}`)).toEqual(["Honda CR-V", "Honda HR-V", "Mazda CX-30"]);
    expect(summary.by_price_band.map((row) => row.band)).toEqual(["15000-19999", "25000-29999"]);
    expect(summary.earlier_unique_cars_seen).toBe(600);
    expect(summary.order_rule).toMatch(/not a ranking/i);
  });
});
