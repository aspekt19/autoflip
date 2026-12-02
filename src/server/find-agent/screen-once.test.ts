import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Listing } from "@/domain/types";
import { isServResponsesUrl } from "@/server/serv/agent-chat-turn";
import { briefFieldIsNonEmpty } from "@/server/serv/graph-brief-fields";
import { shortlistCarRow } from "./shortlist-once";
import { buildFindScreenRequest, FIND_SCREEN_MAX_CARS, FIND_SCREEN_REPLY_FORMAT, runFindScreenOnce } from "./screen-once";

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
    city: "Dallas",
    state: "TX",
    zip: "75201",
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

function servText(text: string, id = "resp_screen_1") {
  return new Response(
    JSON.stringify({
      id,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    }),
    { status: 200, headers: { "x-openserv-request-id": "run_screen" } },
  );
}

describe("runFindScreenOnce", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SERV_GRAPH_F_SCREEN_ID = "gr_fscreen";
    process.env.SERV_GRAPH_ONLY = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("fails honestly when F_SCREEN is unset, and does not call F_SHORTLIST", async () => {
    delete process.env.SERV_GRAPH_F_SCREEN_ID;
    process.env.SERV_GRAPH_F_SHORTLIST_ID = "gr_fshort";
    let called = 0;
    const out = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      evidence: [],
      evidenceNote: "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.",
      servKey: "test-serv",
      fetchImpl: async () => {
        called += 1;
        return new Response("{}", { status: 200 });
      },
      timeoutMs: 5_000,
    });
    expect(called).toBe(0);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toBe("f_screen_unconfigured");
    expect(out.message).toMatch(/not configured/i);
  });

  it("sends brief {facts, limits}, cars, and evidence, and keeps a valid shortlist", async () => {
    let body: string | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (!isServResponsesUrl(String(input))) return new Response("{}", { status: 404 });
      body = typeof init?.body === "string" ? init.body : null;
      return servText(
        JSON.stringify({
          shortlist: [{ vin: VIN, reason: "Low miles, in budget, and close to Dallas." }],
          others: "Only one car was in the set.",
        }),
      );
    };
    const note = "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.";
    const out = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      evidence: [],
      evidenceNote: note,
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(out.ok).toBe(true);
    if (!out.ok || out.nothingFits) return;
    expect(out.vins).toEqual([VIN]);
    expect(out.reasons[VIN]).toMatch(/Low miles/);
    const serv = out.journal.filter((row) => row.kind === "serv");
    expect(serv).toHaveLength(1);
    expect(serv[0]).toMatchObject({ graphName: "F_SCREEN", graphId: "gr_fscreen", callKind: "new" });
    expect(body).toBeTruthy();
    const payload = JSON.parse(body!) as { input?: unknown };
    const inputText = JSON.stringify(payload);
    expect(inputText).toContain("find_screen");
    expect(inputText).toContain("evidence_note");
    expect(inputText).toContain(note);
  });

  it("accepts nothing_fits only with a written reason, and rejects an empty shortlist as invalid", async () => {
    const fits = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      evidence: [],
      evidenceNote: "none",
      servKey: "k",
      fetchImpl: async (input) =>
        isServResponsesUrl(String(input))
          ? servText(JSON.stringify({ nothing_fits: true, reason: "Every car is a truck, and the brief asked for a compact SUV." }))
          : new Response("{}", { status: 404 }),
      timeoutMs: 5_000,
    });
    expect(fits.ok).toBe(true);
    if (!fits.ok) return;
    expect(fits.nothingFits).toBe(true);
    if (!fits.nothingFits) return;
    expect(fits.reason).toMatch(/compact SUV/);

    const empty = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      evidence: [],
      evidenceNote: "none",
      servKey: "k",
      fetchImpl: async (input) =>
        isServResponsesUrl(String(input))
          ? servText(JSON.stringify({ shortlist: [] }))
          : new Response("{}", { status: 404 }),
      timeoutMs: 5_000,
    });
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.error).toBe("f_screen_unfinished");
  });

  it("rejects a VIN that was not in the cars sent, and a tool pause", async () => {
    const other = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      evidence: [],
      evidenceNote: "none",
      servKey: "k",
      fetchImpl: async (input) =>
        isServResponsesUrl(String(input))
          ? servText(JSON.stringify({ shortlist: [{ vin: "3GNAXHEG7SL189344", reason: "Nope." }] }))
          : new Response("{}", { status: 404 }),
      timeoutMs: 5_000,
    });
    expect(other.ok).toBe(false);

    const tool = await runFindScreenOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      evidence: [],
      evidenceNote: "none",
      servKey: "k",
      fetchImpl: async (input) =>
        isServResponsesUrl(String(input))
          ? new Response(
              JSON.stringify({
                id: "resp_tool",
                output: [
                  {
                    type: "function_call",
                    call_id: "c1",
                    name: "get_vin_decode",
                    arguments: JSON.stringify({ vins: [VIN] }),
                  },
                ],
              }),
              { status: 200 },
            )
          : new Response("{}", { status: 404 }),
      timeoutMs: 5_000,
    });
    expect(tool.ok).toBe(false);
    if (tool.ok) return;
    expect(tool.message).toMatch(/offers none/);
  });

  it("puts a non-empty brief object in the field F_SCREEN reads", () => {
    const built = buildFindScreenRequest({
      brief: null,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      transcript: "Dallas 75201, $30,000, 50 miles, under 60,000 miles",
      cars: [listing()],
      evidence: [],
      evidenceNote: "none",
    });
    expect(briefFieldIsNonEmpty("F_SCREEN", built.request)).toBe(true);
    expect(FIND_SCREEN_REPLY_FORMAT).toMatch(/Empty evidence/);
    expect(FIND_SCREEN_REPLY_FORMAT).toMatch(/nothing_fits/);
  });

  it("sends each car's distance and other already-known page facts under the names the screen prompt uses", () => {
    const row = shortlistCarRow(listing({
      distanceMiles: 25,
      accidentCount: 0,
      ownerCount: 1,
      titleBrand: "Clean",
    }));
    expect(row.distance).toBe(25);
    expect(row.distance_mi).toBe(25);
    expect(row.accidents).toBe(0);
    expect(row.owners).toBe(1);
    expect(row.title).toBe("Clean");
  });

  it("caps the screen request at the triage capacity, in triage order, without ranking", () => {
    expect(FIND_SCREEN_MAX_CARS).toBe(12);
    const cars = Array.from({ length: FIND_SCREEN_MAX_CARS + 1 }, (_, i) =>
      listing({ vin: `JTMRWRFV0KJ12${String(i).padStart(4, "0")}` }),
    );
    const built = buildFindScreenRequest({
      brief: null,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      transcript: "Dallas 75201, $30,000, 50 miles",
      cars,
      evidence: [
        {
          tool: "get_vin_decode",
          arguments: { vins: [cars[FIND_SCREEN_MAX_CARS]!.vin] },
          vins: [cars[FIND_SCREEN_MAX_CARS]!.vin],
          ok: true,
          summary: "decode",
          result: {},
        },
      ],
      evidenceNote: "named checks",
    });
    const rows = built.request.cars as Array<{ vin: string }>;
    expect(rows).toHaveLength(FIND_SCREEN_MAX_CARS);
    expect(rows[0]?.vin).toBe(cars[0]!.vin);
    expect(rows[FIND_SCREEN_MAX_CARS - 1]?.vin).toBe(cars[FIND_SCREEN_MAX_CARS - 1]!.vin);
    expect(rows.some((row) => row.vin === cars[FIND_SCREEN_MAX_CARS]!.vin)).toBe(false);
    const batch = built.request.screen_batch as { cars_total: number; cars_not_in_this_run: number; order_rule: string };
    expect(batch.cars_total).toBe(FIND_SCREEN_MAX_CARS + 1);
    expect(batch.cars_not_in_this_run).toBe(1);
    expect(batch.order_rule).toMatch(/not a ranking/);
    const evidence = built.request.evidence as Array<{ vins: string[] }>;
    expect(evidence).toEqual([]);
  });
});
