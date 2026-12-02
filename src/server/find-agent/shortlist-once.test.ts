import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TtlCache } from "@/io/cache";
import { MemoryCounter } from "@/io/quota";
import type { Listing } from "@/domain/types";
import { isServResponsesUrl } from "@/server/serv/agent-chat-turn";
import { F_SHORTLIST_ITEM_CAP } from "@/server/serv/graph-batch-caps";
import { runFindShortlistOnce, SHORTLIST_MAX_PICKS, validateShortlistPicks } from "./shortlist-once";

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

describe("runFindShortlistOnce", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SERV_GRAPH_F_SHORTLIST_ID = "gr_fshort";
    process.env.SERV_GRAPH_ONLY = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("fails honestly when the shortlist graph is not configured", async () => {
    delete process.env.SERV_GRAPH_F_SHORTLIST_ID;
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: async () => new Response("{}", { status: 404 }),
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl: async () => new Response("{}", { status: 404 }),
      timeoutMs: 5_000,
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toBe("f_shortlist_unconfigured");
  });

  it("records one F_SHORTLIST run and treats submit_picks as a shortlist, not a final pick", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (isServResponsesUrl(url)) {
        calls += 1;
        return new Response(
          JSON.stringify({
            id: "resp_short_1",
            output: [
              {
                type: "function_call",
                call_id: "call_pick_1",
                name: "submit_picks",
                arguments: JSON.stringify({
                  picks: [{ vin: VIN, why: "Clean asking price under budget." }],
                }),
              },
            ],
          }),
          { status: 200, headers: { "x-openserv-request-id": "run_short" } },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(calls).toBe(1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.nothingFits).toBe(false);
    if (out.nothingFits) return;
    expect(out.vins).toEqual([VIN]);
    const serv = out.journal.filter((row) => row.kind === "serv");
    expect(serv).toHaveLength(1);
    expect(serv[0]).toMatchObject({ graphName: "F_SHORTLIST", graphId: "gr_fshort", callKind: "new", responseId: "resp_short_1" });
  });

  it("retries one new run when the first reply is invalid, and does not treat a reason-only object as nothing-fits", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (!isServResponsesUrl(url)) return new Response("{}", { status: 404 });
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_short_invalid",
            output_text: JSON.stringify({ reason: "The review set was incomplete." }),
          }),
          { status: 200, headers: { "x-openserv-request-id": "run_short_invalid" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "resp_short_retry",
          output: [
            {
              type: "function_call",
              call_id: "call_pick_retry",
              name: "submit_picks",
              arguments: JSON.stringify({
                picks: [{ vin: VIN, why: "Clean asking price under budget." }],
              }),
            },
          ],
        }),
        { status: 200, headers: { "x-openserv-request-id": "run_short_retry" } },
      );
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(calls).toBe(2);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.nothingFits).toBe(false);
    if (out.nothingFits) return;
    expect(out.vins).toEqual([VIN]);
    const serv = out.journal.filter((row) => row.kind === "serv");
    expect(serv).toHaveLength(2);
  });

  it("treats an explicit nothing_fits reply as nothing-fits without a second run", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (!isServResponsesUrl(url)) return new Response("{}", { status: 404 });
      calls += 1;
      return new Response(
        JSON.stringify({
          id: "resp_short_none",
          output_text: JSON.stringify({ nothing_fits: true, reason: "Every car in the review set failed a hard limit." }),
        }),
        { status: 200, headers: { "x-openserv-request-id": "run_short_none" } },
      );
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(calls).toBe(1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.nothingFits).toBe(true);
  });

  it("fails as unfinished, not nothing-fits, when both bounded shortlist runs stay invalid", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (!isServResponsesUrl(url)) return new Response("{}", { status: 404 });
      calls += 1;
      return new Response(
        JSON.stringify({
          id: `resp_short_bad_${calls}`,
          output_text: JSON.stringify({ reason: "unable to complete" }),
        }),
        { status: 200, headers: { "x-openserv-request-id": `run_short_bad_${calls}` } },
      );
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(calls).toBe(2);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toBe("f_shortlist_unfinished");
    expect(out.message).toMatch(/did not name a shortlist or say that nothing fits/i);
  });
});

