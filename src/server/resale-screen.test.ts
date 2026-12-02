import { describe, expect, it } from "vitest";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { PROFILES } from "@/server/serv/profiles";
import { assertStrictJsonSchemaSubset } from "@/server/serv/strict-json-schema";
import { buildResaleScreenInput, resaleScreenCarObject, resaleScreenLine, runResaleScreen, type ResaleScreenRunner } from "@/server/resale-screen";
import { normalizeResaleScreenGraphRequest } from "@/server/serv/graph-resale-screen-request";

const rows = Array.from({ length: 14 }, (_, i) =>
  resaleRow({
    listing: resaleListing({ vin: `1HGCV1F30LA${String(100_000 + i)}`, year: 2020, make: "Honda", model: "CR-V", miles: 40_000 + i, priceUsd: 15_000 + i }),
    resaleMidUsd: 20_000,
    profitMidUsd: 2_000 - i,
    targetProfitUsd: 1_000,
    distanceMiles: 10,
  }),
);
const answer = (shortlist: unknown, others = "o"): ResaleScreenRunner => async () =>
  ({ ok: true, text: JSON.stringify({ shortlist, others }), model: "m", shadowOutcome: "", rawStatus: 200, proof: { openserv: { id: "chatcmpl-x" } }, httpAttempts: 1, transportPolicy: "production", responseShape: null }) as never;
const run = (r: ResaleScreenRunner) => runResaleScreen({ rows, shopperWords: "Flip a compact SUV.", servKey: "k", timeoutMs: 90_000, run: r });

describe("Flip screening: every eligible car in one call, the model chooses, code only validates", () => {
  it("the profile's schema is a strict structured-output schema", () => {
    expect(assertStrictJsonSchemaSubset(PROFILES.resale_screen.jsonSchema!.schema)).toEqual([]);
  });

  it("one line per car, copied facts only, ? for unknown", () => {
    const line = resaleScreenLine(rows[0]!);
    expect(line.split("|")[0]).toBe(rows[0]!.vin.toUpperCase());
    expect(line).toContain("|15000|");
    const built = buildResaleScreenInput(rows, null);
    expect((JSON.parse(built.user) as { cars: string }).cars.split("\n")).toHaveLength(14);
  });

  it("keeps the model's own order and reasons; a key not in the table is ignored and reported, never replaced", async () => {
    const k = (i: number) => rows[i]!.vin.toUpperCase();
    const out = await run(answer([{ key: `vin:${k(3)}`, reason: "a" }, { key: k(1), reason: "b" }, { key: k(1), reason: "dup" }, { key: "NOTACAR", reason: "c" }]));
    expect(out.ok && out.shortlist).toEqual([{ key: k(3), reason: "a" }, { key: k(1), reason: "b" }]);
    expect(out.ok && out.ignoredKeys).toEqual(["NOTACAR"]);
    expect(out.responseId).toBe("chatcmpl-x");
  });

  it("no valid key, an unreadable answer or a failed call is a failed screening with its reason", async () => {
    expect(await run(answer([{ key: "NOTACAR", reason: "x" }]))).toMatchObject({ ok: false, reason: "none of the 1 cars the screening named is in the table" });
    expect(await run(async () => ({ ok: true, text: "not json", model: "m", proof: {} }) as never)).toMatchObject({ ok: false, reason: "the screening answer could not be read" });
    expect(await run(async () => ({ ok: false, error: "SERV returned an error.", status: 429, proof: {} }) as never)).toMatchObject({ ok: false, reason: "the screening call did not answer: SERV returned an error. (HTTP 429)" });
  });
});

