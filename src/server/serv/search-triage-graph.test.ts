import { describe, expect, it } from "vitest";
import { FIND_REVIEW_CAPACITY_CARS } from "@/server/serv/graph-loop-evidence";
import type { Listing } from "@/domain/types";
import type { GraphCallResult } from "@/server/serv/graph-session";
import {
  SEARCH_TRIAGE_CHUNK_ROWS,
  SEARCH_TRIAGE_SERVER_ERROR_RETRY_DELAY_MS,
  buildSearchTriageInput,
  chunkRowsForTriage,
  compactSearchTriageRow,
  compactSearchTriageRows,
  daysListedFromCreatedAt,
  listingsPassingHardLimits,
  measureSearchTriageRequestChars,
  readSearchTriage,
  resolveSearchReviewSet,
  searchTriageReplyFormat,
  triageAnswerText,
} from "./search-triage-graph";

function listing(partial: Partial<Listing> & { vin: string }): Listing {
  return {
    year: 2018,
    make: "Honda",
    model: "CR-V",
    trim: "EX",
    miles: 80_000,
    priceUsd: 16_000,
    city: "Atlanta",
    state: "GA",
    zip: "30301",
    dealer: "Test",
    vdp: null,
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: false,
    accidentCount: null,
    oneOwner: null,
    ownerCount: null,
    usageType: null,
    fuel: null,
    engine: null,
    drivetrain: null,
    bodyStyle: "SUV",
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "sample",
    ...partial,
  };
}

function okGraph(text: string, runId = "run_triage"): GraphCallResult {
  return {
    ok: true,
    payload: {},
    calls: [],
    text,
    meta: {
      graphId: "gr_triage",
      runId,
      responseId: `resp_${runId}_1`,
      steps: null,
      durationMs: 12,
      httpStatus: 200,
      usage: null,
    },
  };
}

describe("search triage compact rows", () => {
  it("copies known facts and omits unknown optional fields", () => {
    const row = compactSearchTriageRow(
      listing({
        vin: "1HGCM82633A004352",
        accidentCount: 1,
        ownerCount: 2,
        titleBrand: "clean",
        createdAt: "2026-11-02T00:00:00.000Z",
        distanceMiles: 12,
      }),
      { fairValueUsd: 17_000 },
      Date.parse("2026-12-02T00:00:00.000Z"),
    );
    expect(row.id).toBe("1HGCM82633A004352");
    expect(row.vin).toBe("1HGCM82633A004352");
    expect(row.accidents).toBe(1);
    expect(row.owners).toBe(2);
    expect(row.title).toBe("clean");
    expect(row.distance).toBe(12);
    expect(row.distance_mi).toBe(12);
    expect(row.days_listed).toBe(30);
    expect(row.fair_value_delta_usd).toBe(-1000);
    expect(row).not.toHaveProperty("profit_mid_usd");
  });

  it("does not invent a fair-value delta or days listed", () => {
    const row = compactSearchTriageRow(listing({ vin: "AAAAAAAAAAAAAAAAA" }));
    expect(row.fair_value_delta_usd).toBeUndefined();
    expect(row.days_listed).toBeUndefined();
    expect(row.accidents).toBeUndefined();
    expect(daysListedFromCreatedAt("not-a-date")).toBeNull();
  });

  it("keeps first-seen order and does not sort by price", () => {
    const cars = [
      listing({ vin: "VINHIGH", priceUsd: 30_000 }),
      listing({ vin: "VINLOW", priceUsd: 9_000 }),
    ];
    expect(compactSearchTriageRows(cars).map((row) => row.id)).toEqual(["VINHIGH", "VINLOW"]);
  });
});

describe("listingsPassingHardLimits", () => {
  it("keeps arrival order, drops duplicate VINs, and applies hard budget limits", () => {
    const a = listing({ vin: "AAA", priceUsd: 10_000 });
    const b = listing({ vin: "BBB", priceUsd: 40_000 });
    const again = listing({ vin: "aaa", priceUsd: 1 });
    const out = listingsPassingHardLimits([a, b, again], { budgetUsd: 15_000 });
    expect(out.map((car) => car.vin)).toEqual(["AAA"]);
  });
});

