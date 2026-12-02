// @vitest-environment jsdom
// Live Find 24 and 25 (prod #287, Dec 1 2026). Find 25 (run_2b904b2f156d4eca82f8, session 796757b5): the search saw
// 372 cars in 2 searches, then its 9th SERV call was refused with HTTP 402 ("Insufficient credits … your balance of
// $2.51"). The loop failed with error "serv_http", the timeout-only fallback did not apply, the chat said "a step took
// too long or could not be reached", and the run page said "found 279 cars; 279 passed … No cars matched this search".
// Find 24 (run_8a5f51edbfbf45c9800a) leftovers: no mpg on compared cards, recalls printed differently, the compared-car
// checks never shown, an Elantra SE priced off SEL Sport / Limited listings with a note saying the trim "name was
// missing", and the verify link hidden inside collapsed technical details.
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ServDecisionJournal } from "@/components/ServDecisionJournal";
import { formatSourcesCheckedItems } from "@/components/SourcesCheckedLine";
import { adjustComparableSet, unalignedTrimSentence } from "@/domain/adjusted-comparables";
import { assertBuyerSafeText } from "@/domain/find-buyer-copy";
import { failureCopy } from "@/domain/buyer-copy-table";
import { findCarCardLines, type FindCarCard } from "@/domain/find-car-card";
import { applyObservation, createRun } from "@/domain/run";
import { searchCountsLine } from "@/domain/search-outcome";
import { formatJournalProvenanceLines } from "@/domain/serv-decision-journal-copy";
import type { Listing } from "@/domain/types";
import { comparedEvidenceNote } from "@/server/find-compared-evidence";
import { findSearchFailureFallback, type FindAgentLoopResult } from "@/server/find-agent/loop";
import { FIND_REVIEW_CAPACITY_CARS } from "@/server/serv/graph-loop-evidence";
import { createFindAgentToolState } from "@/server/find-agent/tools";
import { SEARCH_FIELD_TOO_BROAD_MESSAGE } from "@/domain/buyer-facing-error";
import { plainSearchFailure } from "@/server/find-chat";
import { postServResponsesTurn, SERV_OUT_OF_CREDITS } from "@/server/serv/agent-chat-turn";

const listing = (vin: string): Listing =>
  ({ vin, year: 2020, make: "Honda", model: "Civic", trim: "Sport", priceUsd: 14_999, miles: 37_000, used: true }) as Listing;

function failed(error: string, message: string): FindAgentLoopResult {
  return {
    ok: false,
    agentMode: "tools",
    requestedMode: "tools",
    toolRounds: 24,
    verdictReached: false,
    error,
    message,
    journal: [{ kind: "tool", name: "search_listings", args: {}, summary: "search → 279 hits", ok: true }],
    knownVins: ["19XFC2F87LE212917"],
    featureRejections: [],
    featureFlags: [],
    servFeatures: null,
  } as never;
}

