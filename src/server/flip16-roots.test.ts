/**
 * Live Flip 16 (run_1349a02992f04922984b, prod #279): the roots, not the symptoms.
 *
 * 1. Profit unknown / "0 similar listings" next to same-model cars: the run's VIN resolver stopped after 6 vPIC
 *    POSTs (300 VINs) and stamped every VIN it never asked about as "does not decode", so identity-only matching
 *    gave those cars no comps. Re-decoding the run's 830 eligible VINs: all 830 decode; 526 had a value, 782 have
 *    at least 3 same-decode cars within 3 model years in the same scan.
 * 2. "Branded titles are left out" while every title was unknown: code can leave out only a stated brand.
 * 3. "$14,495 as the expected profit": the number check read "asking price of $14495 … but profit … unknown" as a
 *    profit; the nearer label before the figure names it.
 * 4. The search loop's tentative pick stood alone, unexplained, and the loop's own step showed the graph's pick.
 * 5. Recalls "checked" on the sources line, "not checked" in the risk line: the loop's lookup now rides on the row.
 * 6. The Radar box said "No car reached $1,500" next to a pick whose profit was unknown.
 * 7. No counts while searching: the progress line now carries the journal's counts.
 * Plus: the job/API path passes the search counts to the run page.
 */
import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { createVinIdentityResolver, FLIP_VIN_DECODE_CONCURRENCY, FLIP_VIN_DECODE_MAX_BATCHES, flipVinIdentityResolver, VIN_DECODE_BATCH, VIN_DECODE_MAX_BATCHES } from "@/io/vin-identity";
import { fixtureIdentity } from "@/io/vin-identity.test-support";
import { objectiveLimitLines, briefLimits } from "@/domain/brief-limits";
import { checkProseMoney } from "@/domain/prose-money-check";
import { loopRecallFacts, withLoopRecalls } from "@/domain/loop-recalls";
import { carSourceRows } from "@/domain/car-sources";
import { buildCarDossier } from "@/domain/car-dossier";
import { listingFactsFromListing } from "@/domain/car-dossier-inputs";
import { RESALE_EVIDENCE_SOURCES } from "@/domain/serv-evidence-gate";
import { searchFinishedLine, searchProgressLine } from "@/domain/search-outcome";
import type { Listing } from "@/domain/types";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import dallas from "@/server/resale-agent/fixtures/prod-radar-flip-dallas-comps.json";
import { resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { decideResaleFromAgentLoop, loopPickNote, TITLE_LIMIT_LINE, titleLimitNote } from "@/server/resale-graph-decide";
import { jobToClientBody, type ResaleJobRecord } from "@/server/resale-job";
import type { VinIdentityResolver } from "@/io/vin-identity";

const synthVin = (i: number) => `KNDPR3A6${String(i).padStart(9, "0")}`.slice(0, 17).replace(/[IOQ]/g, "0");

/** vPIC double: every VIN decodes; records in-flight POSTs. */
function vpicDouble(delayMs = 0) {
  let inFlight = 0;
  let maxInFlight = 0;
  let posts = 0;
  const impl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    posts += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    inFlight -= 1;
    return new Response(JSON.stringify({ Results: vins.map((VIN) => ({ VIN, Make: "KIA", Model: "Sportage", ModelYear: "2017", ErrorCode: "0" })) }), { status: 200 });
  }) as typeof fetch;
  return { fetch: impl, stats: () => ({ posts, maxInFlight }) };
}

