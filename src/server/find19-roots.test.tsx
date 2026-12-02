// @vitest-environment jsdom
/**
 * Live Find 19 (run_3a86ed4a122e4ef4a689, 2018 Toyota Prius, Negotiate, Low). Roots fixed:
 *  1. The pick had no VIN identity and no fair value: Find's run resolver allowed 6 vPIC POSTs per run while Flip's
 *     decodes the whole scan, Find never decoded the scan again at decision time, and it never fetched extra
 *     same-model listings. Both modes now share one evidence stage (scan-evidence.ts) and one resolver's caps.
 *  2. "Sent the top 5 of 101 shortlisted cars" read as if the search shortlisted 101: the note now says how many
 *     passed the hard limits and how the five were chosen; the run carries the journal's search counts.
 *  3. Raw tool summaries were shown as progress, and submit_brief was rejected twice for "around 15 grand" = $15,000
 *     by a digits heuristic. Progress is journal-derived plain English; the budget check is objective.
 *  4. get_fuel_economy came back empty for the Prius: EPA's atvType ("Hybrid") was ignored.
 *  5. The run page headed a Negotiate verdict "Fair price" and showed "Hard yearMin=2015".
 *  6. No status for 90 seconds: Find had no status poll. 7. Enter did not send.
 */
import { fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ServChat } from "@/components/ServChat";
import { verdictCopy } from "@/domain/buyer-copy-table";
import { loopGovFacts, withLoopGovFacts } from "@/domain/loop-recalls";
import { powertrainKindFromEpa } from "@/domain/find-fuel-match";
import { runReportModel, type RunView } from "@/domain/run-view";
import { searchCountsFrom, searchCountsLine, searchProgressLine } from "@/domain/search-outcome";
import { checkBudgetUserQuote, formatShopperBriefForPeople, shopperConstraintText, type ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { MemoryKv } from "@/io/kv";
import { parseFuelVehicleDetail } from "@/io/parsers";
import { createVinIdentityResolver, runVinIdentityResolver, VIN_DECODE_BATCH } from "@/io/vin-identity";
import { chatProgressWriter } from "@/server/chat-progress";
import { peekFindChatProgress, storeFindChatSession, type FindChatSession } from "@/server/find-chat";
import { findShortlistNote } from "@/server/find-graph-decide";
import type { ResaleCompsFetcher } from "@/server/resale-comps";
import { decodeScanIdentity, topUpSameModelComps } from "@/server/scan-evidence";

const PRIUS_2018 = "JTDKBRFU7J3063310";
const PRIUS_2017 = "JTDKBRFU0H3553081";
const synthVin = (i: number) => `JTDKARFU${String(i).padStart(9, "0")}`.slice(0, 17);

function vpic() {
  let posts = 0;
  const impl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    posts += 1;
    const vins = String(new URLSearchParams(String(init?.body ?? "")).get("data") ?? "").split(";").filter(Boolean);
    return new Response(JSON.stringify({ Results: vins.map((VIN) => ({ VIN, Make: "TOYOTA", Model: "Prius", ModelYear: "2018", ErrorCode: "0" })) }), { status: 200 });
  }) as typeof fetch;
  return { fetch: impl, posts: () => posts };
}

const listing = (vin: string, over: Partial<Listing> = {}): Listing =>
  ({ vin, year: 2018, make: "Toyota", model: "Prius", trim: null, miles: 120_000, priceUsd: 13_000, city: "Phoenix", state: "AZ", zip: "85004", dealer: null, vdp: null, primaryImage: null, carfaxUrl: null, used: true, cpo: null, ...over }) as Listing;