describe("Find 25: a SERV refusal after cars were found still reaches the review graph", () => {
  it("names SERV's HTTP 402 as out of credits and keeps SERV's own words for the journal", async () => {
    const fetchStub = (async () =>
      new Response(JSON.stringify({ error: { message: "Insufficient credits for this request" } }), { status: 402 })) as unknown as typeof fetch;
    const turn = await postServResponsesTurn({ apiKey: "k", baseUrl: "https://serv.example/v1", fetch: fetchStub, body: {} });
    expect(turn.ok).toBe(false);
    expect(turn.status).toBe(402);
    expect(turn.error).toContain(SERV_OUT_OF_CREDITS);
    expect(turn.error).toContain("Insufficient credits");
  });

  it("any search-agent failure after a confirmed brief with cars ends the loop without a pick (graph decides)", () => {
    for (const [error, message] of [
      ["serv_http", `${SERV_OUT_OF_CREDITS} Insufficient credits`],
      ["serv_http", "SERV tools call failed (HTTP 504)."],
      ["serv_timeout", "SERV did not answer within 210 seconds."],
    ] as const) {
      const state = createFindAgentToolState([listing("19XFC2F87LE212917"), listing("19XFC2F80LE000002")]);
      state.briefConfirmed = true;
      const out = findSearchFailureFallback(failed(error, message), { state, requestedMode: "tools" });
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      expect(out.verdict.picks).toEqual([]);
      expect(out.listingsByVin.size).toBe(2);
      const row = out.journal.at(-1)!;
      expect(row.kind === "tool" && row.name).toBe(error === "serv_timeout" ? "_serv_timeout" : "_search_agent_failed");
    }
  });

  it("does not send an oversized field or a review_capacity failure to the review graph", () => {
    const over = createFindAgentToolState(
      Array.from({ length: FIND_REVIEW_CAPACITY_CARS + 1 }, (_, i) =>
        listing(`19XFC2F80LE${String(i).padStart(6, "0")}`),
      ),
    );
    over.briefConfirmed = true;
    const skipped = findSearchFailureFallback(failed("serv_http", "SERV tools call failed (HTTP 502)."), {
      state: over,
      requestedMode: "tools",
    });
    expect(skipped.ok).toBe(false);
    expect(skipped).toMatchObject({ error: "serv_http" });

    const small = createFindAgentToolState([listing("19XFC2F87LE212917"), listing("19XFC2F80LE000002")]);
    small.briefConfirmed = true;
    const capacityFail = findSearchFailureFallback(failed("review_capacity_exceeded", "Refine your own search filters."), {
      state: small,
      requestedMode: "tools",
    });
    expect(capacityFail.ok).toBe(false);
    expect(capacityFail).toMatchObject({ error: "review_capacity_exceeded" });
  });

  it("an unconfirmed brief or an empty search still fails as before", () => {
    const empty = createFindAgentToolState([]);
    empty.briefConfirmed = true;
    expect(findSearchFailureFallback(failed("serv_http", "x"), { state: empty, requestedMode: "tools" }).ok).toBe(false);
    const unconfirmed = createFindAgentToolState([listing("19XFC2F87LE212917")]);
    expect(findSearchFailureFallback(failed("serv_http", "x"), { state: unconfirmed, requestedMode: "tools" }).ok).toBe(false);
  });

  it("tells the shopper the review service is out of credits, not that a step took too long", () => {
    const text = plainSearchFailure(`${SERV_OUT_OF_CREDITS} Insufficient credits for this request: your balance of $2.51`);
    expect(text).toMatch(/out of credits/);
    expect(text).not.toMatch(/took too long/);
    expect(text).not.toMatch(/\$2\.51|balance/);
  });

  it("never shows the graph's review-capacity instruction to the shopper", () => {
    const leaked =
      "612 cars meet the brief's hard limits, but the review can only finish 20 in time (2 batches of 10). Code does not rank or drop cars to fit. Refine your own search filters (you choose: sort, narrower radius, years, price band, or specific models) and search again until the eligible set is at most 20, or say that you cannot narrow further.";
    expect(plainSearchFailure(leaked)).toBe(SEARCH_FIELD_TOO_BROAD_MESSAGE);
    expect(plainSearchFailure(leaked, "review_capacity_exceeded")).toBe(SEARCH_FIELD_TOO_BROAD_MESSAGE);
    expect(plainSearchFailure("ok", "review_capacity_exceeded")).toBe(SEARCH_FIELD_TOO_BROAD_MESSAGE);
    expect(SEARCH_FIELD_TOO_BROAD_MESSAGE).not.toMatch(/review can only finish|Refine your own search filters|review_capacity|Code does not rank/);
  });

  it("treats the latest search as the review field, so a narrow follow-up can fit after a broad first search", () => {
    const over = createFindAgentToolState(
      Array.from({ length: FIND_REVIEW_CAPACITY_CARS + 5 }, (_, i) =>
        listing(`19XFC2F80LE${String(i).padStart(6, "0")}`),
      ),
    );
    over.briefConfirmed = true;
    over.latestSearchVins = [[...over.knownVins][0]!];
    const out = findSearchFailureFallback(failed("serv_http", "SERV tools call failed (HTTP 502)."), {
      state: over,
      requestedMode: "tools",
    });
    expect(out.ok).toBe(true);
  });
});

describe("Find 25: the stopped run page says what happened, with the chat's counts", () => {
  it("cars found then stopped is not 'No cars matched', and the count is the cars seen", () => {
    const run = createRun({ id: "run_x", ownerId: "u", kind: "find", inputs: { note: "commuter", clarifications: [], mode: "personal", vin: null, formEdits: null } });
    const counts = { searches: 2, providerFailures: 0, found: 372, passedLimits: 0, droppedByLimit: [], providerFailure: null, limitsChecked: false };
    const next = applyObservation(run, {
      listings: [],
      picks: [],
      queryCount: 25,
      searchCounts: counts,
      failureReasons: ["stopped_before_review"],
      terminal: true,
    });
    expect(next.phase).toBe("stopped");
    expect(next.failureReasons).toContain("stopped_before_review");
    expect(next.failureReasons).not.toContain("no_cars");
    expect(failureCopy("stopped_before_review")).toMatch(/found cars but stopped before they were reviewed/);
    const line = searchCountsLine(counts);
    expect(line).toMatch(/found 372 cars/);
    expect(line).not.toMatch(/passed the hard limits/);
  });

  it("a search that really returned no cars still says so", () => {
    const run = createRun({ id: "run_y", ownerId: "u", kind: "find", inputs: { note: "x", clarifications: [], mode: "personal", vin: null, formEdits: null } });
    const next = applyObservation(run, {
      listings: [],
      queryCount: 2,
      searchCounts: { searches: 2, providerFailures: 0, found: 0, passedLimits: 0, droppedByLimit: [], providerFailure: null },
      terminal: true,
    });
    expect(next.failureReasons).toContain("no_cars");
  });
});

