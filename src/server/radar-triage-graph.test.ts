import { describe, expect, it, vi } from "vitest";
import { buildRadarTriageInput, readRadarTriage, triageRadarRows } from "./radar-triage-graph";
import type { AlertNumbers } from "@/domain/radar-watch";

const numbers = (gap: number) => ({ priceUsd: 10_000, fairValueUsd: 11_000, priceLabel: "good", medianUsd: 11_000, lowUsd: 9_000, highUsd: 12_000, gapUsd: gap, miles: 50_000, expectedMiles: 60_000 }) as unknown as AlertNumbers;
const row = (vin: string, gap: number) => ({ listing: { vin, year: 2018, make: "Honda", model: "Civic", priceUsd: 10_000 }, numbers: numbers(gap), why: "facts", priceDropFrom: null });

describe("Radar triage graph (D_TRIAGE)", () => {
  const rows = [row("VIN1", 500), row("VIN2", 2_000), row("VIN3", 100)];

  it("keeps the graph's order (not the price gap), drops unknown keys and duplicates, and applies the cost cap", () => {
    const out = readRadarTriage(
      '{"review":[{"key":"vin3","reason":"low miles"},{"key":"NOPE"},{"key":"VIN3"},{"key":"VIN1"},{"key":"VIN2"}],"note":"rest are priced high"}',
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

  it("an empty list means no review, and non-JSON is a failure", () => {
    expect(readRadarTriage('{"review":[]}', rows, 3)).toMatchObject({ ok: true, ranked: [] });
    expect(readRadarTriage("VIN1 looks good", rows, 3).ok).toBe(false);
  });

  it("sends facts only (no code ranking) in the task-style input", async () => {
    const watch = { make: "Honda", zip: "85004", radiusMiles: 50, priceMax: 15_000 };
    const input = buildRadarTriageInput({ watch, mode: "personal", rows, maxPicks: 3 });
    expect(input.task).toBe("radar_triage");
    const request = JSON.parse(input.request) as {
      mode: string;
      watch_mode: string;
      watch: unknown;
      preferences: unknown;
      criteria: unknown;
      cars: Array<{ key: string; asking_price: number; asking_price_usd: number; fair_value: number; note: string }>;
      listings: unknown;
      inventory: unknown;
      check_evidence: Array<{ id: string }>;
    };
    expect(request.cars.map((c) => c.key)).toEqual(["VIN1", "VIN2", "VIN3"]);
    expect(request.mode).toBe("personal");
    expect(request.watch_mode).toBe("personal");
    expect(request.watch).toEqual(watch);
    expect(request.preferences).toEqual(watch);
    expect(request.criteria).toEqual(watch);
    expect(request.listings).toEqual(request.cars);
    expect(request.inventory).toEqual(request.cars);
    expect(request.cars[0]).toMatchObject({ asking_price: 10_000, asking_price_usd: 10_000, fair_value: 11_000, note: "facts" });
    expect(request.check_evidence.map((row) => row.id)).toEqual(["facts:VIN1", "facts:VIN2", "facts:VIN3"]);
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "r", output: [{ type: "message", content: [{ type: "output_text", text: '{"review":[{"key":"VIN2"}]}' }] }] }), { status: 200 }),
    );
    const out = await triageRadarRows({ graphId: "gr_t", watch: {}, mode: "flip", rows, maxPicks: 3, deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch } });
    expect(out.ok && out.ranked.map((r) => r.listing.vin)).toEqual(["VIN2"]);
  });

  it("splits a field larger than the 50-step cap in arrival order and carries the graph's review list", async () => {
    const many = Array.from({ length: 20 }, (_, i) => row(`VIN${String(i + 1).padStart(2, "0")}`, i));
    const sent: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const request = JSON.parse(JSON.parse(body.instructions).request) as { cars: Array<{ key: string }>; triage_batch: { final_batch: boolean; carried_from_earlier_batches: string[] } };
      sent.push(request);
      const pick = request.cars[request.cars.length - 1]!.key;
      return new Response(JSON.stringify({ id: `r${sent.length}`, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ review: [{ key: pick, reason: "keep" }] }) }] }] }), { status: 200 });
    });
    const out = await triageRadarRows({ graphId: "gr_t", watch: {}, mode: "personal", rows: many, maxPicks: 3, deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch } });
    expect(sent.length).toBe(2);
    expect((sent[0] as { cars: unknown[] }).cars).toHaveLength(12);
    expect((sent[1] as { triage_batch: { final_batch: boolean; carried_from_earlier_batches: string[] } }).triage_batch).toMatchObject({
      final_batch: true,
      carried_from_earlier_batches: ["VIN12"],
    });
    expect(out.ok && out.ranked.map((r) => r.listing.vin)).toEqual(["VIN20"]);
  });
});