describe("readSearchTriage", () => {
  const rows = compactSearchTriageRows([listing({ vin: "VIN1" }), listing({ vin: "VIN2" }), listing({ vin: "VIN3" })]);

  it("keeps the graph's order, caps at capacity, and drops unknown ids", () => {
    const read = readSearchTriage(
      JSON.stringify({
        picks: [
          { id: "VIN3", reason: "close" },
          { id: "NOPE", reason: "invented" },
          { id: "vin1", reason: "roomy" },
          { id: "VIN2", reason: "third" },
        ],
        note: "prioritised closeness and space",
      }),
      rows,
      2,
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks.map((pick) => pick.id)).toEqual(["VIN3", "VIN1"]);
    expect(read.dropped).toEqual(["NOPE"]);
    expect(read.note).toContain("prioritised");
  });

  it("accepts a fenced review list that uses key instead of id", () => {
    const read = readSearchTriage("```json\n" + JSON.stringify({ review: [{ key: "VIN2", reason: "ok" }], note: "" }) + "\n```", rows, 20);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks).toEqual([{ id: "VIN2", reason: "ok", checks: [] }]);
  });

  it("fails closed when the answer is not JSON", () => {
    expect(readSearchTriage("sorry, none", rows, 20).ok).toBe(false);
  });

  it("extracts a complete picks object when prose surrounds it", () => {
    const body = JSON.stringify({ picks: [{ id: "VIN2", reason: "close" }], note: "value" });
    const read = readSearchTriage(`Here is the list:\n${body}\nHope this helps.`, rows, 20);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks).toEqual([{ id: "VIN2", reason: "close", checks: [] }]);
    expect(read.recoveredFromTruncated).toBeUndefined();
  });

  it("unwraps a {reply} envelope whose value is already the picks object", () => {
    const read = readSearchTriage(
      JSON.stringify({ reply: { picks: [{ id: "VIN1", reason: "fits" }], note: "value" } }),
      rows,
      20,
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks).toEqual([{ id: "VIN1", reason: "fits", checks: [] }]);
  });

  it("keeps only complete pick objects when SERV cuts the JSON mid-id, and does not invent the rest", () => {
    // Mirrors the Find#6 log: a well-formed first pick, then a second id cut off.
    const truncated =
      '{"picks":[{"id":"VIN1","reason":"2026 Equinox LT with 10,292 miles and reported zero accidents/one owner; a recent, low-mile family-SUV candidate."},{"id":"3GKALMEG3TL';
    const read = readSearchTriage(truncated, rows, 20);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks).toEqual([
      {
        id: "VIN1",
        reason:
          "2026 Equinox LT with 10,292 miles and reported zero accidents/one owner; a recent, low-mile family-SUV candidate.",
        checks: [],
      },
    ]);
    expect(read.recoveredFromTruncated).toBe(true);
  });

  it("unwraps a {reply} envelope that holds the review JSON", () => {
    const inner = JSON.stringify({ picks: [{ id: "VIN1", reason: "fits the brief" }], note: "value" });
    const read = readSearchTriage(JSON.stringify({ reply: inner }), rows, 20);
    expect(triageAnswerText(JSON.stringify({ reply: inner }))).toBe(inner);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks).toEqual([{ id: "VIN1", reason: "fits the brief", checks: [] }]);
  });

  it("fails closed on F_TRIAGE selection_error internal-failure text, without inventing picks", () => {
    const reply = "selection_error: an internal failure prevented a valid supplied-car selection.";
    const wrapped = JSON.stringify({ reply });
    const read = readSearchTriage(wrapped, rows, 20);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toMatch(/internal failure/);
  });

  it("fails closed on the Find#14 validation envelope and reports the graph's errors, without inventing picks", () => {
    const first = '{"reply":null,"validation_errors":["Missing required field: format","Missing required field: shape","Unexpected field: picks","Unexpected field: note"]}';
    const retry = '{"reply":null,"validation_errors":["Invalid JSON: alternative_plans_json"]}';
    const firstRead = readSearchTriage(first, rows, 20);
    const retryRead = readSearchTriage(retry, rows, 20);
    expect(firstRead.ok).toBe(false);
    expect(retryRead.ok).toBe(false);
    if (firstRead.ok || retryRead.ok) return;
    expect(firstRead.error).toMatch(/rejected its answer/i);
    expect(firstRead.error).toMatch(/Missing required field: format/);
    expect(firstRead.error).toMatch(/Unexpected field: picks/);
    expect(retryRead.error).toMatch(/Invalid JSON: alternative_plans_json/);
  });

  it("fails closed when every named id is missing from the table", () => {
    const read = readSearchTriage(JSON.stringify({ picks: [{ id: "NOPE", reason: "invented" }], note: "none of these were sent" }), rows, 20);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toMatch(/named no cars from the table/);
  });
});

