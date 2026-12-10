import { describe, expect, it, vi } from "vitest";
import { TtlCache } from "./cache";
import { MemoryCounter } from "./quota";
import {
  AUTODEV_DEFAULT_TIMEOUT_MS,
  autodevSearch,
  type AutodevDeps,
} from "./autodev";

function deps(over: Partial<AutodevDeps> & Pick<AutodevDeps, "fetch">): AutodevDeps {
  return {
    cache: new TtlCache<unknown>(),
    counter: new MemoryCounter(),
    apiKey: "test-key",
    now: new Date("2026-11-12T00:00:00Z"),
    retryBaseMs: 1,
    sleep: async () => undefined,
    ...over,
  };
}

describe("autodev I/O reliability", () => {
  it("defaults to a generous timeout (not a short 12s cut)", () => {
    expect(AUTODEV_DEFAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(45_000);
    expect(AUTODEV_DEFAULT_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
  });

  it("retries transient 503 then succeeds, reserving quota once per real attempt", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls < 3) return new Response("busy", { status: 503 });
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const counter = new MemoryCounter();
    const result = await autodevSearch(
      { make: "Toyota", model: "Camry" },
      deps({ fetch: fetchImpl, counter, maxAttempts: 3 }),
    );
    expect(result.ok).toBe(true);
    expect(calls).toBe(3);
    expect(counter.get("2026-11")).toBe(3);
  });

  it("retries timeout then surfaces cause=timeout with status 0", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      throw err;
    };
    const result = await autodevSearch(
      { make: "Honda" },
      deps({ fetch: fetchImpl, maxAttempts: 2 }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("upstream");
    if (result.error !== "upstream") return;
    expect(result.status).toBe(0);
    expect(result.cause).toBe("timeout");
    expect(result.attempts).toBe(2);
    expect(result.message).toMatch(/timed out/i);
    expect(calls).toBe(2);
  });

  it("does not retry permanent 400; passes real HTTP status", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("bad", { status: 400 });
    };
    const result = await autodevSearch({ make: "Ford" }, deps({ fetch: fetchImpl, maxAttempts: 3 }));
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "upstream") return;
    expect(result.status).toBe(400);
    expect(result.cause).toBe("http_error");
    expect(result.message).toMatch(/HTTP 400/);
  });

  it("does not retry 429 (the provider's monthly-quota refusal) and reports status 429", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("slow down", { status: 429 });
    };
    const result = await autodevSearch(
      { make: "Mazda" },
      deps({ fetch: fetchImpl, maxAttempts: 2 }),
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "upstream") return;
    expect(result.status).toBe(429);
    expect(result.cause).toBe("http_error");
    expect(result.message).toMatch(/429/);
    expect(calls).toBe(1);
  });

  it("does not retry past the monthly stop: retries reserve quota, and a refused reservation ends the lookup", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("busy", { status: 503 });
    };
    let reserved = 0;
    const result = await autodevSearch(
      { make: "Mazda" },
      deps({
        fetch: fetchImpl,
        maxAttempts: 3,
        reserve: async () => {
          reserved += 1;
          return reserved === 1 ? { ok: true, used: 899, limit: 900 } : { ok: false, used: 900, limit: 900, message: "cap" };
        },
      }),
    );
    expect(calls).toBe(1);
    expect(reserved).toBe(2);
    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "upstream") return;
    expect(result.status).toBe(503);
  });

  it("does not retry when the caller AbortSignal is already aborted", async () => {
    const caller = new AbortController();
    caller.abort();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    };
    const result = await autodevSearch(
      { make: "Kia" },
      deps({ fetch: fetchImpl, signal: caller.signal, maxAttempts: 3 }),
    );
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "upstream") return;
    expect(result.cause).toBe("aborted");
  });
});

describe("autodev backoff helper wiring", () => {
  it("sleeps between retries with increasing delays", async () => {
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = async () => new Response("nope", { status: 502 });
    await autodevSearch(
      { make: "Subaru" },
      deps({
        fetch: fetchImpl,
        maxAttempts: 3,
        retryBaseMs: 10,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    );
    expect(sleeps).toEqual([10, 20]);
  });
});

// Keep vi import used when assertions evolve.
void vi;

describe("autodevSearch placeholder prices", () => {
  const row = (vin: string, price: number | null, year = 2022) => ({
    vin,
    vehicle: { year, make: "Dodge", model: "Charger" },
    retailListing: { price, miles: 30_000 },
  });

  it("leaves $1 and $220 asks out of the pool and keeps real and unpriced rows", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            row("2C3CDXBG5LH000001", 1, 2020),
            row("4S3BWAN67P3000002", 220, 2023),
            row("2C3CDXBG5LH000003", 21_500, 2022),
            row("2C3CDXBG5LH000004", null, 2022),
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const result = await autodevSearch({ make: "Dodge" }, deps({ fetch: fetchImpl }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.map((l) => [l.vin, l.priceUsd])).toEqual([
      ["2C3CDXBG5LH000003", 21_500],
      ["2C3CDXBG5LH000004", null],
    ]);
  });
});
