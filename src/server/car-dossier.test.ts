import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runServ = vi.fn();
vi.mock("@/server/serv/run", () => ({ runServ: (...args: unknown[]) => runServ(...args) }));

import { buildCarDossier, dossierCardView, dossierEvidenceRecords, dossierPromptText } from "@/domain/car-dossier";
import { dossierInputFromCandidate, govFromCandidate, sellerClaimContext } from "@/domain/car-dossier-inputs";
import { knownModelYearIssues } from "@/domain/listing/known-issues";
import { listingRedFlags } from "@/domain/listing/red-flags";
import { emptyExtractedFields } from "@/domain/listing/types";
import { parseListingHtml } from "@/domain/listing/parse-html";
import { groundSellerClaims, notChecked } from "@/domain/seller-claims";
import { findHardConstraintRejection } from "@/domain/find-hard-eligibility";
import { knownBrandedTitle } from "@/domain/resale-sanity";
import { parseAutoDevListings } from "@/io/parsers";
import { MemoryKv } from "@/io/kv";
import { candidateFromListing } from "@/server/find-agent/map-to-decide";
import { buildFindDecideFacts } from "@/server/find-decide-serv";
import { prepareFindDecideGraphRun } from "@/server/find-decide-graph-input";
import { buildResaleDecideGraphInput } from "@/server/resale-graph-decide";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { enrichSellerText, brandedTitleFromClaims, interpretSellerText } from "./car-dossier-enrich";
import type { StructuredNeed } from "@/domain/need";

const pages = join(process.cwd(), "fixtures", "listing-pages");
const marketplaceHtml = readFileSync(join(pages, "marketplace-like.html"), "utf8");
const dealerHtml = readFileSync(join(pages, "dealer-jsonld.html"), "utf8");
const dallas = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "autodev-dallas-representative-sorts.json"), "utf8")) as Record<string, unknown[]>;
const rows = Object.values(dallas).flat();
const realListings = parseAutoDevListings({ data: rows }, "autodev");
// Real prod rows with history flags and a seller page link.
const withHistory = realListings.filter((l) => l.accidentCount != null && l.vdp && l.photoCount != null);

const marketText = parseListingHtml(marketplaceHtml, "https://marketplace.example/item/civic-2017").llmText;
const asIs = marketText.match(/Sold as is, no warranty/i)![0];

/** A stand-in for the model: it reads each car's text and returns what the test says the seller claimed. */
function modelSays(perKey: Record<string, unknown[]>) {
  runServ.mockImplementation(async (...args: unknown[]) => {
    const input = args[1] as { user: string };
    const body = JSON.parse(input.user) as { cars: Array<{ key: string }> };
    return { ok: true, text: JSON.stringify({ cars: body.cars.map((c) => ({ key: c.key, claims: perKey[c.key] ?? [] })) }) };
  });
}

const ok = (html: string, url: string) => async () => ({ ok: true as const, url, finalUrl: url, status: 200, html, fetchedAt: "2026-11-29T00:00:00Z" });

beforeEach(() => {
  runServ.mockReset();
});

describe("real Auto.dev rows reach the dossier", () => {
  it("parses the photo count the feed gives and keeps no title brand (no keyword guess)", () => {
    expect(realListings.length).toBeGreaterThan(30);
    expect(realListings.some((l) => (l.photoCount ?? 0) > 0)).toBe(true);
    expect(realListings.every((l) => l.titleBrand == null)).toBe(true);
  });

  it("states every fact with a source and marks what was not checked", () => {
    const l = withHistory[0]!;
    const d = buildCarDossier({ key: l.vin, listing: { ...candidateFields(l) } });
    const by = Object.fromEntries(d.facts.map((f) => [f.id, f]));
    expect(by.accidents!.state).toBe("known");
    expect(by.accidents!.source).toMatch(/history/i);
    expect(by.photos!.value).toBe(`${l.photoCount} photo${l.photoCount === 1 ? "" : "s"}`);
    expect(by.title!.state).toBe("not_checked");
    expect(by.photo_review!.state).toBe("not_checked");
    expect(by.seller_text!.state).toBe("not_checked");
    expect(by.vin_decode!.state).toBe("not_checked");
    expect(d.notChecked).toEqual(expect.arrayContaining(["Title brand", "Photo content", "Seller's description"]));
    // Unknown is not clean: a car with no history says so.
    const noHistory = realListings.find((x) => x.accidentCount == null)!;
    const d2 = buildCarDossier({ key: noHistory.vin, listing: candidateFields(noHistory) });
    const acc = d2.facts.find((f) => f.id === "accidents")!;
    expect(acc.state).toBe("unknown");
    expect(acc.detail).toMatch(/not the same as a clean history/);
  });
});