describe("chunking and token size", () => {
  it("splits in arrival order without reordering", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `C${i}` }));
    expect(chunkRowsForTriage(rows, 2).map((chunk) => chunk.map((row) => row.id))).toEqual([
      ["C0", "C1"],
      ["C2", "C3"],
      ["C4"],
    ]);
  });

  it("keeps a full-chunk request inside a 32k-token context after measuring 300-row size", () => {
    const rows = compactSearchTriageRows(
      Array.from({ length: SEARCH_TRIAGE_CHUNK_ROWS }, (_, i) =>
        listing({
          vin: `1HGCM82633A${String(i).padStart(6, "0")}`,
          year: 2015 + (i % 10),
          make: i % 2 ? "Toyota" : "Honda",
          model: i % 2 ? "RAV4" : "CR-V",
          trim: "EX-L",
          priceUsd: 12_000 + i,
          miles: 40_000 + i,
          distanceMiles: (i % 80) + 1,
          accidentCount: i % 3 === 0 ? 1 : 0,
          ownerCount: (i % 4) + 1,
          titleBrand: i % 7 === 0 ? "clean" : null,
          createdAt: "2026-10-01T00:00:00.000Z",
        }),
      ),
      undefined,
      Date.parse("2026-12-02T00:00:00.000Z"),
    );
    const chars = measureSearchTriageRequestChars({
      product: "find",
      brief: { body: "SUV", maxPriceUsd: 25_000, zip: "30301", radiusMiles: 50 },
      rows,
      maxPicks: 20,
    });
    const approxTokens = Math.ceil(chars / 4);
    expect(SEARCH_TRIAGE_CHUNK_ROWS).toBe(220);
    // One `cars` copy: ~45k chars / ~12k tokens at 220 rows. Previously ~91k / ~23k with the table sent three times at 150.
    expect(chars).toBeLessThan(55_000);
    expect(approxTokens).toBeLessThan(16_000);
  });

  it("documents the reply format with the mode's cap", () => {
    expect(searchTriageReplyFormat(20)).toContain("at most 20");
    expect(searchTriageReplyFormat(16)).toContain("at most 16");
    expect(searchTriageReplyFormat(20)).toContain("available_checks");
  });

  it("includes available_checks in the request and reads a per-pick checks list without inventing names", () => {
    const built = buildSearchTriageInput({
      product: "find",
      brief: { facts: { zip: "75201" }, limits: {} },
      rows: compactSearchTriageRows([listing({ vin: "VIN1" }), listing({ vin: "VIN2" })]),
      maxPicks: 20,
    });
    const request = JSON.parse(built.request) as { available_checks: Array<{ name: string }>; cars: unknown[] };
    expect(request.available_checks.map((row) => row.name)).toEqual([
      "get_vin_decode",
      "get_recalls_complaints",
      "get_safety_ratings",
      "get_fuel_economy",
      "get_market_comps",
    ]);
    const read = readSearchTriage(
      JSON.stringify({
        picks: [
          { id: "VIN1", reason: "Low miles", checks: ["get_vin_decode", "invented_tool", "get_vin_decode"] },
          { id: "VIN2", reason: "In budget" },
        ],
        note: "value",
      }),
      compactSearchTriageRows([listing({ vin: "VIN1" }), listing({ vin: "VIN2" })]),
      20,
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.picks[0]).toMatchObject({ id: "VIN1", checks: ["get_vin_decode"] });
    expect(read.picks[1]).toMatchObject({ id: "VIN2", checks: [] });
  });
});