describe("Flip 16 root 1: the whole scan is decoded, and a VIN with no answer is never called undecodable", () => {
  const vins = Array.from({ length: 1000 }, (_, i) => synthVin(i));

  it("the old per-run cap left 700 of 1,000 VINs without an answer (the Flip 16 shape)", async () => {
    const v = vpicDouble();
    const old = createVinIdentityResolver({ fetch: v.fetch, kv: new MemoryKv() });
    const out = await old.resolve(vins);
    expect(VIN_DECODE_MAX_BATCHES * VIN_DECODE_BATCH).toBe(300);
    expect(out.size).toBe(300);
    expect(old.stats().failed).toBe(700);
  });

  it("the Flip resolver decodes all 1,000 in 20 POSTs, at most 4 in flight", async () => {
    const v = vpicDouble(5);
    const flip = flipVinIdentityResolver({ fetch: v.fetch, kv: new MemoryKv() });
    const out = await flip.resolve(vins);
    expect(out.size).toBe(1000);
    expect([...out.values()].every((id) => id?.model === "Sportage")).toBe(true);
    expect(v.stats().posts).toBe(20);
    expect(v.stats().maxInFlight).toBeLessThanOrEqual(FLIP_VIN_DECODE_CONCURRENCY);
    expect(FLIP_VIN_DECODE_MAX_BATCHES * VIN_DECODE_BATCH).toBeGreaterThanOrEqual(2000);
  });

  it("a time budget stops new POSTs; what got no answer stays unanswered (not remembered as undecodable)", async () => {
    const v = vpicDouble(30);
    const r = createVinIdentityResolver({ fetch: v.fetch, maxBatches: 40, concurrency: 2, budgetMs: 10 });
    const out = await r.resolve(vins.slice(0, 500));
    expect(out.size).toBe(100);
    expect(r.stats().failed).toBe(400);
    const again = await r.resolve(vins.slice(400, 401));
    expect(again.size).toBe(1);
  });

  const brief = { goal: "flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 15_000, userQuote: "up to $15,000" }, hardConstraints: [] } as unknown as ShopperBrief;
  const searchInput = {
    budgetUsd: 15_000, zip: "75201", distanceMiles: 50, bodyStyle: null, preferredMakes: [], preferredModels: [], yearMin: null, yearMax: null,
    milesMax: null, repairAbility: "unknown", targetProfitUsd: 1_500, asIs: false, sellWithinDays: null, timeToSell: "any", resaleChannel: "private_party",
  } as unknown as ResaleSearchInput;
  const comps = (dallas.comps as unknown as Record<string, Listing[]>)["toyota|corolla|2013-2017|75201"]!;
  const base = comps.find((l) => l.vin === "5YFBURHE1EP023382")!;
  const subject: Listing = { ...base, vin: "2T1BURHE5FC452882", priceUsd: 6_900, distanceMiles: 12 };
  const pool = comps.filter((l) => l.vin !== subject.vin);
  const silent: VinIdentityResolver = { resolve: async () => new Map(), stats: () => ({ requested: 0, cached: 0, decoded: 0, batches: 0, unknown: 0, failed: 0 }) };
  const decide = (rows: Listing[]) =>
    decideResaleFromAgentLoop({
      agent: { ...resaleAgentOk([], []), knownVins: rows.map((l) => l.vin), listingsByVin: new Map(rows.map((l) => [l.vin.toUpperCase(), l] as const)), pnlByVin: new Map() } as ReturnType<typeof resaleAgentOk>,
      identity: silent,
      searchInput,
      brief,
      graphId: null,
      servKey: null,
      remainingMs: 200_000,
      now: new Date("2026-11-28T12:00:00Z"),
      nowYear: 2026,
      fetchComps: async () => ({ results: [], calls: 0 }),
    });

  it("cars decoded at search time keep their decode when the decide resolver gives no answer, so they are priced", async () => {
    const stamped = [subject, ...pool].map((l) => ({ ...l, vehicleIdentity: fixtureIdentity(l.vin) ?? { make: "TOYOTA", model: "Corolla", year: l.year, series: null, trim: null, bodyClass: null } }));
    const out = await decide(stamped);
    const row = out.decision.eligible.find((r) => r.vin === subject.vin);
    expect(row?.listing.vehicleIdentity).not.toBeNull();
    expect(row?.resaleMidUsd).toBeGreaterThan(0);
  });

  it("a car the resolver gave no answer for stays 'not looked up' (undefined), never stamped 'does not decode' (null)", async () => {
    const out = await decide([subject, ...pool]);
    const row = out.decision.eligible.find((r) => r.vin === subject.vin);
    expect(row).toBeDefined();
    expect(row!.listing.vehicleIdentity).toBeUndefined();
  });
});

describe("Flip 16 root 2: the title limit says what code can check", () => {
  it("the brief card: only a stated brand is left out; an unstated title is unknown", () => {
    const line = objectiveLimitLines(briefLimits({ excludeTitleBrands: true })).find((l) => l.startsWith("Title:"))!;
    expect(line).toMatch(/states are left out/);
    expect(line).toMatch(/stays unknown/);
    expect(line).not.toMatch(/^Title: cars with a branded title .* are left out$/);
  });
  it("the graph is told that every unstated title is UNKNOWN, not clean", () => {
    expect(TITLE_LIMIT_LINE).toMatch(/UNKNOWN \(not clean\)/);
  });
  it("the result note counts the cars shown whose title is unknown", () => {
    const row = (titleBrand?: string) => ({ listing: { titleBrand } }) as unknown as ResaleCandidatePnl;
    expect(titleLimitNote([row(), row(), row(), row()])).toMatch(/The title of all 4 cars shown is unknown, not clean/);
    expect(titleLimitNote([row("clean title stated"), row()])).toMatch(/1 of the 2 cars shown is unknown/);
  });
});

describe("Flip 16 root 3: the number check names a figure by its nearest label", () => {
  const facts = [{ key: "3CZRM3H30DG707056", car: "2013 Honda CR-V LX", values: { ask: [14495], profit: [] } }];
  it("the screening reason that was flagged is not a mismatch: $14495 is the asking price it says it is", () => {
    const text =
      "The Honda CR-V LX offers 60980 miles at an asking price of $14495 and a distance of 18 miles, but profit, history and title are unknown and there are 0 comparisons, making this a verification-only candidate.";
    expect(checkProseMoney(text, [...facts, { key: "X", car: "other", values: { profit: [3997] } }], "3CZRM3H30DG707056")).toEqual([]);
  });
  it("a figure that really is called a profit is still checked", () => {
    const text = "It clears $14,495 profit after costs.";
    const out = checkProseMoney(text, [...facts, { key: "X", car: "other", values: { profit: [3997] } }], "3CZRM3H30DG707056");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ amountUsd: 14495, meaning: "profit", equals: { meaning: "ask" } });
  });
});

