import { describe, expect, it } from "vitest";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { PROFILES } from "@/server/serv/profiles";
import { assertStrictJsonSchemaSubset } from "@/server/serv/strict-json-schema";
import { buildResaleScreenInput, resaleScreenLine, runResaleScreen, type ResaleScreenRunner } from "@/server/resale-screen";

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