describe("buildFindShortlistRequest", () => {
  it("sends brief as {facts, limits}, a JSON confirmed_brief, cars and judgments, and the evidence-then-submit format", async () => {
    const { buildFindShortlistRequest } = await import("./shortlist-once");
    const out = buildFindShortlistRequest({
      brief: {
        summary: "A compact SUV for a family near Dallas",
        budget: { maxUsd: 30_000, userQuote: "budget up to $30,000 maximum" },
        zip: "75201",
        radiusMi: 50,
        notes: null,
        limits: {
          excludeTitleBrands: false,
          excludeAccidents: false,
          makes: [],
          milesMax: 59_999,
          yearMin: null,
          yearMax: null,
          radiusWidened: false,
          judged: [],
          minProfitUsd: null,
        },
      },
      transcript: "A reliable compact SUV for my family, budget up to $30,000 maximum, within 50 miles of ZIP 75201, under 60,000 miles.",
      cars: [listing()],
    });
    expect(out.task).toBe("find_shortlist");
    const brief = out.request.brief as { facts: Record<string, unknown>; limits: { milesMax: number } };
    expect(brief.facts.budgetUsd).toBe(30_000);
    expect(brief.facts.zip).toBe("75201");
    expect(brief.facts.radiusMi).toBe(50);
    expect(brief.limits.milesMax).toBe(59_999);
    expect(typeof out.request.confirmed_brief).toBe("string");
    const parsed = JSON.parse(String(out.request.confirmed_brief)) as { facts: { budgetUsd: number; zip: string } };
    expect(parsed.facts.budgetUsd).toBe(30_000);
    expect(parsed.facts.zip).toBe("75201");
    expect(String(out.request.shopper_requirements)).toMatch(/CONFIRMED/);
    expect(String(out.request.shopper_requirements)).toMatch(/30,000|30000/);
    expect(Array.isArray(out.request.cars)).toBe(true);
    expect(Array.isArray(out.request.judgments)).toBe(true);
    expect(out.request.judgments).toEqual([]);
    expect(out.request.cars).toEqual(out.request.inventory);
    expect(out.request.cars).toHaveLength(1);
    expect((out.request.cars as object[])[0]).toMatchObject({
      vin: VIN,
      key: VIN,
      price: 24_500,
      asking_price: 24_500,
      price_usd: 24_500,
    });
    expect(Array.isArray(out.request.check_evidence)).toBe(true);
    expect(out.replyFormat).toMatch(/submit_picks or submit_nothing_fits/);
    expect(out.replyFormat).toMatch(/one batch/);
  });
});


