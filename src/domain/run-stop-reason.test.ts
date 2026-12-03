import { describe, expect, it } from "vitest";
import { applyObservation, createRun, toRunView } from "./run";
import { buildSearchTriageInput, compactSearchTriageRows } from "@/server/serv/search-triage-graph";
import { searchCountsLine } from "./search-outcome";
import type { Listing } from "./types";

const counts = { searches: 1, providerFailures: 0, found: 95, passedLimits: 76, droppedByLimit: [], providerFailure: null, limitsChecked: true, inventory: 76, comparisonBand: 19 } as never;

describe("a run that stopped before the review states the stop's own reason (live Resale a7e1653f)", () => {
  const make = (message: string | null) => {
    const run = createRun({ id: "run_stop", ownerId: "u", kind: "resale", inputs: { note: "flip", clarifications: [], mode: "flip", vin: null, formEdits: null } });
    return toRunView(
      applyObservation(run, { listings: [], picks: [], queryCount: 1, searchCounts: counts, failureReasons: ["stopped_before_review"], buyerMessage: message, terminal: true }),
      null,
    );
  };
  it("shows the graph's own words and which step stopped it, then the generic line", () => {
    const why = 'The triage graph kept no cars, so the screen graph and the final review were not run. Its own reason: "none of the supplied cars has adequate supporting evidence".';
    const view = make(why);
    expect(view.phase).toBe("stopped");
    expect(view.failureReasons).toContain("stopped_before_review");
    expect(view.buyerMessage).toContain("The triage graph kept no cars");
    expect(view.buyerMessage).toContain("none of the supplied cars has adequate supporting evidence");
  });
  it("does not repeat the search-count line the page already prints", () => {
    const line = searchCountsLine(counts);
    const view = make(`${line} The triage graph kept no cars.`);
    expect(view.buyerMessage).toContain("The triage graph kept no cars");
    expect(view.buyerMessage).not.toContain(line);
  });
  it("with no recorded reason the generic line stays as it was", () => {
    expect(make(null).buyerMessage ?? "").not.toMatch(/triage/i);
  });
});

describe("the triage request says what a missing price figure means", () => {
  const car = (vin: string): Listing => ({ vin, year: 2020, make: "Honda", model: "Accord", priceUsd: 12_000, miles: 40_000 }) as Listing;
  const rows = compactSearchTriageRows([car("1HGCV1F30LA000001"), car("1HGCV1F30LA000002")], new Map([["1HGCV1F30LA000001", { fairValueUsd: 14_000, profitMidUsd: 1_200 }]]));
  it("counts the cars with and without a price comparison and says missing is not zero", () => {
    const input = buildSearchTriageInput({ product: "resale", brief: { limits: {} }, rows, maxPicks: 16 });
    const text = JSON.stringify(input);
    expect(text).toMatch(/evidence_status/);
    expect(text).toMatch(/cars_without_price_comparison\\":1/);
    expect(text).toMatch(/not computed yet, not zero profit/);
  });
  it("is absent when every car has its comparison", () => {
    const priced = compactSearchTriageRows([car("1HGCV1F30LA000001")], new Map([["1HGCV1F30LA000001", { fairValueUsd: 14_000, profitMidUsd: 1_200 }]]));
    expect(JSON.stringify(buildSearchTriageInput({ product: "resale", brief: {}, rows: priced, maxPicks: 16 }))).not.toMatch(/evidence_status/);
  });
});