function candidateFields(l: (typeof realListings)[number]) {
  return {
    vin: l.vin, year: l.year, make: l.make, model: l.model, trim: l.trim, miles: l.miles, priceUsd: l.priceUsd, dealer: l.dealer, vdp: l.vdp,
    accidentCount: l.accidentCount, ownerCount: l.ownerCount, oneOwner: l.oneOwner, usageType: l.usageType, createdAt: l.createdAt, photoCount: l.photoCount,
    drivetrain: l.drivetrain, engine: l.engine, fuel: l.fuel, cpo: l.cpo,
  };
}

describe("seller claims are grounded and always seller-stated", () => {
  it("drops a claim whose quote is not in the text, keeps one that is", () => {
    const { claims, dropped } = groundSellerClaims(
      [
        { kind: "sale_terms", statement: "Sold as is, no warranty", quote: asIs, concern: true, conflictsWith: null },
        { kind: "title_status", statement: "Clean title", quote: "clean title in hand", concern: false, conflictsWith: null },
        { kind: "bogus", statement: "x", quote: "Runs great", concern: false, conflictsWith: null },
        "not an object",
      ],
      marketText,
    );
    expect(claims.map((c) => c.quote)).toEqual([asIs, "Runs great"]);
    expect(claims[1]!.kind).toBe("other");
    expect(claims.every((c) => c.source === "seller_stated")).toBe(true);
    expect(dropped).toBe(2);
  });

  it("keeps a conflict only when the car's data has that field", () => {
    const text = "Clean one-owner car, no accidents.";
    const raw = [{ kind: "accident_history", statement: "No accidents", quote: "no accidents", concern: false, conflictsWith: "accident_count" }];
    expect(groundSellerClaims(raw, text, { accident_count: 2 }).claims[0]!.conflictsWith).toBe("accident_count");
    expect(groundSellerClaims(raw, text, {}).claims[0]!.conflictsWith).toBeNull();
  });

  it("flags a contradiction with the history data, quoting the seller and naming our source", () => {
    const l = withHistory.find((x) => (x.accidentCount ?? 0) > 0)!;
    const text = "One owner, no accidents, new tires.";
    const { claims } = groundSellerClaims(
      [
        { kind: "accident_history", statement: "No accidents", quote: "no accidents", concern: false, conflictsWith: "accident_count" },
        { kind: "tires", statement: "New tires", quote: "new tires", concern: false, conflictsWith: null },
      ],
      text,
      sellerClaimContext(l),
    );
    const d = buildCarDossier({
      key: l.vin,
      listing: candidateFields(l),
      seller: { state: "known", reason: null, url: l.vdp, text, claims, droppedClaims: 0, checkedAt: "2026-11-29T00:00:00Z" },
    });
    expect(d.contradictions).toHaveLength(1);
    expect(d.contradictions[0]!.text).toContain('"no accidents"');
    expect(d.contradictions[0]!.text).toMatch(/reported accident/);
    expect(dossierCardView(d).conflicts).toHaveLength(1);
    expect(dossierPromptText(d)).toContain("CONFLICT");
    // A tight budget drops whole low-priority items; the conflict and the not-checked list survive and nothing is cut mid-sentence.
    const tight = dossierPromptText(d, 600);
    expect(tight.length).toBeLessThanOrEqual(600);
    expect(tight).toContain("CONFLICT");
    expect(tight).toMatch(/Not checked: .*Photo content/);
    expect(tight.split("; ").every((part) => part.length > 3)).toBe(true);
    const records = dossierEvidenceRecords(d);
    expect(records.map((r) => r.id)).toEqual(expect.arrayContaining([`dossier:${l.vin}:record`, `dossier:${l.vin}:seller`, `dossier:${l.vin}:conflicts`]));
    expect(records.find((r) => r.id.endsWith(":seller"))!.content).toMatch(/not verified/);
  });
});

