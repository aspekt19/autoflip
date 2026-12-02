import { describe, expect, it } from "vitest";
import { responsesUserMessage } from "./agent-tool-loop-protocol";
import { buildLoopGraphRunInput } from "./graph-loop-adapter";
import { attachResaleOwnDecideFields } from "./graph-resale-decide-input";
import { normalizeCheckGraphRequest } from "./graph-profile-route";
import { buildRadarTriageInput } from "@/server/radar-triage-graph";
import { buildResaleScreenInput } from "@/server/resale-screen";
import { buildSearchTriageInput, compactSearchTriageRows } from "./search-triage-graph";
import { buildFindScreenRequest } from "@/server/find-agent/screen-once";
import { buildTaskGraphInput, decodeGraphReplyFormat, encodeGraphReplyFormat, validateTaskGraphInput } from "./graph-task-input";

/**
 * Same class of bug as Resale#3/#4: R_TRIAGE's script required confirmed_brief to be a
 * string, but the builder sent an object. These checks compare our request fields with
 * the documented script / schema types (docs/graphs/expansion and created/*.md).
 */
describe("graph request field types vs script/schema contracts", () => {
  it("F_TRIAGE and R_TRIAGE send confirmed_brief as a string and cars as an array", () => {
    const brief = { facts: { zip: "75201" }, limits: {} };
    for (const product of ["find", "resale"] as const) {
      const built = buildSearchTriageInput({
        product,
        brief,
        rows: compactSearchTriageRows([{ vin: "VIN1", year: 2018, make: "Honda", model: "Civic", miles: 1, priceUsd: 1 } as never]),
        maxPicks: product === "resale" ? 16 : 20,
      });
      const request = JSON.parse(built.request) as Record<string, unknown>;
      expect(typeof built.task).toBe("string");
      expect(typeof built.request).toBe("string");
      expect(typeof built.reply_format).toBe("string");
      expect(typeof request.confirmed_brief).toBe("string");
      expect(Array.isArray(request.cars)).toBe(true);
    }
  });

  it("F_SEARCH and R_SEARCH send confirmed_brief as a string", () => {
    const items = [responsesUserMessage("CONFIRMED brief ZIP 75201 budget $15000")];
    for (const graph of ["F_SEARCH", "R_SEARCH"] as const) {
      const built = buildLoopGraphRunInput({
        graph,
        product: graph === "R_SEARCH" ? "resale" : "find",
        instructions: "rules",
        items,
      });
      const request = JSON.parse(built.request) as { confirmed_brief: unknown };
      expect(typeof built.task).toBe("string");
      expect(typeof built.request).toBe("string");
      expect(typeof built.reply_format).toBe("string");
      expect(typeof request.confirmed_brief).toBe("string");
      expect(request.confirmed_brief).toMatch(/CONFIRMED/);
    }
  });

  it("R_SEARCH request JSON has a string brief, search_phase, review_capacity, and prior search records", () => {
    const items = [
      responsesUserMessage("CONFIRMED Dallas 75201, 75 mi, 15000"),
      { type: "function_call" as const, call_id: "s1", name: "search_listings", arguments: JSON.stringify({ make: "Honda", zip: "75201" }) },
      { type: "function_call_output" as const, call_id: "s1", output: JSON.stringify({ listings: [{ vin: "VIN1", year: 2018, make: "Honda", model: "Civic", price: 14000 }], returned: 1, count: 1 }) },
    ];
    const built = buildLoopGraphRunInput({ graph: "R_SEARCH", product: "resale", instructions: "rules", items });
    expect(typeof built.task).toBe("string");
    expect(typeof built.request).toBe("string");
    expect(typeof built.reply_format).toBe("string");
    expect(built.reply_format).toMatch(/plain-text note/);
    expect(built.reply_format).not.toMatch(/submit_picks/);
    const request = JSON.parse(built.request) as Record<string, unknown>;
    expect(typeof request.confirmed_brief).toBe("string");
    expect(request.confirmed_brief).toMatch(/CONFIRMED/);
    expect(request.search_phase).toEqual(expect.objectContaining({ max_resumes: expect.any(Number), max_round_trips: expect.any(Number), contract: expect.any(String) }));
    expect(request.review_capacity).toEqual(expect.any(Object));
    expect(typeof (request.review_capacity as { review_capacity_cars?: unknown }).review_capacity_cars).toBe("number");
    expect(Array.isArray(request.attempted_filters)).toBe(true);
    expect(Array.isArray(request.tool_history)).toBe(true);
    expect(request.search_so_far).toEqual(expect.objectContaining({ search_listings_calls: 1 }));
  });

  it("F_SEARCH request JSON has a string brief, search_phase contract, and compact prior search evidence", () => {
    const items = [
      responsesUserMessage("CONFIRMED Phoenix 85004, 50 mi, 20000"),
      { type: "function_call" as const, call_id: "s1", name: "search_listings", arguments: JSON.stringify({ make: "Honda", zip: "85004" }) },
      { type: "function_call_output" as const, call_id: "s1", output: JSON.stringify({ listings: [{ vin: "VIN1", year: 2018, make: "Honda", model: "Civic", price: 14000 }], returned: 1, count: 1 }) },
    ];
    const built = buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items });
    expect(typeof built.task).toBe("string");
    expect(typeof built.request).toBe("string");
    expect(typeof built.reply_format).toBe("string");
    expect(built.reply_format).toMatch(/plain-text note/);
    expect(built.reply_format).not.toMatch(/submit_picks/);
    const request = JSON.parse(built.request) as Record<string, unknown>;
    expect(typeof request.confirmed_brief).toBe("string");
    expect(request.confirmed_brief).toMatch(/CONFIRMED/);
    expect(request.search_phase).toEqual(expect.objectContaining({ max_resumes: expect.any(Number), max_round_trips: expect.any(Number), contract: expect.any(String) }));
    expect(Array.isArray(request.attempted_filters)).toBe(true);
    expect(Array.isArray(request.tool_history)).toBe(true);
    expect(request.search_so_far).toEqual(expect.objectContaining({ search_listings_calls: 1 }));
    const history = request.tool_history as Array<{ result?: string }>;
    expect(history.some((row) => typeof row.result === "string" && row.result.includes("listings"))).toBe(false);
  });

  it("R_SCREEN shopper is a string; cars is an array when the graph is configured", () => {
    const prev = process.env.SERV_GRAPH_R_SCREEN_ID;
    process.env.SERV_GRAPH_R_SCREEN_ID = "gr_screen";
    try {
      const built = JSON.parse(
        buildResaleScreenInput(
          [
            {
              vin: "VIN1",
              askingUsd: 14_000,
              salesTaxUsd: 910,
              profitLowUsd: 400,
              profitMidUsd: 1_200,
              profitHighUsd: 2_000,
              targetProfitUsd: 1_500,
              compCount: 6,
              listing: { year: 2018, make: "Honda", model: "Civic", trim: "LX", miles: 80_000, distanceMiles: 12 },
            } as never,
          ],
          "Dallas 75201, $15,000, 75 miles",
        ).user,
      ) as Record<string, unknown>;
      expect(typeof built.shopper).toBe("string");
      expect(Array.isArray(built.cars)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.SERV_GRAPH_R_SCREEN_ID;
      else process.env.SERV_GRAPH_R_SCREEN_ID = prev;
    }
  });

  it("R_DECIDE shopper_requirements is a string; cars and check_evidence are arrays", () => {
    const payload = attachResaleOwnDecideFields({
      shopper_requirements: "Dallas 75201, $15,000, 75 miles",
      permitted_car_keys: ["VIN1"],
      cars: [{ key: "VIN1", slot: "car_1" } as never],
      evidence_records: [{ id: "ask:VIN1", content: "asks $14,000" }],
    } as never);
    expect(typeof payload.shopper_requirements).toBe("string");
    expect(Array.isArray(payload.permitted_car_keys)).toBe(true);
    expect(Array.isArray(payload.cars)).toBe(true);
    expect(Array.isArray(payload.check_evidence)).toBe(true);
  });

  it("D_TRIAGE request is a string and cars is an array", () => {
    const built = buildRadarTriageInput({
      watch: { zip: "75201" },
      mode: "flip",
      maxPicks: 5,
      rows: [
        {
          listing: { vin: "VIN1", year: 2018, make: "Honda", model: "Civic", priceUsd: 14_000, miles: 80_000 },
          numbers: { priceUsd: 14_000, fairValueUsd: 15_000, priceLabel: "good", medianUsd: 15_000, lowUsd: 13_000, highUsd: 16_000, gapUsd: 1_000, miles: 80_000, expectedMiles: 80_000 },
          why: "facts",
          priceDropFrom: null,
        } as never,
      ],
    });
    expect(typeof built.task).toBe("string");
    expect(typeof built.request).toBe("string");
    const request = JSON.parse(built.request) as Record<string, unknown>;
    expect(Array.isArray(request.cars)).toBe(true);
  });

  it("C_CHECK check_evidence is an array of { id, content }", () => {
    const raw = JSON.stringify({ facts: { vin: "VIN1", year: 2018 } });
    const request = JSON.parse(normalizeCheckGraphRequest(raw)) as { check_evidence: Array<{ id: string; content: string }> };
    expect(Array.isArray(request.check_evidence)).toBe(true);
    expect(typeof request.check_evidence[0]?.id).toBe("string");
    expect(typeof request.check_evidence[0]?.content).toBe("string");
  });
});

