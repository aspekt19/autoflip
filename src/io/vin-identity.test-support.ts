/** Test doubles for the VIN identity resolver. Not imported by production code. */
import vpicFixture from "@/server/resale-agent/fixtures/vpic-decodes.json";
import { identityFromVpicRow, normalizeVinKey, type VehicleIdentity } from "@/domain/vehicle-identity";
import type { Listing } from "@/domain/types";
import type { VinIdentityResolver } from "./vin-identity";

type VpicRow = Record<string, unknown> & { VIN: string };
const FIXTURE_ROWS = new Map<string, VpicRow>(
  (vpicFixture as { results: VpicRow[] }).results.map((row) => [normalizeVinKey(row.VIN), row] as const),
);

/** Real vPIC decode (captured from the live API) for a VIN in the prod fixtures. */
export function fixtureIdentity(vin: string): VehicleIdentity | null {
  const row = FIXTURE_ROWS.get(normalizeVinKey(vin));
  return row ? identityFromVpicRow(row) : null;
}

export function fixtureVpicRow(vin: string): VpicRow | undefined {
  return FIXTURE_ROWS.get(normalizeVinKey(vin));
}

/** A `fetch` that answers vPIC DecodeVINValuesBatch POSTs from the fixture and counts them. Others get 404. */
export function fixtureVpicFetch(extra?: Record<string, VpicRow>): { fetch: typeof fetch; posts: Array<{ vins: string[] }> } {
  const posts: Array<{ vins: string[] }> = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).includes("DecodeVINValuesBatch")) return new Response("not found", { status: 404 });
    const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
    posts.push({ vins });
    const results = vins.map((vin) => extra?.[vin] ?? FIXTURE_ROWS.get(normalizeVinKey(vin)) ?? { VIN: vin, Make: "", Model: "", ErrorCode: "7" });
    return new Response(JSON.stringify({ Count: results.length, Results: results }), { status: 200 });
  }) as typeof fetch;
  return { fetch: impl, posts };
}

/**
 * Resolver double for synthetic-VIN unit tests: each VIN "decodes" to the make and model the test's own
 * listing names (the stand-in for what the real decoder would say), unless `table` says otherwise.
 * `table[vin] = null` models an undecodable VIN.
 */
export function decoderDouble(
  listings: Iterable<Pick<Listing, "vin" | "make" | "model" | "year">> = [],
  table: Record<string, VehicleIdentity | null> = {},
): VinIdentityResolver & { resolved: string[] } {
  const known = new Map<string, VehicleIdentity>();
  for (const l of listings) {
    known.set(normalizeVinKey(l.vin), { make: l.make, model: l.model, year: l.year, series: null, trim: null, bodyClass: null });
  }
  const resolved: string[] = [];
  return {
    resolved,
    async resolve(vins) {
      const out = new Map<string, VehicleIdentity | null>();
      for (const raw of vins) {
        const vin = normalizeVinKey(raw);
        if (!vin) continue;
        resolved.push(vin);
        out.set(vin, vin in table ? table[vin]! : (fixtureIdentity(vin) ?? known.get(vin) ?? null));
      }
      return out;
    },
    stats: () => ({ requested: resolved.length, cached: 0, decoded: resolved.length, batches: 0, unknown: 0, failed: 0 }),
  };
}

/**
 * Wrap a test `fetch` so vPIC batch POSTs are answered from `vehicles` (what the real decoder would say for
 * each synthetic VIN in that test) and everything else goes to `inner`.
 */
export function withVpic(
  inner: typeof fetch,
  vehicles: Iterable<{ vin: string; make: string; model: string; year?: number }>,
): typeof fetch {
  const rows = new Map<string, VpicRow>();
  for (const v of vehicles) {
    rows.set(normalizeVinKey(v.vin), { VIN: normalizeVinKey(v.vin), ModelYear: String(v.year ?? ""), Make: v.make.toUpperCase(), Model: v.model, ErrorCode: "0" });
  }
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).includes("DecodeVINValuesBatch")) return inner(url, init);
    const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
    const results = vins.map((vin) => rows.get(normalizeVinKey(vin)) ?? FIXTURE_ROWS.get(normalizeVinKey(vin)) ?? { VIN: vin, Make: "", Model: "", ErrorCode: "7" });
    return new Response(JSON.stringify({ Count: results.length, Results: results }), { status: 200 });
  }) as typeof fetch;
}