describe("runFindShortlistOnce evidence round", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SERV_GRAPH_F_SHORTLIST_ID = "gr_fshort";
    process.env.SERV_GRAPH_ONLY = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("runs a first-pause evidence batch in parallel, resumes once, then accepts submit_picks", async () => {
    const brief = {
      summary: "A compact SUV for a family near Dallas",
      budget: { maxUsd: 30_000, userQuote: "budget up to $30,000 maximum" },
      zip: "75201",
      radiusMi: 50,
      notes: null,
      limits: {
        excludeTitleBrands: false,
        excludeAccidents: false,
        makes: [],
        milesMax: 59_999,
        yearMin: null,
        yearMax: null,
        radiusWidened: false,
        judged: [],
        minProfitUsd: null,
      },
    };
    const servBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (isServResponsesUrl(url)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        servBodies.push(body);
        if (!body.previous_response_id) {
          const tools = (body.tools as Array<{ name?: string }> | undefined)?.map((row) => row.name) ?? [];
          expect(tools).toEqual(expect.arrayContaining([
            "get_vin_decode",
            "get_recalls_complaints",
            "get_safety_ratings",
            "get_fuel_economy",
            "get_market_comps",
            "submit_picks",
            "submit_nothing_fits",
          ]));
          const run = JSON.parse(String(body.instructions ?? "{}")) as { request?: string };
          const request = JSON.parse(String(run.request ?? "{}")) as { brief?: { facts?: { budgetUsd?: number } } };
          expect(request.brief?.facts?.budgetUsd).toBe(30_000);
          return new Response(
            JSON.stringify({
              id: "resp_short_ev_1",
              output: [
                {
                  type: "function_call",
                  call_id: "call_vin",
                  name: "get_vin_decode",
                  arguments: JSON.stringify({ vins: [VIN] }),
                },
                {
                  type: "function_call",
                  call_id: "call_recalls",
                  name: "get_recalls_complaints",
                  arguments: JSON.stringify({ vins: [VIN] }),
                },
              ],
            }),
            { status: 200, headers: { "x-openserv-request-id": "run_short_ev" } },
          );
        }
        const outputs = body.input as Array<{ call_id?: string; output?: string }>;
        expect(outputs).toHaveLength(2);
        expect(outputs.map((row) => row.call_id).sort()).toEqual(["call_recalls", "call_vin"]);
        expect(outputs.every((row) => typeof row.output === "string" && row.output.length > 0)).toBe(true);
        return new Response(
          JSON.stringify({
            id: "resp_short_ev_2",
            output: [
              {
                type: "function_call",
                call_id: "call_pick_ev",
                name: "submit_picks",
                arguments: JSON.stringify({
                  picks: [{ vin: VIN, why: "Checked public records and still fits the brief." }],
                }),
              },
            ],
          }),
          { status: 200, headers: { "x-openserv-request-id": "run_short_ev" } },
        );
      }
      return new Response(JSON.stringify({ error: "not used" }), { status: 404 });
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(servBodies).toHaveLength(2);
    expect(servBodies[0]?.previous_response_id).toBeUndefined();
    expect(servBodies[1]?.previous_response_id).toBe("resp_short_ev_1");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.nothingFits).toBe(false);
    if (out.nothingFits) return;
    expect(out.vins).toEqual([VIN]);
    const serv = out.journal.filter((row) => row.kind === "serv");
    expect(serv).toHaveLength(2);
    expect(serv[0]).toMatchObject({ graphName: "F_SHORTLIST", callKind: "new", responseId: "resp_short_ev_1" });
    expect(serv[1]).toMatchObject({ graphName: "F_SHORTLIST", callKind: "resume", responseId: "resp_short_ev_2" });
  });
});


describe("F_SHORTLIST v4 request cap and pick validation", () => {
  it("sends all 20 triage picks in one run and does not invent a leftover batch", async () => {
    const { buildFindShortlistRequest } = await import("./shortlist-once");
    const cars = Array.from({ length: 20 }, (_, i) =>
      listing({ vin: `JTMRWRFV0KJ${String(i + 1).padStart(6, "0")}` }),
    );
    const out = buildFindShortlistRequest({
      brief: {
        summary: "Dallas compact SUV",
        budget: { maxUsd: 30_000, userQuote: "$30,000" },
        zip: "75201",
        radiusMi: 50,
        notes: null,
      },
      cars,
    });
    expect(F_SHORTLIST_ITEM_CAP.cap).toBe(20);
    expect(out.request.cars).toHaveLength(20);
    expect(out.request.shortlist_batch).toBeUndefined();
  });

  it("notes leftover cars only when more than 20 triage picks exist", async () => {
    const { buildFindShortlistRequest } = await import("./shortlist-once");
    const cars = Array.from({ length: 21 }, (_, i) =>
      listing({ vin: `JTMRWRFV0KJ${String(i + 1).padStart(6, "0")}` }),
    );
    const out = buildFindShortlistRequest({ brief: null, cars });
    expect(out.request.cars).toHaveLength(20);
    expect(out.request.shortlist_batch).toMatchObject({
      cars_total: 21,
      cars_in_this_run: 20,
      cars_not_in_this_run: 1,
    });
  });

  it("rejects picks that are outside the sent set, over the cap, or missing a reason", () => {
    const allowed = new Set([VIN]);
    expect(validateShortlistPicks([{ vin: VIN, why: "Fits the brief and the price." }], allowed)).toEqual({
      ok: true,
      vins: [VIN],
      reasons: { [VIN]: "Fits the brief and the price." },
    });
    expect(validateShortlistPicks([{ vin: VIN }], allowed).ok).toBe(false);
    expect(validateShortlistPicks([{ vin: "1HGCV1F30LA000001", why: "Other car." }], allowed).ok).toBe(false);
    const six = Array.from({ length: 6 }, (_, i) => ({
      vin: `JTMRWRFV0KJ${String(i + 1).padStart(6, "0")}`,
      why: "Reason.",
    }));
    const sixAllowed = new Set(six.map((row) => row.vin));
    const over = validateShortlistPicks(six, sixAllowed);
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.error).toMatch(new RegExp(`at most ${SHORTLIST_MAX_PICKS}`));
  });
});

