import { describe, expect, it } from "vitest";
import { responsesUserMessage } from "./agent-tool-loop-protocol";
import { buildLoopGraphRunInput } from "./graph-loop-adapter";
import { attachResaleOwnDecideFields } from "./graph-resale-decide-input";
import { normalizeCheckGraphRequest } from "./graph-profile-route";
import { buildRadarTriageInput } from "@/server/radar-triage-graph";
import { buildResaleScreenInput } from "@/server/resale-screen";
import { buildSearchTriageInput, compactSearchTriageRows } from "./search-triage-graph";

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