describe("Flip 16 root 4: the search loop's tentative pick is explained from the decision's own records", () => {
  const review = {
    screen: { ok: true, shortlist: [{ key: "KNDPR3A64H7075831" }, { key: "3CZRM3H34DG703320" }] },
    rounds: [{ status: "ok", keys: ["KNDPR3A64H7075831", "3CZRM3H34DG703320"] }],
    setAside: [],
  } as never;
  it("not shortlisted: says the screening did not shortlist it and the graph did not compare it", () => {
    const text = loopPickNote({ loopPickVin: "2HKRM3H54DH505223", pickVin: "KNDPR3A64H7075831", dropped: [], review }, "2013 Honda CR-V ($9,990)");
    expect(text).toBe(
      "The search loop's tentative pick was the 2013 Honda CR-V ($9,990); it is a suggestion only. The screening model did not shortlist it, so the review graph did not compare it.",
    );
  });
  it("compared and not chosen / left out by a hard limit", () => {
    expect(loopPickNote({ loopPickVin: "3CZRM3H34DG703320", pickVin: "KNDPR3A64H7075831", dropped: [], review }, "car")).toMatch(/compared it with the others and chose a different car/);
    expect(loopPickNote({ loopPickVin: "V1", pickVin: null, dropped: [{ vin: "V1", reason: "miles" }], review }, "car")).toMatch(/It breaks your .*so it was left out/);
  });
});

