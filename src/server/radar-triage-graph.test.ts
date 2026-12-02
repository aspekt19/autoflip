import { describe, expect, it, vi } from "vitest";
import { buildRadarTriageInput, readRadarTriage, triageRadarRows, TRIAGE_GRAPH_MAX_ROWS } from "./radar-triage-graph";
import { SEARCH_TRIAGE_CHUNK_ROWS } from "@/server/serv/search-triage-graph";
import type { AlertNumbers } from "@/domain/radar-watch";

const numbers = (gap: number) =>
  ({
    priceUsd: 10_000,
    fairValueUsd: 11_000,
    priceLabel: "good",
    medianUsd: 11_000,
    lowUsd: 9_000,
    highUsd: 12_000,
    gapUsd: gap,
    miles: 50_000,
    expectedMiles: 60_000,
    sampleSize: 8,
  }) as unknown as AlertNumbers;
const row = (vin: string, gap: number, distanceMiles: number | null = 12) => ({
  listing: { vin, year: 2018, make: "Honda", model: "Civic", priceUsd: 10_000, distanceMiles },
  numbers: numbers(gap),
  why: "facts",
  priceDropFrom: null,
});

describe("Radar triage graph (D_TRIAGE)", () => {
  const rows = [row("VIN1", 500), row("VIN2", 2_000), row("VIN3", 100)];

  it("keeps the graph's order (not the price gap), drops unknown ids and duplicates, and applies the cost cap", () => {
    const out = readRadarTriage(
      '{"picks":[{"id":"vin3","reason":"low miles"},{"id":"NOPE"},{"id":"VIN3"},{"id":"VIN1"},{"id":"VIN2"}],"note":"rest are priced high"}',
      rows,
      2,
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.ranked.map((r) => r.listing.vin)).toEqual(["VIN3", "VIN1"]);
    expect(out.dropped).toEqual(["NOPE"]);
    expect(out.reasons.get("VIN3")).toBe("low miles");
    expect(out.note).toBe("rest are priced high");
  });

  it("still reads the older review/key reply and an empty list means no review", () => {
    expect(readRadarTriage('{"review":[{"key":"VIN2","reason":"gap"}]}', rows, 3)).toMatchObject({
      ok: true,
    });
    const legacy = readRadarTriage('{"review":[{"key":"VIN2","reason":"gap"}]}', rows, 3);
    expect(legacy.ok && legacy.ranked.map((r) => r.listing.vin)).toEqual(["VIN2"]);
    expect(readRadarTriage('{"picks":[]}', rows, 3)).toMatchObject({ ok: true, ranked: [] });
    expect(readRadarTriage("VIN1 looks good", rows, 3).ok).toBe(false);
  });

  it("sends shared triage keys (cars[].id, brief, confirmed_brief, capacity) and comps as data", async () => {
    const watch = { make: "Honda", zip: "85004", radiusMiles: 50, priceMax: 15_000 };
    const comps = {
      similar_listings_in_this_check: 3,
      same_model_comps_added: 6,
      groups: [{ label: "2016-2020 Honda Civic", compsFound: 6, source: "autodev" }],
      note: "Same-model comps were added to the fair-value pool.",
    };
    const input = buildRadarTriageInput({ watch, mode: "personal", rows, maxPicks: 3, comps });
    expect(input.task).toBe("radar_triage");
    const request = JSON.parse(input.request) as {
      brief: unknown;
      confirmed_brief: string;
      mode: string;
      watch: unknown;
      cars: Array<{ id: string; asking_price_usd: number; fair_value_usd: number; similar_count: number; facts_note: string }>;
      capacity: number;
      cars_total: number;
      available_checks: unknown[];
      comps: typeof comps;
      zip: string | null;
      radius_miles: number | null;
      listings?: unknown;
      inventory?: unknown;
    };
    expect(request.cars.map((c) => c.id)).toEqual(["VIN1", "VIN2", "VIN3"]);
    expect(request.brief).toEqual(watch);
    expect(request.watch).toEqual(watch);
    expect(typeof request.confirmed_brief).toBe("string");
    expect(request.confirmed_brief).toContain("85004");
    expect(request.mode).toBe("personal");
    expect(request.capacity).toBe(3);
    expect(request.cars_total).toBe(3);
    expect(request.available_checks).toEqual([]);
    expect(request.listings).toBeUndefined();
    expect(request.inventory).toBeUndefined();
    expect(request.zip).toBe("85004");
    expect(request.radius_miles).toBe(50);
    expect(request.cars[0]).toMatchObject({
      id: "VIN1",
      asking_price_usd: 10_000,
      fair_value_usd: 11_000,
      similar_count: 8,
      facts_note: "facts",
      distance: 12,
      distance_mi: 12,
    });
    expect(request.comps).toEqual(comps);
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "r",
            output: [{ type: "message", content: [{ type: "output_text", text: '{"picks":[{"id":"VIN2"}]}' }] }],
          }),
          { status: 200 },
        ),
    );
    const out = await triageRadarRows({
      graphId: "gr_t",
      watch: {},
      mode: "flip",
      rows,
      maxPicks: 3,
      deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch },
    });
    expect(out.ok && out.ranked.map((r) => r.listing.vin)).toEqual(["VIN2"]);
  });

  it("does not split a 20-car check; splits only above the shared request-size budget and states the batch", async () => {
    expect(TRIAGE_GRAPH_MAX_ROWS).toBe(SEARCH_TRIAGE_CHUNK_ROWS);
    const twenty = Array.from({ length: 20 }, (_, i) => row(`VIN${String(i + 1).padStart(2, "0")}`, i));
    const sent: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const request = JSON.parse(JSON.parse(body.instructions).request) as {
        cars: Array<{ id: string }>;
        triage_batch?: unknown;
      };
      sent.push(request);
      const pick = request.cars[request.cars.length - 1]!.id;
      return new Response(
        JSON.stringify({
          id: `r${sent.length}`,
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: JSON.stringify({ picks: [{ id: pick, reason: "keep" }] }) }],
            },
          ],
        }),
        { status: 200 },
      );
    });
    const small = await triageRadarRows({
      graphId: "gr_t",
      watch: {},
      mode: "personal",
      rows: twenty,
      maxPicks: 3,
      deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch },
    });
    expect(sent).toHaveLength(1);
    expect((sent[0] as { cars: unknown[] }).cars).toHaveLength(20);
    expect((sent[0] as { triage_batch?: unknown }).triage_batch).toBeUndefined();
    expect(small.ok && small.ranked.map((r) => r.listing.vin)).toEqual(["VIN20"]);

    sent.length = 0;
    const many = Array.from({ length: SEARCH_TRIAGE_CHUNK_ROWS + 5 }, (_, i) => row(`VIN${String(i + 1).padStart(3, "0")}`, i));
    const out = await triageRadarRows({
      graphId: "gr_t",
      watch: {},
      mode: "personal",
      rows: many,
      maxPicks: 3,
      deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch },
    });
    expect(sent.length).toBe(2);
    expect((sent[0] as { cars: unknown[] }).cars).toHaveLength(SEARCH_TRIAGE_CHUNK_ROWS);
    expect((sent[1] as { triage_batch: { final_batch: boolean; carried_from_earlier_batches: string[] } }).triage_batch).toMatchObject({
      final_batch: true,
      carried_from_earlier_batches: [`VIN${String(SEARCH_TRIAGE_CHUNK_ROWS).padStart(3, "0")}`],
    });
    const lastId = `VIN${String(SEARCH_TRIAGE_CHUNK_ROWS + 5).padStart(3, "0")}`;
    expect(out.ok && out.ranked.map((r) => r.listing.vin)).toEqual([lastId]);
  });
});