describe("enrichSellerText", () => {
  const target = { key: "CIVIC", vdp: "https://marketplace.example/item/civic-2017", context: { miles: 92_100 } };

  it("reads the page, lets the model interpret it, grounds the quote, and caches the result", async () => {
    modelSays({ CIVIC: [{ kind: "sale_terms", statement: "Sold as is, no warranty", quote: asIs, concern: true, conflictsWith: null }, { kind: "condition", statement: "Invented", quote: "frame is straight", concern: false, conflictsWith: null }] });
    const kv = new MemoryKv();
    const fetchPage = vi.fn(ok(marketplaceHtml, target.vdp));
    const first = await enrichSellerText([target], { servKey: "k", kv, fetchPage: fetchPage as never });
    const r = first.byKey.get("CIVIC")!;
    expect(r.state).toBe("known");
    expect(r.claims.map((c) => c.quote)).toEqual([asIs]);
    expect(r.droppedClaims).toBe(1);
    expect(first.stats).toMatchObject({ pagesFetched: 1, servCalls: 1 });
    const second = await enrichSellerText([target], { servKey: "k", kv, fetchPage: fetchPage as never });
    expect(second.byKey.get("CIVIC")!.claims.map((c) => c.quote)).toEqual([asIs]);
    expect(second.stats).toMatchObject({ cacheHits: 1, pagesFetched: 0, servCalls: 0 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(runServ).toHaveBeenCalledTimes(1);
  });

  it("batches all cars into one model call and never blocks on a missing source", async () => {
    modelSays({});
    const fetchPage = vi.fn(async (url: string) =>
      url.includes("good")
        ? { ok: true as const, url, finalUrl: url, status: 200, html: dealerHtml, fetchedAt: "x" }
        : { ok: false as const, url, blocked: true, reason: "The site asked for a human check; we did not try to get past it.", status: 403, fetchedAt: "x" },
    );
    const kv = new MemoryKv();
    const out = await enrichSellerText(
      [
        { key: "A", vdp: "https://dealer.example/good/a", context: {} },
        { key: "B", vdp: "https://dealer.example/blocked/b", context: {} },
        { key: "C", vdp: null, context: {} },
      ],
      { servKey: "k", kv, fetchPage: fetchPage as never },
    );
    expect(runServ).toHaveBeenCalledTimes(1);
    expect(out.byKey.get("A")!.state).toBe("known");
    expect(out.byKey.get("A")!.claims).toEqual([]);
    expect(out.byKey.get("B")).toMatchObject({ state: "not_checked", reason: expect.stringMatching(/human check/) });
    expect(out.byKey.get("C")).toMatchObject({ state: "not_checked", reason: expect.stringMatching(/no seller page link/) });
    // A blocked page is remembered, not hammered.
    await enrichSellerText([{ key: "B", vdp: "https://dealer.example/blocked/b", context: {} }], { servKey: "k", kv, fetchPage: fetchPage as never });
    expect(fetchPage.mock.calls.filter(([u]) => String(u).includes("blocked"))).toHaveLength(1);
  });

  it("reads only the shortlist cap and degrades when the model fails or has no key", async () => {
    runServ.mockResolvedValue({ ok: false, error: "down", status: 500 });
    const many = Array.from({ length: 10 }, (_, i) => ({ key: `K${i}`, vdp: `https://d.example/${i}`, context: {} }));
    const fetchPage = vi.fn(ok(dealerHtml, "https://d.example/x"));
    const out = await enrichSellerText(many, { servKey: "k", kv: null, fetchPage: fetchPage as never });
    expect(fetchPage).toHaveBeenCalledTimes(8);
    expect(out.stats.skippedOverCap).toBe(2);
    expect(out.byKey.get("K9")!.state).toBe("not_checked");
    expect(out.byKey.get("K0")).toMatchObject({ state: "not_checked", reason: expect.stringMatching(/could not be interpreted/) });
    const noKey = await enrichSellerText([many[0]!], { servKey: null, kv: null, fetchPage: fetchPage as never });
    expect(noKey.byKey.get("K0")!.reason).toMatch(/no model key/);
  });

  it("interprets pasted text for Check without a page fetch", async () => {
    modelSays({ V: [{ kind: "title_status", statement: "Rebuilt title", quote: "rebuilt title", concern: true, conflictsWith: null }] });
    const prev = process.env.CAR_DOSSIER_SELLER_TEXT;
    delete process.env.CAR_DOSSIER_SELLER_TEXT;
    try {
      const r = await interpretSellerText({ key: "V", text: "2015 sedan, rebuilt title, runs fine.", context: {} }, { servKey: "k" });
      expect(brandedTitleFromClaims(r)).toBe("rebuilt title");
      const flags = listingRedFlags({ fields: emptyExtractedFields(), claims: r.claims });
      expect(flags.find((f) => f.id === "title_brand")).toMatchObject({ level: "stop" });
      expect(flags.find((f) => f.id === "title_brand")!.text).toContain("seller-stated");
    } finally {
      if (prev !== undefined) process.env.CAR_DOSSIER_SELLER_TEXT = prev;
    }
  });
});

describe("what the graph sees", () => {
  const need = { mode: "personal", note: "reliable car", budgetUsd: 40000, budgetKnown: true, yearMin: null, yearMax: null, milesMax: null, mustHaves: [], priorities: [] } as unknown as StructuredNeed;
  const picks = withHistory.slice(0, 3);

  it("puts the dossier in listing_text and in citable evidence records, within the graph schema", () => {
    const peers = picks.map((l) => candidateFromListing(l, l.vin));
    const seller = new Map([
      [
        peers[0]!.key,
        {
          state: "known" as const, reason: null, url: peers[0]!.vdp ?? null, text: "Sold as is, no warranty.", droppedClaims: 0, checkedAt: "2026-11-29T00:00:00Z",
          claims: groundSellerClaims([{ kind: "sale_terms", statement: "Sold as is", quote: "Sold as is, no warranty", concern: true, conflictsWith: null }], "Sold as is, no warranty.").claims,
        },
      ],
    ]);
    const facts = buildFindDecideFacts({ peers, receipts: [], marketPool: [], sellerText: seller });
    expect(facts.dossiers).toHaveLength(3);
    const prepared = prepareFindDecideGraphRun("gr_28beee6b8bffe5a9", { need, factSheet: facts.factSheet, shortlistKeys: peers.map((p) => p.key), allowedEvidenceIds: facts.allowedEvidenceIds, codeRankedKey: peers[0]!.key, guardrailRules: facts.guardrailRules });
    expect(prepared.errors).toEqual([]);
    const input = prepared.input as { cars: Array<{ key: string; listing_text: string | null }>; evidence_records: Array<{ id: string; content: string }>; shopper_requirements: string };
    const first = input.cars.find((c) => c.key === peers[0]!.key)!;
    expect(first.listing_text!.length).toBeLessThanOrEqual(1500);
    expect(first.listing_text).toContain("Seller states: Sold as is");
    expect(first.listing_text).toContain("[Vehicle history via Auto.dev]");
    expect(first.listing_text).toContain("Not checked:");
    expect(input.shopper_requirements).toMatch(/dossier:\*/);
    const ids = new Set(input.evidence_records.map((r) => r.id));
    for (const id of facts.allowedEvidenceIds) expect(ids.has(id)).toBe(true);
    const rec = input.evidence_records.find((r) => r.id === `dossier:${peers[0]!.key}:record`)!;
    expect(rec.content).toMatch(/Photos on the listing: \d+ photos?/);
    // A car whose page was not read says so instead of staying silent.
    const second = input.evidence_records.find((r) => r.id === `dossier:${peers[1]!.key}:seller`)!;
    expect(second.content).toMatch(/NOT CHECKED/);
  });

  it("carries the same dossier into the Resale graph input", () => {
    const l = resaleListing({ vin: "1HGCV1F30LA000001", year: 2020, make: "Honda", model: "Accord", miles: 40_000, priceUsd: 15_000, photoCount: 12 } as never);
    const row = resaleRow({ listing: l, resaleMidUsd: 19_000, profitMidUsd: 2_000 });
    const built = buildResaleDecideGraphInput({
      rows: [row],
      ctx: {} as never,
      sellerText: new Map([[row.vin.toUpperCase(), notChecked("The seller's page could not be reached.")]]),
    });
    expect(built.errors).toEqual([]);
    expect(built.dossiers).toHaveLength(1);
    const car = built.input.cars[0]!;
    expect(car.listing_text).toContain("12 photos");
    expect(car.listing_text).toContain("expected profit");
    expect(built.input.evidence_records.some((r) => r.id === `dossier:${row.vin.toUpperCase()}:seller` && /NOT CHECKED/.test(r.content))).toBe(true);
  });
});

describe("no hand-written rules decide from text", () => {
  it("builds known-issue notes only from looked-up NHTSA counts, for any model", () => {
    for (const [make, model] of [["Honda", "Accord"], ["Toyota", "Camry"], ["Kia", "Soul"], ["Ford", "F-150"]] as const) {
      const none = knownModelYearIssues({ year: 2018, make, model });
      expect(none).toHaveLength(1);
      expect(none[0]!.source).toBe("unknown");
      const some = knownModelYearIssues({ year: 2018, make, model, recallCount: 2, complaintCount: 5 });
      expect(some.map((n) => n.source)).toEqual(["nhtsa-recalls", "nhtsa-complaints"]);
    }
  });

  it("treats a title brand as present only when a grounded, model-tagged claim set it", () => {
    const l = withHistory[0]!;
    expect(knownBrandedTitle({ titleBrand: null })).toBe(false);
    // Words in a dealer name or usage type no longer count: only the tagged field does.
    const rejected = findHardConstraintRejection(
      { ...candidateFields(l), vin: l.vin, accidentCount: 0, usageType: "Salvage rebuilt personal", dealer: "Flood Motors", bodyStyle: null, style: null, distanceMiles: null } as never,
      { hardConstraints: [{ key: "history", value: "No accident or salvage history" }] } as never,
    );
    expect(rejected).not.toBe("history");
    const flagged = findHardConstraintRejection(
      { ...candidateFields(l), vin: l.vin, accidentCount: 0, titleBrand: "rebuilt title", bodyStyle: null, style: null, distanceMiles: null } as never,
      { hardConstraints: [{ key: "history", value: "No accident or salvage history" }] } as never,
    );
    expect(flagged).toBe("history");
  });
});

describe("dossier input adapters", () => {
  it("maps a candidate's recall flags and counts into the safety facts", () => {
    const l = withHistory[0]!;
    const cand = candidateFromListing(l, l.vin);
    const d = buildCarDossier(
      dossierInputFromCandidate({ ...cand, recallCampaignCount: 2, complaintCount: 7 }, { gov: govFromCandidate({ ...cand, recallCampaignCount: 2, complaintCount: 7 }, { recallsAvailable: true, openParkIt: false, openParkOutside: false }) }),
    );
    expect(d.facts.find((f) => f.id === "recalls")!.value).toMatch(/2 campaigns, none do-not-drive/);
    expect(d.facts.find((f) => f.id === "complaints")!.value).toBe("7");
  });
});