describe("Flip 16 root 5: one source of truth for the recall status", () => {
  const listing = { vin: "KNDPR3A64H7075831", year: 2017, make: "Kia", model: "Sportage", trim: "SX", priceUsd: 12713, miles: 99546 } as Listing;
  const row = { vin: listing.vin, listing, risks: ["Open recalls are not checked in this search — verify before buying."], recallsChecked: false } as unknown as ResaleCandidatePnl;
  const journal = [
    { kind: "tool", name: "get_recalls_complaints", ok: true, result: { make: "KIA", model: "Sportage", year: 2017, recallsAvailable: true, recallCount: 3, recalls: [], parkItAny: false, parkOutsideAny: true } },
    { kind: "tool", name: "get_recalls_complaints", ok: false, result: { make: "Honda", model: "CR-V", year: 2013, recallsAvailable: false, recallCount: 0, recalls: [] } },
  ];
  it("the loop's lookup for the car's model year stamps the row and rewrites its risk line", () => {
    const out = withLoopRecalls(row, loopRecallFacts(journal));
    expect(out.recallsChecked).toBe(true);
    expect(out.recallCampaignCount).toBe(3);
    expect(out.openParkOutside).toBe(true);
    expect(out.risks.join(" ")).not.toMatch(/not checked/);
    expect(out.risks[0]).toMatch(/3 government recall campaigns checked for this year\/make\/model — park-outside/);
  });
  it("a lookup that did not answer says so; a car never looked up stays 'not checked' (not 'unavailable')", () => {
    const crv = { ...row, vin: "3CZRM3H34DG703320", listing: { ...listing, vin: "3CZRM3H34DG703320", make: "Honda", model: "CR-V", year: 2013 } } as ResaleCandidatePnl;
    const failed = withLoopRecalls(crv, loopRecallFacts(journal));
    expect(failed.recallsUnavailable).toBe(true);
    expect(failed.risks[0]).toMatch(/did not answer/);
    const never = buildCarDossier({ key: listing.vin, listing: listingFactsFromListing(listing), gov: { recallsAvailable: null }, market: null, pnlLines: [], seller: null });
    const rows = carSourceRows({ journalRows: [{ source: "recalls_complaints", status: "checked", label: "Recalls & complaints" }], dossier: never, required: RESALE_EVIDENCE_SOURCES, authoritative: ["recalls_complaints"] });
    expect(rows.find((r) => r.source === "recalls_complaints")?.status).toBe("not_checked");
  });
});

describe("Flip 16 root 7: progress lines carry the journal's counts", () => {
  const journal = [
    { kind: "tool", name: "search_listings", ok: true, resultCount: 300 },
    { kind: "tool", name: "search_listings", ok: false, providerStatus: 429 },
    { kind: "tool", name: "get_flip_pnl", ok: true },
    { kind: "serv" },
  ];
  it("counts searches, provider failures, cars seen and evidence lookups", () => {
    expect(searchProgressLine({ journal, carsSeen: 412 })).toBe(
      "Still searching — 2 searches so far (1 failed at the listing provider), 412 cars seen, 1 evidence lookup; checking more listings…",
    );
    expect(searchProgressLine({ journal: [], carsSeen: 0 })).toBe("Still searching — checking more listings…");
    expect(searchFinishedLine({ journal, carsSeen: 831 })).toBe("Search finished: 831 cars seen in 2 searches.");
  });
});

describe("Flip 16: the job/API Flip path passes the search counts to the run page", () => {
  it("jobToClientBody copies delivery.searchCounts", () => {
    const searchCounts = { searches: 3, providerFailures: 0, found: 0, passedLimits: 0, droppedByLimit: [], providerFailure: null };
    const job = {
      jobId: "j", status: "completed", charged: false, stepCompleted: 4, idempotencyKey: "k", input: { budgetUsd: 10_000 }, providerQueriesUsed: 3, scope: null, emptyReason: null,
      planJournal: { steps: [], servCalls: 0 }, settleCheckpoint: null,
      delivery: { best: null, alternatives: [], journal: { steps: [], servCalls: 0 }, creditNote: "", searchCounts },
    } as unknown as ResaleJobRecord;
    expect(jobToClientBody(job).searchCounts).toEqual(searchCounts);
  });
});
