import { describe, expect, it } from "vitest";
import {
  declaredToolName,
  FIRST_SHORTLIST_BATCH,
  loopEvidenceFromItems,
  pickedVins,
  SHORTLIST_GRAPH_MAX_CARS,
  shortlistBatch,
} from "./graph-loop-evidence";
import { buildLoopGraphRunInput, mapDeclaredToolNames, postGraphLoopTurn } from "./graph-loop-adapter";
import { stripGraphRunMarks } from "./graph-run-mark";
import { responsesUserMessage, type ResponsesInputItem } from "./agent-tool-loop-protocol";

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
    expect(first.cars.map((row) => row.vin)).toEqual(inventory.slice(0, 16).map((row) => row.vin));
    expect(first.info).toMatchObject({ batch: 1, cars_total: 40, final_batch: false, cars_not_yet_shown_after_this_batch: 24 });
    const second = shortlistBatch(inventory, { index: 1, offset: first.nextOffset, carried: [vin(3), vin(9)] });
    expect(second.cars.map((row) => row.vin).slice(0, 3)).toEqual([vin(3), vin(9), vin(17)]);
    expect(second.cars).toHaveLength(16);
    const third = shortlistBatch(inventory, { index: 2, offset: second.nextOffset, carried: [vin(20)] });
    expect(third.final).toBe(true);
    expect(third.cars.map((row) => row.vin)).toEqual([vin(20), ...inventory.slice(30).map((row) => row.vin)]);
    expect(third.info?.final_batch).toBe(true);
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
    expect(sent).toHaveLength(3);
    const requests = sent.map((body) => JSON.parse(JSON.parse(String(body.instructions)).request));
    expect(requests[1].shortlist_batch.carried_from_earlier_batches).toEqual([vin(16)]);
    expect(requests[2].shortlist_batch.final_batch).toBe(true);
    expect(turn.ok).toBe(true);
    const out = (turn.payload as { output: Array<{ name: string; call_id: string }> }).output;
    expect(out[0]!.call_id).toBe("c3");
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