describe("Find 24 leftovers", () => {
  it("names the comps whose trim could not be lined up instead of saying the name was missing", () => {
    const text = unalignedTrimSentence(["SEL Sport", "Limited", "SEL Convenience", "SEL Sport", "SEL Sport"], 6, "SE");
    expect(text).toBe(
      "5 of 6 similar listings have a trim that could not be lined up with this car's (named SEL Sport, Limited, SEL Convenience), so this estimate is rough. This car is listed as SE.",
    );
    expect(unalignedTrimSentence([null], 4, null)).toMatch(/1 of 4 similar listings has a trim .*1 with no trim name.*This car's trim name is missing/);
  });

  it("the Elantra comparison is labelled rough with the comps' trims named (live Find 24 comps)", () => {
    const base = { make: "Hyundai", model: "Elantra", accidentCount: 0, usageType: "Personal Use", cpo: false, oneOwner: false, ownerCount: 2 };
    const subject = { ...base, vin: "KMHLL4DG0SU015513", year: 2025, trim: "SE", priceUsd: 12_395, miles: 35_885 };
    const pool = [
      { vin: "KMHLL4DGXRU818047", year: 2024, trim: "SE", priceUsd: 12_994, miles: 37_803 },
      { vin: "KMHLM4DG1SU908884", year: 2025, trim: "SEL Sport", priceUsd: 20_920, miles: 16_597 },
      { vin: "KMHLP4DG3SU975543", year: 2025, trim: "Limited", priceUsd: 20_898, miles: 40_125 },
      { vin: "KMHLS4DG7SU001062", year: 2025, trim: "SEL Convenience", priceUsd: 20_920, miles: 25_230 },
      { vin: "KMHLM4DG8SU015322", year: 2025, trim: "SEL Sport", priceUsd: 20_990, miles: 18_677 },
      { vin: "KMHLM4DG9SU022537", year: 2025, trim: "SEL Sport", priceUsd: 20_895, miles: 34_875 },
    ].map((c) => ({ ...base, ...c }));
    const view = adjustComparableSet({ subject, pool });
    expect(view.trimUncertain).toBe(true);
    expect(view.methodNote).toMatch(/of \d+ similar listings have a trim that could not be lined up with this car's \(named SEL Sport, SEL Convenience\)/);
    expect(view.methodNote).toMatch(/This car is listed as SE\./);
    expect(view.methodNote).not.toMatch(/name was missing/);
    expect(assertBuyerSafeText(view.methodNote).ok).toBe(true);
  });

  it("recalls and complaints that answered differently print as two rows on the card, like the run page", () => {
    const sources = [{ source: "recalls_complaints", status: "checked", label: "Recalls & complaints", parts: { recalls: "unavailable", complaints: "checked" } }];
    const line = formatSourcesCheckedItems(sources);
    expect(line).toMatch(/^Recalls \(.+\) · Complaints \(.+\)$/);
    const card = { key: "K", title: "2025 Nissan Versa SV", factsLine: "$12,975", bodyLine: "Sedan", sources, noteConflicts: [], dossier: null } as unknown as FindCarCard;
    expect(findCarCardLines(card).at(-1)).toBe("Recalls (unavailable) · Complaints (checked)");
  });

  it("shows the checks code ran on the compared cars, naming cars rather than VINs", () => {
    const note = comparedEvidenceNote({ cars: 5, ran: [{ name: "get_fuel_economy", target: "2018 Mazda Mazda3", ok: true }], skipped: [] })!;
    const lines = formatJournalProvenanceLines([{ label: "Checks on compared cars", text: note }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toMatch(/fuel economy \(2018 Mazda Mazda3\)/);
  });

  it("the verify link is not hidden inside the collapsed technical details", () => {
    const { container } = render(
      <ServDecisionJournal agentVerdict={{ serv_steps: [{ decided: "Decided by the review graph", why: "x" }] } as never} verifyId="run_8a5f51edbfbf45c9800a" />,
    );
    const link = container.querySelector('a[href^="/verify"]');
    expect(link?.textContent).toBe("Check this saved decision");
    expect(link?.closest("details details")).toBeNull();
  });
});

describe("Find 24: every compared card carries its own checked facts", () => {
  it("a non-pick card shows its fact sheet (fuel economy) from the evidence the graph was given", async () => {
    const { buildFindCarCards } = await import("@/domain/find-car-card");
    const dossier = { keyFacts: [{ label: "Fuel economy (EPA)", value: "30–35 mpg combined", source: "FuelEconomy.gov (EPA)" }], sellerSaid: [], conflicts: [], notChecked: [] };
    const ranked = [
      { key: "A", vin: "A", year: 2020, make: "Honda", model: "Civic", priceUsd: 14_999, miles: 37_000 },
      { key: "B", vin: "B", year: 2025, make: "Nissan", model: "Versa", priceUsd: 12_975, miles: 46_811 },
    ];
    const cards = buildFindCarCards({
      bestDeal: { ranked, pick: ranked[0], choice: null } as never,
      verdict: null,
      offerPool: [],
      sourcesCheckedByVin: {},
      priceBadgeByVin: {},
      dossierByVin: { B: dossier as never },
    });
    expect(cards[1]!.dossier?.keyFacts[0]!.value).toBe("30–35 mpg combined");
  });
});