describe("Find 19 root 1: Find decodes the whole scan and fetches same-model comps, through Flip's code", () => {
  it("the run resolver Find's tools build has the whole-scan caps (600 VINs, not 300)", async () => {
    const v = vpic();
    const vins = Array.from({ length: 600 }, (_, i) => synthVin(i));
    const out = await runVinIdentityResolver(v.fetch).resolve(vins);
    expect(out.size).toBe(600);
    expect(v.posts()).toBe(600 / VIN_DECODE_BATCH);
  });

  it("the decision stage decodes cars the search left undecoded, picks first; a VIN with no answer stays undefined", async () => {
    const v = vpic();
    const scan = new Map([PRIUS_2018, PRIUS_2017].map((vin) => [vin, listing(vin)] as const));
    const stamped = await decodeScanIdentity(scan, createVinIdentityResolver({ fetch: v.fetch }), new Set([PRIUS_2018]));
    expect(stamped.get(PRIUS_2018)!.vehicleIdentity?.model).toBe("Prius");
    expect(stamped.get(PRIUS_2017)!.vehicleIdentity?.model).toBe("Prius");
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const none = await decodeScanIdentity(scan, createVinIdentityResolver({ fetch: down }), null);
    expect(none.get(PRIUS_2018)!.vehicleIdentity).toBeUndefined();
  });

  it("a shown car with fewer than 5 similar listings gets extra same-model listings, for pricing only", async () => {
    const id = { make: "TOYOTA", model: "Prius", year: 2018, series: null, trim: null, bodyClass: null };
    const pick = listing(PRIUS_2018, { vehicleIdentity: id });
    const other = listing(PRIUS_2017, { year: 2017, vehicleIdentity: { ...id, year: 2017 } });
    const extra = Array.from({ length: 6 }, (_, i) => listing(synthVin(i), { vehicleIdentity: id, priceUsd: 12_000 + i * 300 }));
    const fetchComps = vi.fn<ResaleCompsFetcher>(async (groups) => ({
      results: groups.map((group) => ({ group, listings: [...extra, other], source: "live" as const, calls: 1 })),
      calls: groups.length,
    }));
    const out = await topUpSameModelComps({ candidates: [pick], pool: [pick, other], fetchComps, budgetMs: 20_000 });
    expect(fetchComps).toHaveBeenCalledTimes(1);
    expect(fetchComps.mock.calls[0]![0][0]).toMatchObject({ make: "Toyota", model: "Prius", yearMin: 2016, yearMax: 2020, vins: [PRIUS_2018] });
    // Only listings the scan did not already hold come back.
    expect(out.comps.map((l) => l.vin)).toEqual(extra.map((l) => l.vin));
    // With enough similar listings already, nothing is fetched.
    const again = vi.fn<ResaleCompsFetcher>();
    const none = await topUpSameModelComps({ candidates: [pick], pool: [pick, ...extra], fetchComps: again, budgetMs: 20_000 });
    expect(again).not.toHaveBeenCalled();
    expect(none.report.skipped).toMatch(/enough similar listings/);
  });
});

describe("Find 19 root 1b: the loop's recall, complaint and crash-rating answers reach Find's cars", () => {
  it("a 2018 Prius row gets the counts the loop looked up for 2018 Toyota Prius; a split rating stays unknown", () => {
    const journal = [
      { kind: "tool", name: "get_recalls_complaints", ok: true, result: { make: "Toyota", model: "Prius", year: 2018, recallsAvailable: true, recallCount: 1, recalls: [{ parkIt: false, parkOutSide: false }], complaintsAvailable: true, complaintCount: 37 } },
      { kind: "tool", name: "get_safety_ratings", ok: true, result: { make: "Toyota", model: "Prius", year: 2018, available: true, variants: [{ overallRating: "5" }] } },
      { kind: "tool", name: "get_safety_ratings", ok: true, result: { make: "Toyota", model: "Prius", year: 2017, available: true, variants: [{ overallRating: "5" }, { overallRating: "4" }] } },
    ];
    const facts = loopGovFacts(journal);
    const row = withLoopGovFacts({ year: 2018, make: "TOYOTA", model: "Prius", recallCampaignCount: null, complaintCount: null, ncapOverall: null }, facts);
    expect(row).toMatchObject({ recallCampaignCount: 1, complaintCount: 37, ncapOverall: 5, stopSale: false });
    expect(withLoopGovFacts({ year: 2017, make: "Toyota", model: "Prius", ncapOverall: null }, facts).ncapOverall).toBeNull();
  });
});

