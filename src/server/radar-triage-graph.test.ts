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
    const input = buildRadarTriageInput({ watch: { make: "Honda" }, mode: "personal", rows, maxPicks: 3 });
    expect(input.task).toBe("radar_triage");
    expect(JSON.parse(input.request).cars.map((c: { key: string }) => c.key)).toEqual(["VIN1", "VIN2", "VIN3"]);
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "r", output: [{ type: "message", content: [{ type: "output_text", text: '{"review":[{"key":"VIN2"}]}' }] }] }), { status: 200 }),
    );
    const out = await triageRadarRows({ graphId: "gr_t", watch: {}, mode: "flip", rows, maxPicks: 3, deps: { apiKey: "k", fetch: fetchImpl as unknown as typeof fetch } });
    expect(out.ok && out.ranked.map((r) => r.listing.vin)).toEqual(["VIN2"]);
  });
});
