import { describe, expect, it } from "vitest";
import { TtlCache } from "./cache";
import { MemoryCounter } from "./quota";
import { PROVIDER_PAGE_ROWS, SEARCH_MAX_PROVIDER_CALLS, autodevSearchCoverage, splitMakes, type AutodevDeps } from "./autodev";

/** Round 9 on prod: one "Honda,Toyota,Hyundai,Kia" search got 20 rows per sort, round 8's per-make searches 4×. */
function row(make: string, n: number, price: number) {
  const code = make.toUpperCase().replace(/[^A-HJ-NPR-Z]/g, "").padEnd(3, "X").slice(0, 3);
  const vin = `${code}${String(n).padStart(14, "0")}`;
  return {
    vin,
    vehicle: { make, model: "Compact", year: 2016, bodyStyle: "SUV", vin },
    retailListing: { price, miles: 30_000, used: true, city: "Atlanta", state: "GA", zip: "30303", dealer: "D" },
    location: [-84.39, 33.75],
  };
}

/** A provider with `perMake` cars per make inside the budget, paged 20 at a time, plus a few just above it. */
function provider(perMake: Record<string, number>, calls: string[]) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/listings")) return new Response("{}", { status: 404 });
    calls.push(String(input));
    const makes = (url.searchParams.get("vehicle.make") ?? Object.keys(perMake).join(",")).split(",");
    const [lo, hi] = (url.searchParams.get("retailListing.price") ?? "1-99999").split("-").map(Number);
    const comps = lo! > 1000;
    const all = makes.flatMap((make) =>
      comps
        ? [1, 2, 3].map((i) => row(make, 9000 + i, hi! - i))
        : Array.from({ length: perMake[make] ?? 0 }, (_, i) => row(make, i + 1, 10_000 + i)),
    );
    const page = Number(url.searchParams.get("page") ?? "1");
    const data = all.slice((page - 1) * PROVIDER_PAGE_ROWS, page * PROVIDER_PAGE_ROWS);
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch;
}

const deps = (fetchImpl: typeof fetch): AutodevDeps =>
  ({ fetch: fetchImpl, apiKey: "t", cache: new TtlCache<unknown>(), counter: new MemoryCounter(), maxAttempts: 1 }) as AutodevDeps;

describe("search coverage does not depend on how the agent phrased the makes", () => {
  it("splits a list of makes on separators only", () => {
    expect(splitMakes("Honda,Toyota, Hyundai or Kia")).toEqual(["Honda", "Toyota", "Hyundai", "Kia"]);
    expect(splitMakes("Land Rover")).toEqual(["Land Rover"]);
    expect(splitMakes("honda,Honda")).toEqual(["honda"]);
    expect(splitMakes(undefined)).toEqual([]);
  });

  it("one multi-make search reads every make and pages while pages are full, like one search per make", async () => {
    const calls: string[] = [];
    const counts = { Honda: 30, Toyota: 45, Hyundai: 12, Kia: 25 };
    const query = { make: "Honda,Toyota,Hyundai,Kia", priceRange: "1-18000", used: true, zip: "30303", distanceMiles: 40 };
    const multi = await autodevSearchCoverage(query, deps(provider(counts, calls)), { compPriceRange: "18001-18900" });
    expect(multi.ok).toBe(true);
    if (!multi.ok) return;
    const inventory = multi.listings.filter((l) => (l.priceUsd ?? 0) <= 18_000);
    expect(inventory).toHaveLength(30 + 45 + 12 + 25);
    // Each make is its own provider request; no request mixes makes.
    expect(calls.every((u) => !(new URL(u).searchParams.get("vehicle.make") ?? "").includes(","))).toBe(true);
    // The band above the budget is read separately and comes after every inventory row.
    const firstComp = multi.listings.findIndex((l) => (l.priceUsd ?? 0) > 18_000);
    expect(firstComp).toBe(inventory.length);
    expect(multi.coverage?.compRows).toBe(12);
    expect(multi.coverage?.pageLimitHit).toBe(false);
    expect(multi.coverage!.providerCalls).toBeLessThanOrEqual(SEARCH_MAX_PROVIDER_CALLS);

    const perMakeRows = new Set<string>();
    for (const make of Object.keys(counts)) {
      const one = await autodevSearchCoverage({ ...query, make }, deps(provider(counts, [])), {});
      if (one.ok) for (const l of one.listings) perMakeRows.add(l.vin!);
    }
    expect(new Set(inventory.map((l) => l.vin))).toEqual(perMakeRows);
  });

  it("stops at the call cap and says the page limit was hit", async () => {
    const calls: string[] = [];
    const out = await autodevSearchCoverage(
      { make: "Honda,Toyota", priceRange: "1-18000", used: true },
      deps(provider({ Honda: 200, Toyota: 200 }, calls)),
      { maxCalls: 6 },
    );
    expect(out.ok).toBe(true);
    expect(calls).toHaveLength(6);
    expect(out.coverage?.pageLimitHit).toBe(true);
    expect(out.coverage?.slices.some((s) => s.stoppedBy === "page_cap" || s.stoppedBy === "call_cap")).toBe(true);
  });

  it("stops a slice when the provider ignores the page and repeats the same rows", async () => {
    const calls: string[] = [];
    const same = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ data: Array.from({ length: 20 }, (_, i) => row("Kia", i + 1, 12_000)) }), { status: 200 });
    }) as typeof fetch;
    const out = await autodevSearchCoverage({ make: "Kia", priceRange: "1-18000" }, deps(same), {});
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.listings).toHaveLength(20);
    expect(out.coverage?.slices.every((s) => s.stoppedBy === "no_new_rows" || s.stoppedBy === "short_page")).toBe(true);
  });

  it("starts no provider call when the request has no time left for it", async () => {
    const calls: string[] = [];
    let left = 2;
    const out = await autodevSearchCoverage(
      { make: "Honda,Toyota", priceRange: "1-18000" },
      deps(provider({ Honda: 100, Toyota: 100 }, calls)),
      { mayStart: () => left-- > 0 },
    );
    expect(calls).toHaveLength(2);
    expect(out.ok).toBe(true);
    expect(out.coverage?.slices.some((s) => s.stoppedBy === "time")).toBe(true);
    expect(out.coverage?.pageLimitHit).toBe(true);
  });
});
