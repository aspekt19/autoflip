/**
 * Live Flip 13 (run_4f08fcfabd664b328712). Roots fixed: the page listed cars the screening model had judged unfit
 * (two Pilots and a Sorento: "decoded seating and weight facts do not support the requested compact-SUV fit") as
 * alternatives with "clears $1,500 even at low"; the shortlisted HR-V set aside on its seller page was never named;
 * a C-HR's confidence was lowered on its page address text, not on its VIN decode.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRunRecord, toRunView } from "@/domain/run";
import { renderRunPermalinkHtml, runReportModel } from "@/domain/run-view";
import { orderByReview, resaleReviewRole } from "@/domain/resale-review-view";
import { vinIdentityCheck } from "@/domain/vin-identity-check";
import { graphReviewNote } from "@/domain/graph-review-plan";
import { lateFact } from "@/server/resale-graph-decide";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";

const OWNER = "11111111-1111-1111-1111-111111111111";
const saved = parseRunRecord(readFileSync(new URL("./fixtures-live/live-flip13-run.json", import.meta.url), "utf8"))!;

describe("Live Flip 13: the saved run re-renders by the screening's judgment", () => {
  const view = toRunView(saved, OWNER);
  const model = runReportModel(view);
  const html = renderRunPermalinkHtml(view);

  it("the header counts the pick and the shortlisted alternatives, not the 9 cars", () => {
    expect(saved.listings).toHaveLength(9);
    expect(model.title).toBe("1 pick and 3 shortlisted alternatives");
    expect(model.listings.map((c) => c.vin)).toEqual(["KNDPM3AC3L7681117", "KM8J33AL4LU260741", "NMTKHMBX2MR139910", "KNDPM3AC2N7005583"]);
  });

  it("cars the screening left out are listed apart, with no profit headline", () => {
    const left = model.notShortlisted.map((c) => c.title);
    expect(left).toEqual(expect.arrayContaining(["2020 Kia Sorento S"]));
    expect(left.filter((t) => /Pilot/.test(t))).toHaveLength(2);
    expect(model.notShortlisted).toHaveLength(5);
    expect(html).toContain("Not shortlisted by the screening model (5 shown of the 518 cars it read)");
    expect(html).not.toContain("($2,812)");
    expect(html).not.toContain("($2,452)");
    expect(html.indexOf(`data-vin="5FNYF6H52LB035455"`)).toBeGreaterThan(html.indexOf("Not shortlisted by the screening model ("));
  });

  it("the shortlisted car set aside between rounds is named; the saved run says the exact fact was not recorded", () => {
    const line = model.screening?.setAside?.[0]?.line ?? "";
    expect(line).toMatch(/^Set aside after the shortlist, before the review graph: 2022 Honda HR-V Sport \(\$12,878\) \(a fact learned late breaks a hard limit \(accident or title history\)\)\. The exact fact and its source were not recorded for this run\.$/);
    expect(html).toContain("2022 Honda HR-V Sport ($12,878)");
  });
});

describe("Live Flip 13: new runs carry the role, the order and the named late fact", () => {
  it("role and order come from the screening output, never from profit", () => {
    const review = { screen: { ok: true as const, read: 3, eligible: 3, shortlist: [{ key: "B", reason: "fits" }], others: "too big", ignoredKeys: [], responseId: null, durationMs: 1 } };
    expect(resaleReviewRole({ vin: "a", isPick: false, shortlistKeys: ["B"] })).toBe("not_shortlisted");
    expect(resaleReviewRole({ vin: "b", isPick: false, shortlistKeys: ["B"] })).toBe("shortlisted");
    expect(resaleReviewRole({ vin: "a", isPick: false, shortlistKeys: null })).toBeNull();
    expect(orderByReview([{ vin: "A" }, { vin: "C" }, { vin: "B" }], review).map((r) => r.vin)).toEqual(["B", "A", "C"]);
  });

  it("a seller-page title claim is the named fact, with its source", () => {
    const before = resaleRow({ listing: resaleListing({ vin: "3CZRU6H14NM731167", year: 2022, make: "Honda", model: "HR-V", miles: 51_891, priceUsd: 12_878 }), resaleMidUsd: 18_000, profitMidUsd: 0, targetProfitUsd: 1_500 });
    const after = { ...before, listing: { ...before.listing, titleBrand: "Rebuilt title" } };
    const seller = { state: "known" as const, reason: null, url: "https://www.example-dealer.com/vdp/1", text: null, claims: [{ kind: "title_status", statement: "Rebuilt.", quote: "Rebuilt title", concern: true, conflictsWith: null, source: "seller_stated" }], droppedClaims: 0, checkedAt: null };
    expect(lateFact(before, after, seller as never)).toEqual({ fact: `the seller's page says "Rebuilt title"`, source: "seller's listing page on example-dealer.com" });
    const note = graphReviewNote({ reviewed: 4, eligible: 4, groups: 0, finalists: 0, beyondCap: 0, timeLimited: false, rounds: [], setAside: [{ key: "3CZRU6H14NM731167", reason: "accident or title history", car: "2022 Honda HR-V Sport ($12,878)", fact: `the seller's page says "Rebuilt title"`, source: "seller's listing page on example-dealer.com" }] } as never);
    expect(note).toContain(`set aside between rounds because a fact learned late breaks a hard limit: the 2022 Honda HR-V Sport ($12,878) (the seller's page says "Rebuilt title", source: seller's listing page on example-dealer.com).`);
  });
});

describe("Live Flip 13: trim and year identity come from the VIN decode", () => {
  const chr = { make: "TOYOTA", model: "C-HR", year: 2021, series: "ZGX10L", trim: null, bodyClass: "Crossover Utility Vehicle [CUV]" };
  const url = "https://1stchoiceautosga.com/vdp/24455396/Used-2021-Toyota-CHR-LE-FWD-Natl-for-sale-in-Smyrna-GA-30080";
  it("the C-HR: no trim in the decode, so the page address alone does not lower confidence; each source is named", () => {
    const c = vinIdentityCheck({ identity: chr, feedYear: 2021, feedTrim: "XLE", pageUrl: url });
    expect(c.conflict).toBeNull();
    expect(c.sources).toBe("VIN decode (NHTSA vPIC): 2021, no trim published; listing feed: 2021, trim XLE; listing page address: LE");
  });
  it("a decode that contradicts the feed lowers confidence; vPIC's comma lists and punctuation are compared generically", () => {
    expect(vinIdentityCheck({ identity: { ...chr, trim: "LE" }, feedYear: 2021, feedTrim: "XLE" }).conflict).toBe("the VIN decode lists trim LE, the listing feed says XLE");
    expect(vinIdentityCheck({ identity: { ...chr, year: 2020 }, feedYear: 2021, feedTrim: "XLE" }).conflict).toBe("the VIN decode says model year 2020, the listing feed says 2021");
    expect(vinIdentityCheck({ identity: { ...chr, trim: "L, LX, S" }, feedYear: 2021, feedTrim: "S" }).conflict).toBeNull();
    expect(vinIdentityCheck({ identity: { ...chr, trim: "EXL" }, feedYear: 2021, feedTrim: "EX-L" }).conflict).toBeNull();
  });
  it("in the P&L row: the decoded C-HR keeps its confidence and lists the sources as a risk", () => {
    const listing = { ...resaleListing({ vin: "NMTKHMBX2MR139910", year: 2021, make: "Toyota", model: "C-HR", miles: 40_000, priceUsd: 13_500 }), trim: "XLE", vdp: url, vehicleIdentity: chr };
    const row = resaleRow({ listing: listing as never, resaleMidUsd: 18_500, compCount: 14, profitMidUsd: 0, targetProfitUsd: 1_500 });
    expect(row.confidenceBasis).not.toMatch(/listing URL|page address/);
    expect(row.risks.some((r) => r.startsWith("Trim/year sources: VIN decode (NHTSA vPIC): 2021, no trim published; listing feed: 2021, trim XLE; listing page address: LE"))).toBe(true);
    const undecoded = resaleRow({ listing: { ...listing, vehicleIdentity: undefined } as never, resaleMidUsd: 18_500, compCount: 14, profitMidUsd: 0, targetProfitUsd: 1_500 });
    expect(undecoded.confidence).toBe("Low");
    expect(undecoded.confidenceBasis).toMatch(/no VIN decode to settle it/);
  });
});