describe("resolveSearchReviewSet", () => {
  const cars = Array.from({ length: 25 }, (_, i) => listing({ vin: `VIN${String(i).padStart(3, "0")}`, priceUsd: 20_000 + i }));

  it("skips the graph when the eligible set already fits capacity", async () => {
    const posts: unknown[] = [];
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars.slice(0, FIND_REVIEW_CAPACITY_CARS),
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async (req) => {
        posts.push(req);
        return okGraph("{}");
      },
    });
    expect(posts).toHaveLength(0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped).toBe(true);
    expect(result.reviewVins).toHaveLength(FIND_REVIEW_CAPACITY_CARS);
    expect(result.reviewVins[0]).toBe("VIN000");
  });

  it("does not call the picking graph when no car passed the hard limits", async () => {
    const posts: unknown[] = [];
    const result = await resolveSearchReviewSet({
      product: "resale",
      listings: [],
      brief: { zip: "75201", budgetUsd: 15_000 },
      env: { SERV_GRAPH_R_TRIAGE_ID: "gr_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async (req) => {
        posts.push(req);
        return okGraph("{}");
      },
    });
    expect(posts).toHaveLength(0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped).toBe(true);
    expect(result.reviewVins).toEqual([]);
    expect(result.note).toMatch(/picking graph was not called/i);
  });

  it("fails closed without ranking when the triage graph is unset and the set is over capacity", async () => {
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars,
      brief: { body: "SUV" },
      env: {},
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async () => {
        throw new Error("must not call SERV");
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.unconfigured).toBe(true);
  });

  it("sends one call when the table fits one chunk, and keeps the graph's order", async () => {
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars,
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_find_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async () =>
        okGraph(
          JSON.stringify({
            picks: [
              { id: "VIN024", reason: "newest of the set" },
              { id: "VIN000", reason: "first seen, still a fit" },
            ],
            note: "looked for a spread of age and price",
          }),
        ),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped).toBe(false);
    expect(result.reviewVins).toEqual(["VIN024", "VIN000"]);
    expect(result.provenance).toHaveLength(1);
    expect(result.provenance[0]?.graphName).toBe("F_TRIAGE");
    expect(result.provenance[0]?.graphId).toBe("gr_find_triage");
    expect(result.note).toContain("spread");
  });

  it("fails closed on a selection_error reply and never ranks the table itself", async () => {
    let calls = 0;
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars,
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_find_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async () => {
        calls += 1;
        return okGraph(
          JSON.stringify({ reply: "selection_error: an internal failure prevented a valid supplied-car selection." }),
          `run_err_${calls}`,
        );
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/internal failure/);
    // One new-run retry after an internal-failure reply; still no code ranking.
    expect(calls).toBe(2);
    expect(result.provenance).toHaveLength(2);
  });

  it("retries a truncated triage JSON once and keeps the complete retry", async () => {
    const texts = [
      '{"picks":[{"id":"VIN000","reason":"first complete pick"},{"id":"VIN',
      JSON.stringify({
        picks: [
          { id: "VIN024", reason: "newest of the set" },
          { id: "VIN000", reason: "first seen, still a fit" },
        ],
        note: "complete retry",
      }),
    ];
    let calls = 0;
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars,
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_find_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async () => {
        const text = texts[calls] ?? texts[texts.length - 1]!;
        calls += 1;
        return okGraph(text, `run_retry_${calls}`);
      },
    });
    expect(calls).toBe(2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reviewVins).toEqual(["VIN024", "VIN000"]);
    expect(result.note).toBe("complete retry");
    expect(result.provenance).toHaveLength(2);
  });

  it("keeps recovered SERV picks when the retry also fails to parse, and never ranks the table", async () => {
    let calls = 0;
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: cars,
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_find_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async () => {
        calls += 1;
        return okGraph('{"picks":[{"id":"VIN003","reason":"only complete pick"},{"id":"VIN', `run_trunc_${calls}`);
      },
    });
    expect(calls).toBe(2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reviewVins).toEqual(["VIN003"]);
    expect(result.picks[0]?.reason).toBe("only complete pick");
    expect(result.provenance).toHaveLength(2);
  });

  it("chunks a large table in arrival order, then runs a final pass over chunk winners", async () => {
    const many = Array.from({ length: 650 }, (_, i) => listing({ vin: `VIN${String(i).padStart(4, "0")}` }));
    const calls: { n: number; first: string; last: string; final?: boolean }[] = [];
    const result = await resolveSearchReviewSet({
      product: "resale",
      listings: many,
      brief: { body: "flip" },
      env: { SERV_GRAPH_R_TRIAGE_ID: "gr_resale_triage" },
      capacity: 16,
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async (req) => {
        const built = JSON.parse(req.instructions) as { request: string };
        const request = JSON.parse(built.request) as {
          cars: Array<{ id: string }>;
          triage_batch?: { final_pass?: boolean };
        };
        const ids = request.cars.map((row) => row.id);
        calls.push({
          n: ids.length,
          first: ids[0]!,
          last: ids[ids.length - 1]!,
          final: request.triage_batch?.final_pass === true,
        });
        const picks = ids.slice(0, 16).map((id) => ({ id, reason: "chunk" }));
        return okGraph(JSON.stringify({ picks, note: "chunk" }), `run_${calls.length}`);
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 220×2 + 210, then a final pass over 16×3 = 48 winners.
    expect(calls.map((c) => [c.n, c.first, c.final])).toEqual([
      [220, "VIN0000", false],
      [220, "VIN0220", false],
      [210, "VIN0440", false],
      [48, "VIN0000", true],
    ]);
    expect(result.reviewVins).toHaveLength(16);
    expect(result.reviewVins[0]).toBe("VIN0000");
    expect(result.provenance).toHaveLength(4);
    expect(result.provenance.every((row) => row.graphName === "R_TRIAGE")).toBe(true);
  });

  it("does not make a final pass when chunk winners already fit capacity", async () => {
    const many = Array.from({ length: 350 }, (_, i) => listing({ vin: `VIN${String(i).padStart(4, "0")}` }));
    let calls = 0;
    const result = await resolveSearchReviewSet({
      product: "find",
      listings: many,
      brief: { body: "SUV" },
      env: { SERV_GRAPH_F_TRIAGE_ID: "gr_find_triage" },
      deps: { apiKey: "sk-test", timeoutMs: 1_000 },
      post: async (req) => {
        calls += 1;
        const built = JSON.parse(req.instructions) as { request: string };
        const request = JSON.parse(built.request) as { cars: Array<{ id: string }> };
        // Each chunk returns two cars so 2+2=4, under the cap of 20.
        const picks = request.cars.slice(0, 2).map((row) => ({ id: row.id, reason: "few" }));
        return okGraph(JSON.stringify({ picks, note: "few" }));
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toBe(2);
    expect(result.reviewVins).toEqual(["VIN0000", "VIN0001", "VIN0220", "VIN0221"]);
  });
});

describe("buildSearchTriageInput", () => {
  it("is task-style with brief and cars under the usual field names", () => {
    const rows = compactSearchTriageRows([listing({ vin: "VIN1" })]);
    const input = buildSearchTriageInput({ product: "find", brief: { body: "SUV" }, rows, maxPicks: 20 });
    expect(input.task).toBe("find_triage");
    const request = JSON.parse(input.request) as Record<string, unknown>;
    expect(request.brief).toEqual({ body: "SUV" });
    expect(request.confirmed_brief).toBe(JSON.stringify({ body: "SUV" }));
    expect(Array.isArray(request.cars)).toBe(true);
    expect(request.listings).toBeUndefined();
    expect(request.inventory).toBeUndefined();
    expect(request.capacity).toBe(20);
    const format = JSON.parse(input.reply_format) as { picks: unknown[]; note: string; format?: unknown };
    expect(Array.isArray(format.picks)).toBe(true);
    expect(typeof format.note).toBe("string");
    expect(format.format).toBeUndefined();
    expect(searchTriageReplyFormat(20)).toContain("at most 20");
  });

  it("satisfies R_TRIAGE count_table_rows: confirmed_brief is a string and cars is an array", () => {
    const brief = {
      facts: { budgetUsd: 15_000, zip: "75201", radiusMi: 75, budgetOnly: true },
      limits: { excludeTitleBrands: false, makes: [] as string[] },
    };
    const rows = compactSearchTriageRows([listing({ vin: "VIN1" }), listing({ vin: "VIN2" })]);
    const input = buildSearchTriageInput({ product: "resale", brief, rows, maxPicks: 16, carsTotal: 2 });
    expect(input.task).toBe("resale_triage");
    const request = JSON.parse(input.request) as Record<string, unknown>;
    // Verbatim checks from Lemonless R_TRIAGE count_table_rows (console inspect, Dec 2 2026).
    expect(typeof request.confirmed_brief).toBe("string");
    expect(Array.isArray(request.cars)).toBe(true);
    expect(JSON.parse(String(request.confirmed_brief))).toEqual(brief);
    const cars = request.cars as Array<Record<string, unknown>>;
    expect(cars[0]?.id).toBe("VIN1");
    expect(typeof cars[0]?.id).toBe("string");
  });

  it("Find and Resale pass the candidate table the same way (cars[].id, confirmed_brief string)", () => {
    const brief = { facts: { zip: "75201" }, limits: {} };
    const rows = compactSearchTriageRows([listing({ vin: "1HGCM82633A004352" })]);
    const findReq = JSON.parse(buildSearchTriageInput({ product: "find", brief, rows, maxPicks: 10 }).request) as Record<string, unknown>;
    const resaleReq = JSON.parse(buildSearchTriageInput({ product: "resale", brief, rows, maxPicks: 16 }).request) as Record<string, unknown>;
    const common = ["available_checks", "brief", "capacity", "cars", "cars_total", "confirmed_brief"];
    // Resale also says, as a count, how many cars have no price comparison yet (live Resale a7e1653f).
    expect(Object.keys(findReq).sort()).toEqual([...common].sort());
    expect(Object.keys(resaleReq).sort()).toEqual([...common, "evidence_status"].sort());
    for (const request of [findReq, resaleReq]) {
      expect(typeof request.confirmed_brief).toBe("string");
      expect(request.listings).toBeUndefined();
      expect(request.inventory).toBeUndefined();
      const cars = request.cars as Array<Record<string, unknown>>;
      expect(cars[0]?.id).toBe("1HGCM82633A004352");
      expect(cars[0]?.vin).toBe("1HGCM82633A004352");
    }
    expect(findReq.capacity).toBe(10);
    expect(resaleReq.capacity).toBe(16);
  });
});

describe("R_TRIAGE request size and 502 retry delay (Resale#3, Dec 2 2026)", () => {
  it("a 38-car Resale table is far smaller than the F_TRIAGE call that already worked", () => {
    const rows = Array.from({ length: 38 }, (_, i) => ({
      id: `VIN${String(i + 1).padStart(14, "0")}`,
      vin: `VIN${String(i + 1).padStart(14, "0")}`,
      year: 2018,
      make: "Honda",
      model: "Civic",
      trim: "LX",
      price_usd: 14_000 + i,
      miles: 80_000,
      distance_mi: 12,
      accidents: 0,
      owners: 1,
      profit_mid_usd: 1_200,
    }));
    const chars = measureSearchTriageRequestChars({
      product: "resale",
      brief: { summary: "Up to $15,000 within 75 miles of 75201.", zip: "75201", budgetUsd: 15_000, radiusMi: 75 },
      rows,
      maxPicks: 16,
    });
    expect(chars).toBeLessThan(20_000);
    expect(JSON.stringify(buildSearchTriageInput({
      product: "resale",
      brief: { summary: "Up to $15,000 within 75 miles of 75201." },
      rows,
      maxPicks: 16,
      carsTotal: 38,
    })).length).toBeLessThan(20_000);
  });

  it("waits before the extra triage retry when SERV returns an unbilled 502", async () => {
    const listings = Array.from({ length: 20 }, (_, i) => listing({ vin: `VIN${String(i + 1).padStart(14, "0")}` }));
    const slept: number[] = [];
    const posts: number[] = [];
    const fail = async (): Promise<GraphCallResult> => {
      posts.push(Date.now());
      return {
        ok: false,
        error: "server_error: Graph run failed. Please retry.",
        transportErrorClass: "http_5xx",
        payload: { error: { message: "server_error: Graph run failed. Please retry." } },
        meta: {
          graphId: "gr_triage",
          runId: "run_fail",
          responseId: null,
          steps: null,
          durationMs: 200,
          httpStatus: 502,
          usage: null,
        },
      };
    };
    const result = await resolveSearchReviewSet({
      product: "resale",
      listings,
      brief: { summary: "Dallas 75201, $15,000" },
      env: { SERV_GRAPH_R_TRIAGE_ID: "gr_triage" },
      deps: {
        apiKey: "k",
        timeoutMs: 30_000,
        sleepMs: async (ms) => {
          slept.push(ms);
        },
      },
      post: fail,
    });
    expect(result.ok).toBe(false);
    expect(posts).toHaveLength(2);
    expect(slept).toEqual([SEARCH_TRIAGE_SERVER_ERROR_RETRY_DELAY_MS]);
  });
});
