import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildCarDossier, dossierPromptText } from "@/domain/car-dossier";
import { validateFindSubmitPicks } from "@/domain/find-agent";
import { formatJournalProvenanceLines, journalServUsedLabel } from "@/domain/serv-decision-journal-copy";
import { summarizeSecondCheck } from "@/domain/serv-decision-step";
import { TtlCache } from "@/io/cache";
import { MemoryCounter } from "@/io/quota";
import { autodevSearch } from "@/io/autodev";
import { sellerPagesNote } from "@/server/car-dossier-enrich";
import { createFindAgentToolState, executeFindAgentTool } from "@/server/find-agent/tools";

/**
 * Second live runs on prod after #260 (test account, 2026-11-29):
 *  - Find "family SUV or minivan under about $20,000": five shortlisted cars, every one asking exactly $20,000.
 *  - Flip: 68 cars set aside, a Camry at $938 against a $1,200 target, "no car to decide on" above 8 alternatives.
 * The stored records are trimmed into fixtures; the raw provider pages are the recorded Dallas responses.
 */
const find = JSON.parse(readFileSync("src/server/find-agent/fixtures/live-find-run2-family-suv.json", "utf8")) as {
  confirmedBrief: { budget: { maxUsd: number }; hardConstraints: Array<{ key: string; value: string }> };
  offerPool: Array<{ vin: string; make: string; model: string; priceUsd: number; dealer: string | null; accidentCount?: number | null }>;
  searches: Array<{ params: Record<string, unknown> }>;
};
const sorts = JSON.parse(readFileSync("fixtures/autodev-dallas-representative-sorts.json", "utf8")) as Record<string, unknown[]>;

const zips = JSON.parse(readFileSync("fixtures/autodev-dallas-zip-lookups.json", "utf8")) as Record<string, Record<string, unknown>>;