describe("reply_format is always JSON.parse-able", () => {
  it("encodes a single reply example as that JSON object, not a format/shape wrapper", () => {
    const english = 'One JSON object with no text around it: {"picks":[{"id":"<an id>","reason":"why"}]}';
    const encoded = encodeGraphReplyFormat(english);
    expect(() => JSON.parse(encoded)).not.toThrow();
    const parsed = JSON.parse(encoded) as { picks: unknown[]; format?: unknown; shape?: unknown };
    expect(parsed.picks).toEqual([{ id: "<an id>", reason: "why" }]);
    expect(parsed.format).toBeUndefined();
    expect(parsed.shape).toBeUndefined();
    expect(encodeGraphReplyFormat(encoded)).toBe(encoded);
    expect(validateTaskGraphInput(buildTaskGraphInput({ task: "find_triage", request: "{}", replyFormat: english }))).toEqual([]);
  });

  it("JSON-encodes prose with no single example so parse still works and no extra keys are required", () => {
    const english = "Finish the run by calling exactly one of submit_picks or submit_nothing_fits.";
    const encoded = encodeGraphReplyFormat(english);
    expect(JSON.parse(encoded)).toBe(english);
    expect(decodeGraphReplyFormat(encoded)).toBe(english);
    expect(encodeGraphReplyFormat(encoded)).toBe(encoded);
  });

  it("every graph request builder sends a JSON.parse-able reply_format", () => {
    const brief = { facts: { zip: "75201" }, limits: {} };
    const rows = compactSearchTriageRows([{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", miles: 1, priceUsd: 1 } as never]);
    const payloads = [
      buildSearchTriageInput({ product: "find", brief, rows, maxPicks: 20 }),
      buildSearchTriageInput({ product: "resale", brief, rows, maxPicks: 16 }),
      buildTaskGraphInput({
        task: "find_screen",
        request: JSON.stringify(
          buildFindScreenRequest({
            brief: null,
            cars: [{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", priceUsd: 1, miles: 1 } as never],
            evidence: [],
            evidenceNote: "No checks were named.",
          }).request,
        ),
        replyFormat: buildFindScreenRequest({
          brief: null,
          cars: [{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", priceUsd: 1, miles: 1 } as never],
          evidence: [],
          evidenceNote: "No checks were named.",
        }).replyFormat,
      }),
      buildLoopGraphRunInput({ graph: "F_INTAKE", product: "find", instructions: "rules", items: [responsesUserMessage("hi")] }),
      buildLoopGraphRunInput({ graph: "R_INTAKE", product: "resale", instructions: "rules", items: [responsesUserMessage("hi")] }),
      buildLoopGraphRunInput({ graph: "F_SEARCH", product: "find", instructions: "rules", items: [responsesUserMessage("CONFIRMED 75201")] }),
      buildLoopGraphRunInput({ graph: "R_SEARCH", product: "resale", instructions: "rules", items: [responsesUserMessage("CONFIRMED 75201")] }),
      buildRadarTriageInput({
        watch: { zip: "75201" },
        mode: "flip",
        maxPicks: 5,
        rows: [
          {
            listing: { vin: "VIN1", year: 2018, make: "Honda", model: "Civic", priceUsd: 14_000, miles: 80_000 },
            numbers: { priceUsd: 14_000, fairValueUsd: 15_000, priceLabel: "good", medianUsd: 15_000, lowUsd: 13_000, highUsd: 16_000, gapUsd: 1_000, miles: 80_000, expectedMiles: 80_000 },
            why: "facts",
            priceDropFrom: null,
          } as never,
        ],
      }),
    ];
    for (const built of payloads) {
      expect(validateTaskGraphInput(built)).toEqual([]);
      expect(() => JSON.parse(built.reply_format)).not.toThrow();
    }
  });

  it("F_TRIAGE v2 / R_TRIAGE v2 / F_SCREEN v1 task names and required request keys match the prompts", () => {
    const brief = { facts: { zip: "75201", budgetUsd: 30000 }, limits: {} };
    const findTriage = buildSearchTriageInput({
      product: "find",
      brief,
      rows: compactSearchTriageRows([{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", miles: 1, priceUsd: 1 } as never]),
      maxPicks: 20,
    });
    expect(findTriage.task).toBe("find_triage");
    const findReq = JSON.parse(findTriage.request) as Record<string, unknown>;
    expect(findReq).toEqual(expect.objectContaining({ confirmed_brief: expect.any(String), cars: expect.any(Array), available_checks: expect.any(Array) }));
    expect((findReq.cars as Array<{ id: unknown }>)[0]?.id).toBe("1HGCM82633A004352");
    const findFormat = JSON.parse(findTriage.reply_format) as { picks?: unknown; note?: unknown; format?: unknown };
    expect(Array.isArray(findFormat.picks)).toBe(true);
    expect(typeof findFormat.note).toBe("string");
    expect(findFormat.format).toBeUndefined();

    const resaleTriage = buildSearchTriageInput({
      product: "resale",
      brief,
      rows: compactSearchTriageRows([{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", miles: 1, priceUsd: 1 } as never]),
      maxPicks: 16,
    });
    expect(resaleTriage.task).toBe("resale_triage");
    const resaleReq = JSON.parse(resaleTriage.request) as Record<string, unknown>;
    expect(resaleReq).toEqual(expect.objectContaining({ confirmed_brief: expect.any(String), cars: expect.any(Array), available_checks: expect.any(Array) }));

    const screen = buildFindScreenRequest({
      brief: null,
      cars: [{ vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", priceUsd: 1, miles: 1 } as never],
      evidence: [],
      evidenceNote: "No checks were named.",
    });
    expect(screen.task).toBe("find_screen");
    expect(screen.request).toEqual(expect.objectContaining({ brief: expect.anything(), cars: expect.any(Array), evidence: expect.any(Array), evidence_note: expect.any(String) }));
    expect((screen.request.cars as Array<{ vin?: string }>)[0]?.vin).toBe("1HGCM82633A004352");
  });
});
