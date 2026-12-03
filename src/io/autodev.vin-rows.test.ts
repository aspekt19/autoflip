import { describe, expect, it } from "vitest";
import { TtlCache } from "./cache";
import { MemoryCounter } from "./quota";
import { autodevRowsForVin, type AutodevDeps } from "./autodev";
import { currentListingForVin } from "@/domain/current-listing";

const VIN = "7FARW1H55ME014306";

function row(price: number, vdp: string, extra: Record<string, unknown> = {}, vin = VIN) {
  return {
    vin,
    vehicle: { vin, year: 2021, make: "Honda", model: "CR-V", trim: "EX" },
    retailListing: { price, miles: 84005, dealer: "AutoNation Honda Thornton Road", vdp, zip: "30122", city: "Lithia Springs", state: "GA", used: true },
    ...extra,
  };
}

function deps(answer: (url: string) => { status: number; body: unknown }, urls: string[]): AutodevDeps {
  return {
    cache: new TtlCache<unknown>(),
    counter: new MemoryCounter(),
    apiKey: "test-key",
    identity: null,
    retryBaseMs: 1,
    maxAttempts: 1,
    sleep: async () => undefined,
    fetch: (async (url: string) => {
      urls.push(String(url));
      const r = answer(String(url));
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch,
  };
}

describe("every current feed row for a VIN (live Check 3 Dec: $20,651 by VIN, $19,453 on the search row)", () => {
  it("merges the by-VIN row with the model-search rows of the same VIN and the lowest current ask wins", async () => {
    const urls: string[] = [];
    const d = deps((url) => {
      if (url.includes("vehicle.model=CR-V")) return { status: 200, body: { data: [row(19_453, "https://shelbyhonda.com/a"), row(20_651, "https://www.autonation.com/b"), row(5_000, "https://x/y", {}, "1HGCM82633A004352")] } };
      return { status: 200, body: { data: row(20_651, "https://www.autonation.com/b") } };
    }, urls);
    const result = await autodevRowsForVin(VIN, d);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.map((l) => l.priceUsd).sort()).toEqual([19_453, 20_651]);
    expect(currentListingForVin(result.listings)?.priceUsd).toBe(19_453);
    expect(urls.some((u) => u.endsWith(`/listings/${VIN}`))).toBe(true);
    expect(urls.some((u) => u.includes("?vin="))).toBe(false);
  });

  it("when the by-VIN reads fail to show the cheaper row, the model search near the dealer has it (what Find reads)", async () => {
    const urls: string[] = [];
    const d = deps((url) => {
      if (url.includes("vehicle.model=CR-V")) return { status: 200, body: { data: [row(19_453, "https://shelbyhonda.com/a"), row(21_000, "https://other/z", {}, "5J6RW2H55MA000001")] } };
      return { status: 200, body: { data: row(20_651, "https://www.autonation.com/b") } };
    }, urls);
    const result = await autodevRowsForVin(VIN, d);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(currentListingForVin(result.listings)?.priceUsd).toBe(19_453);
    const search = urls.find((u) => u.includes("vehicle.model=CR-V"))!;
    expect(search).toMatch(/vehicle\.year=2021/);
    expect(search).toMatch(/zip=30122/);
  });

  it("never reads the 6-hour cache: a repeat asks the feed again", async () => {
    const urls: string[] = [];
    const d = deps(() => ({ status: 200, body: { data: row(20_651, "https://www.autonation.com/b") } }), urls);
    await autodevRowsForVin(VIN, d);
    await autodevRowsForVin(VIN, d);
    expect(urls.length).toBe(4); // by-VIN and the model search, twice
  });

  it("a failing model search still answers from the by-VIN row; both failing reports the by-VIN failure", async () => {
    const onlyByVin = await autodevRowsForVin(VIN, deps((u) => (u.includes("vehicle.model=") ? { status: 400, body: {} } : { status: 200, body: { data: row(20_651, "https://a/b") } }), []));
    expect(onlyByVin.ok && onlyByVin.listings.length).toBe(1);
    const none = await autodevRowsForVin(VIN, deps(() => ({ status: 404, body: {} }), []));
    expect(none.ok).toBe(false);
    if (!none.ok && none.error === "upstream") expect(none.status).toBe(404);
  });

  it("a stored row of a listing that left the market never beats a row still listed", () => {
    const gone = { priceUsd: 18_000, vdp: "a", dealer: "d", removedAt: "2026-11-20T00:00:00Z" };
    const live = { priceUsd: 20_651, vdp: "b", dealer: "d", removedAt: null };
    expect(currentListingForVin([gone, live])).toBe(live);
    expect(currentListingForVin([gone])).toBe(gone);
  });
});