describe("R_SCREEN graph request uses a cars array", () => {
  it("rewrites a TSV cars string into an array of objects and keeps the table", () => {
    const user = JSON.stringify({
      shopper: "Flip in Phoenix",
      columns: "key (VIN)|year|make|model|ask_usd",
      cars: "VIN1|2018|Toyota|Corolla|11000\nVIN2|2017|Honda|Civic|10800",
    });
    const out = JSON.parse(normalizeResaleScreenGraphRequest(user)) as { cars: Array<Record<string, string>>; table: string };
    expect(Array.isArray(out.cars)).toBe(true);
    expect(out.cars).toHaveLength(2);
    expect(out.cars[0]).toMatchObject({ key: "VIN1", year: "2018", make: "Toyota", model: "Corolla", ask_usd: "11000" });
    expect(out.table).toContain("VIN1|2018|Toyota|Corolla|11000");
  });

  it("leaves an already-array cars field alone", () => {
    const user = JSON.stringify({ shopper: "x", cars: [{ key: "VIN1", year: 2018 }] });
    expect(normalizeResaleScreenGraphRequest(user)).toBe(user);
  });

  it("buildResaleScreenInput sends car objects when R_SCREEN is configured", () => {
    const prev = process.env.SERV_GRAPH_R_SCREEN_ID;
    process.env.SERV_GRAPH_R_SCREEN_ID = "gr_screen_test";
    try {
      const built = JSON.parse(buildResaleScreenInput(rows.slice(0, 2), "Flip a compact SUV.").user) as {
        cars: Array<Record<string, unknown>>;
        table: string;
      };
      expect(Array.isArray(built.cars)).toBe(true);
      expect(built.cars).toHaveLength(2);
      expect(built.cars[0]).toMatchObject({ key: rows[0]!.vin.toUpperCase(), make: "Honda", model: "CR-V" });
      expect(built.table.split("\n")).toHaveLength(2);
      expect(resaleScreenCarObject(rows[0]!).key).toBe(rows[0]!.vin.toUpperCase());
    } finally {
      if (prev === undefined) delete process.env.SERV_GRAPH_R_SCREEN_ID;
      else process.env.SERV_GRAPH_R_SCREEN_ID = prev;
    }
  });
});

describe("R_SCREEN receives the confirmed brief and one copy of the evidence (live Resale run_81d82c7cb1374d3e8ebd)", () => {
  // Production io log 2026-12-02T20:10:11Z, resp_5ac1b7c0: request_chars=331314 with check_evidence and evidence
  // (the same 11 rows twice) and only an 80-character `shopper`; the graph answered shortlist [] saying "the
  // reseller's rules ... were not supplied" and judged every car against a profit target it was never given.
  const brief = {
    reseller_words: "Find cars to resell locally for profit, within a $20,000 budget near Dallas, TX.",
    budget_usd: 20_000,
    zip: "75201",
    radius_mi: 150,
    profit_target_usd: null,
    as_is: false,
    repair_ability: "unknown",
    sell_within_days: null,
  };
  const evidence = { rows: [{ tool: "get_recalls_complaints", arguments: {}, vins: [rows[0]!.vin], ok: true, summary: "s", result: {} }], note: "n" };

  it("sends the brief's facts, says no profit target was set, and sends the evidence once", () => {
    const user = JSON.parse(buildResaleScreenInput(rows.slice(0, 8), brief.reseller_words, 16, null, evidence, brief).user) as Record<string, unknown>;
    expect(JSON.parse(user.confirmed_brief as string)).toEqual(brief);
    expect(user.profit_target_usd).toBeNull();
    expect(user.check_evidence).toEqual(evidence.rows);
    expect(user).not.toHaveProperty("evidence");
  });

  it("runResaleScreen passes the brief through to the request", async () => {
    let sent = "";
    await runResaleScreen({
      rows: rows.slice(0, 8),
      shopperWords: brief.reseller_words,
      servKey: "k",
      timeoutMs: 90_000,
      evidence,
      brief: { ...brief, profit_target_usd: 1_500 },
      run: async (input) => {
        sent = input.user;
        return answer([{ key: rows[0]!.vin.toUpperCase(), reason: "r" }])(input, {} as never);
      },
    });
    expect((JSON.parse(sent) as { profit_target_usd: number }).profit_target_usd).toBe(1_500);
  });
});