describe("Find 19 root 2: honest counts", () => {
  it("the shortlist note says when the decide graph received a cap slice of the search agent's set", () => {
    const note = findShortlistNote({ capped: { from: 101, to: 5, cutKeys: [] }, agentShortlist: 2 });
    expect(note).toMatch(/can compare at most 5 cars/);
    expect(note).toMatch(/first 5 of the 101 the search agent selected, in the search agent's order/);
    expect(note).not.toMatch(/price against similar listings|mileage and history|hard limits/);
  });
  it("the run page shows a Find run's search counts next to its cars", () => {
    const counts = searchCountsFrom({ journal: [{ kind: "tool", name: "search_listings", ok: true }, { kind: "tool", name: "search_listings", ok: true }], passedLimits: 31, dropped: [{ reason: "year" }, { reason: "price" }] });
    expect(searchCountsLine(counts)).toBe("2 searches ran and found 33 cars; 31 passed the hard limits; left out: 1 outside the model years, 1 priced over the budget.");
  });
});

describe("Find 19 root 3: plain progress and an objective budget check", () => {
  it("'around 15 grand' quoted verbatim reads as $15,000; a number that matches neither reading is still refused", () => {
    const transcript = "Need something reliable for commuting in Phoenix, around 15 grand, prefer a hybrid";
    expect(checkBudgetUserQuote({ maxUsd: 15_000, userQuote: "around 15 grand" }, transcript).ok).toBe(true);
    expect(checkBudgetUserQuote({ maxUsd: 150_000, userQuote: "around 15 grand" }, transcript)).toMatchObject({ ok: false, status: "mismatch" });
    expect(checkBudgetUserQuote({ maxUsd: 15_000, userQuote: "about 15 grand" }, transcript)).toMatchObject({ ok: false, status: "fabricated" });
  });
  it("in-search progress is counted from the journal, never a tool's internal summary", () => {
    const line = searchProgressLine({ journal: [{ kind: "tool", name: "search_listings", ok: true }, { kind: "tool", name: "get_safety_ratings", ok: true }], carsSeen: 40 });
    expect(line).toBe("Still searching — 1 search so far, 40 cars seen, 1 evidence lookup; checking more listings…");
    expect(line).not.toMatch(/available=|ok=\d|rejected|deferred/);
  });
});

describe("Find 19 root 4: EPA's own powertrain type decides", () => {
  it("a Prius row (model not named Hybrid, fuel Regular Gasoline, atvType Hybrid) is a hybrid", () => {
    expect(powertrainKindFromEpa({ fuelType: "Regular Gasoline", modelName: "Prius", atvType: "Hybrid" })).toBe("hev");
    expect(powertrainKindFromEpa({ fuelType: "Regular Gasoline", modelName: "Prius Prime", atvType: "Plug-in Hybrid" })).toBe("phev");
    const detail = parseFuelVehicleDetail({ id: "1", year: "2018", make: "Toyota", model: "Prius", fuelType: "Regular Gasoline", atvType: "Hybrid", comb08: "52", city08: "54", highway08: "50" });
    expect(detail?.atvType).toBe("Hybrid");
  });
});

describe("Find 19 root 5: the run page uses the chat card's words", () => {
  it("Negotiate is 'Negotiate', and brief limits read as plain words", () => {
    expect(verdictCopy("negotiate")).toBe("Negotiate");
    const view = { id: "run_3a86ed4a122e4ef4a689", kind: "find", phase: "finished", viewerIsOwner: false, permalink: "/run/x", note: "", clarifications: [], limits: [], verdict: "negotiate", confidence: "Low", confidenceReason: null, buyerMessage: null, creditsCharged: 1, failureReasons: [], steps: [], sources: [], listings: [], picks: [] } as unknown as RunView;
    expect(runReportModel(view).verdictLine).toBe("Negotiate");
    expect(shopperConstraintText({ key: "yearMin", value: "2015" })).toBe("2015 or newer");
    expect(shopperConstraintText({ key: "title", value: "clean title only" })).toBe("clean title only");
    expect(shopperConstraintText({ key: "milesMax", value: "100000" })).toBe("under 100,000 miles");
    const brief = { summary: "A commuter.", budget: { maxUsd: 15_000, userQuote: "15,000" }, zip: "85004", radiusMi: 50, hardConstraints: [{ key: "yearMin", value: "2015" }, { key: "title", value: "clean title only" }] } as unknown as ShopperBrief;
    expect(formatShopperBriefForPeople(brief)).toContain("You asked for: 2015 or newer; clean title only.");
  });
});

describe("Find 19 root 6: the Find chat has the same status poll as Flip", () => {
  it("the owner's peek reads the line the turn wrote; another account gets nothing", async () => {
    const kv = new MemoryKv();
    const session = { sessionId: "s19", userId: "u1", messages: [], checkpoint: null, status: "searching", pendingQuestion: null, pendingBrief: null, confirmedBrief: null, spendKey: "k", idempotencyKey: "i", reserved: false, charged: false, result: null, error: null, updatedAt: "" } as FindChatSession;
    await storeFindChatSession(kv, session);
    const status = chatProgressWriter(kv, "find:chat:progress:v1:s19");
    status.write("Still searching — 2 searches so far, 40 cars seen; checking more listings…");
    await new Promise((r) => setTimeout(r, 5));
    expect((await peekFindChatProgress(kv, "u1", "s19"))?.line).toMatch(/^Still searching — 2 searches/);
    expect(await peekFindChatProgress(kv, "u2", "s19")).toBeNull();
    await status.clear();
    expect((await peekFindChatProgress(kv, "u1", "s19"))?.line).toBeNull();
  });
});

describe("Find 19 root 7: Enter sends", () => {
  it("Enter submits the message; Shift+Enter does not", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, status: "ask", sessionId: "s", messages: [], question: "?" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Element.prototype.scrollIntoView = vi.fn();
    const { container } = render(<ServChat endpoint="/api/find/chat" onDone={() => {}} />);
    const box = container.querySelector("textarea")!;
    fireEvent.change(box, { target: { value: "A hybrid around 15 grand" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).message).toBe("A hybrid around 15 grand");
    vi.unstubAllGlobals();
  });
});