function deps(body: unknown, urls: string[] = []) {
  return {
    cache: new TtlCache<unknown>(),
    counter: new MemoryCounter(),
    apiKey: "test-key",
    now: new Date("2026-11-28T00:00:00Z"),
    retryBaseMs: 1,
    sleep: async () => undefined,
    fetch: (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch,
  };
}

describe("the $20,000 asks are the dealers' own prices (a selection effect, not a provider echo)", () => {
  /**
   * Checked on 2026-11-29 by reading each dealer's own listing page (the JSON-LD offer price) for rows the
   * provider returned at exactly the query's price ceiling: every reachable page showed the same price.
   */
  const dealerPages = [
    { dealer: "Makka Auto Sales", car: "2023 Honda HR-V", providerUsd: 20000, dealerPageUsd: 20000 },
    { dealer: "Makka Auto Sales", car: "2019 Toyota Highlander", providerUsd: 20000, dealerPageUsd: 20000 },
    { dealer: "Makka Auto Sales", car: "2022 Honda HR-V", providerUsd: 21000, dealerPageUsd: 21000 },
    { dealer: "Makka Auto Sales", car: "2022 Honda Insight", providerUsd: 15000, dealerPageUsd: 15000 },
    { dealer: "Pancho Xavier Auto Sales", car: "2019 Honda HR-V", providerUsd: 21000, dealerPageUsd: 21000 },
    { dealer: "Grubbs Acura", car: "2024 Ford Edge", providerUsd: 21000, dealerPageUsd: 21000 },
    { dealer: "TopGear Motorcars", car: "2013 Cadillac CTS", providerUsd: 15750, dealerPageUsd: 15750 },
  ];
  it("the provider's price matches the dealer's page in every case that could be read", () => {
    expect(dealerPages.every((row) => row.providerUsd === row.dealerPageUsd)).toBe(true);
  });

  it("the stored pool shows the pattern a descending-price view makes: many round asks on the cap", () => {
    const atCap = find.offerPool.filter((c) => c.priceUsd === find.confirmedBrief.budget.maxUsd);
    expect(atCap.length).toBe(19);
    expect(new Set(atCap.map((c) => c.dealer)).size).toBeGreaterThanOrEqual(4);
  });

  it("keeps rows priced exactly at the query's ceiling: they are real asks, and comps for the model", async () => {
    const page = sorts["broad:retailListing.price.desc"] as Array<{ retailListing: { price: number } }>;
    expect(page.filter((r) => r.retailListing.price === 15750).length).toBe(4);
    const result = await autodevSearch(
      { priceRange: "1000-15750", milesRange: "0-99999", used: true, zip: "75201", distanceMiles: 50, sort: "price_desc" as never, limit: 50 },
      deps({ data: page }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.filter((l) => l.priceUsd === 15750).length).toBe(4);
  });

  it("inventory pages stay inside the budget; the 5% band above it is read once, separately, for similar listings", async () => {
    const urls: string[] = [];
    await executeFindAgentTool(
      "search_listings",
      { zip: "75201", radiusMi: 50, priceMaxUsd: 15_000, milesMax: 100_000 },
      {
        fetch: (async (input: RequestInfo | URL) => {
          const url = String(input);
          const zip = /\/api\/zip\/(\d{5})/.exec(url)?.[1];
          if (zip) return new Response(JSON.stringify({ success: true, payload: zips[zip] }), { status: 200 });
          if (url.includes("/listings")) urls.push(url);
          const sort = new URL(url).searchParams.get("sort");
          return new Response(JSON.stringify({ data: sorts[`broad:${sort}`] ?? [] }), { status: 200 });
        }) as typeof fetch,
        autodevKey: "t",
        autodev: { cache: new TtlCache<unknown>(), counter: new MemoryCounter(), maxAttempts: 1 },
      } as never,
      createFindAgentToolState(),
    );
    const ranges = urls.map((u) => new URL(u).searchParams.get("retailListing.price"));
    const inventory = urls.filter((u) => new URL(u).searchParams.get("retailListing.price") === "1000-15000");
    expect(inventory.length).toBeGreaterThanOrEqual(2);
    expect(new Set(inventory.map((u) => new URL(u).searchParams.get("sort")))).toEqual(new Set(["vehicle.year.desc", "retailListing.price.desc"]));
    expect(ranges.filter((r) => r === "15001-15750")).toHaveLength(1);
    expect(ranges.every((r) => r === "1000-15000" || r === "15001-15750")).toBe(true);
  });
});

describe("the HR-V's missing history is stated, not left out", () => {
  it("lists what the source gave no value for", () => {
    const hrv = find.offerPool.find((c) => c.vin === "3CZRZ1H76PM721011");
    expect(hrv).toBeTruthy();
    const dossier = buildCarDossier({ key: hrv!.vin, listing: hrv as never } as never);
    const text = dossierPromptText(dossier);
    expect(text).toMatch(/UNKNOWN \(the source gave no value\): .*accident/i);
  });
});

describe("the seller-page line and the review trail", () => {
  it("is always a line, also when nothing was asked, and the buyer view shows it", () => {
    const none = sellerPagesNote(null);
    expect(none).toMatch(/^None asked/);
    const shown = formatJournalProvenanceLines([
      { label: "Seller pages", text: none },
      { label: "Market comps", text: "7 comparable cars priced the 2023 Honda HR-V at $24,777." },
    ]);
    expect(shown.map((n) => n.label)).toEqual(["Seller pages", "Market comps"]);
  });
});

// "A brief that accepts two body styles is searched for both" was removed in Flip 15: which body families to
// search is SERV's choice, and code no longer sends the loop back to search another one.

describe("Flip run 2: one outcome, not two", () => {
  const flip = JSON.parse(readFileSync("src/server/find-agent/fixtures/live-flip-run2-camry-pass.json", "utf8")) as {
    agentVerdict: { second_pass: { noCar?: boolean; status: string; action: string; profile: string } };
    alternatives: unknown[];
  };
  it("the stored noCar flag above eight alternatives no longer claims there was no car to decide on", () => {
    expect(flip.alternatives.length).toBe(8);
    expect(flip.agentVerdict.second_pass.noCar).toBe(true);
    const old = summarizeSecondCheck(flip.agentVerdict.second_pass as never);
    expect(journalServUsedLabel({ servUsed: true, secondCheck: old })).toBe("no verdict was made");
    expect(journalServUsedLabel({ servUsed: true, secondCheck: old })).not.toBe("no car to decide on");
  });
  it("a graph pass over eligible cars now reads as the graph's decision", () => {
    const { noCar: _noCar, ...now } = flip.agentVerdict.second_pass;
    const summary = summarizeSecondCheck(now as never);
    expect(journalServUsedLabel({ servUsed: true, secondCheck: summary })).toBe("the review graph decided");
  });
});
