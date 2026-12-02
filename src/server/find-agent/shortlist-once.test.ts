import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TtlCache } from "@/io/cache";
import { MemoryCounter } from "@/io/quota";
import type { Listing } from "@/domain/types";
import { isServResponsesUrl } from "@/server/serv/agent-chat-turn";
import { runFindShortlistOnce } from "./shortlist-once";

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
  it("sends the cars and judgments arrays, a string confirmed_brief, and the submit-only reply format", async () => {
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
    expect(typeof out.request.confirmed_brief).toBe("string");
    expect(out.request.confirmed_brief).toMatch(/CONFIRMED/);
    expect(out.request.confirmed_brief).toMatch(/30,000|30000/);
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
    expect(out.replyFormat).not.toMatch(/shortlist/);
  });
});