describe("runFindShortlistOnce script errors and weak submit validation", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SERV_GRAPH_F_SHORTLIST_ID = "gr_fshort";
    process.env.SERV_GRAPH_ONLY = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("surfaces a script_error on the evidence pause as an unfinished run, not nothing-fits, and does not retry", async () => {
    let calls = 0;
    const warnings: string[] = [];
    const spy = { warn: console.warn, info: console.info };
    console.warn = ((line: unknown) => {
      warnings.push(String(line));
    }) as typeof console.warn;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (!isServResponsesUrl(url)) return new Response("{}", { status: 404 });
      calls += 1;
      return new Response(
        JSON.stringify({
          error: {
            type: "server_error",
            message: 'Script step "request_initial_batch" failed (script_error): checks selected for a nonempty inventory',
          },
          usage: { input_tokens: 12, output_tokens: 3 },
        }),
        { status: 502 },
      );
    };
    try {
      const out = await runFindShortlistOnce({
        reviewVins: [VIN],
        listingsByVin: new Map([[VIN, listing()]]),
        brief: {
          summary: "Dallas compact SUV",
          budget: { maxUsd: 30_000, userQuote: "$30,000" },
          zip: "75201",
          radiusMi: 50,
          notes: null,
        },
        shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
        toolDeps: {
          fetch: fetchImpl,
          autodevKey: "test-autodev",
          autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
        },
        servKey: "test-serv",
        fetchImpl,
        timeoutMs: 5_000,
      });
      expect(calls).toBe(1);
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.error).toBe("f_shortlist_script_error");
      expect(out.message).toMatch(/script failed/i);
      expect(out.message).not.toMatch(/nothing fits|no cars/i);
      expect(warnings.some((line) => line.includes("[serv_graph] shortlist_script_error") && line.includes("request_initial_batch"))).toBe(true);
    } finally {
      console.warn = spy.warn;
      console.info = spy.info;
    }
  });

  it("rejects submit_picks with no reason or a VIN that was not sent, and does not accept it as a shortlist", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (!isServResponsesUrl(url)) return new Response("{}", { status: 404 });
      return new Response(
        JSON.stringify({
          id: "resp_short_bad_picks",
          output: [
            {
              type: "function_call",
              call_id: "call_bad",
              name: "submit_picks",
              arguments: JSON.stringify({ picks: [{ vin: VIN }] }),
            },
          ],
        }),
        { status: 200, headers: { "x-openserv-request-id": "run_short_bad_picks" } },
      );
    };
    const out = await runFindShortlistOnce({
      reviewVins: [VIN],
      listingsByVin: new Map([[VIN, listing()]]),
      brief: null,
      shopperFacts: { budgetUsd: 26_000, zip: "33101", radiusMi: 50 },
      toolDeps: {
        fetch: fetchImpl,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter() },
      },
      servKey: "test-serv",
      fetchImpl,
      timeoutMs: 5_000,
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toBe("f_shortlist_unfinished");
  });
});
