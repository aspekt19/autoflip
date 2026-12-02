import { describe, expect, it } from "vitest";
import type { Listing } from "@/domain/types";
import { searchCountsLine, searchFinishedLine } from "@/domain/search-outcome";
import {
  checkGraphRoundBounds,
  graphChainSlots,
  isChainGraphSlot,
  searchCountsFromHardLimits,
  trailRowsAreChainSlots,
} from "./mode-graph-chain";

describe("shared graph chain slots and bounds", () => {
  it("names the agreed slots for every mode", () => {
    expect(graphChainSlots("find")).toEqual(["F_INTAKE", "F_SEARCH", "F_TRIAGE", "F_SHORTLIST", "F_DECIDE"]);
    expect(graphChainSlots("resale")).toEqual(["R_INTAKE", "R_SEARCH", "R_TRIAGE", "R_SCREEN", "R_DECIDE"]);
    expect(graphChainSlots("radar")).toEqual(["D_TRIAGE", "D_ALERT"]);
    expect(graphChainSlots("check")).toEqual(["C_CHECK"]);
  });

  it("accepts a Find trail of one row per slot, and rejects a 24-run select loop", () => {
    const okTrail = [
      { graphName: "F_INTAKE", responseId: "resp_intake", callKind: "new" as const },
      { graphName: "F_SEARCH", responseId: "resp_search", callKind: "new" as const },
      { graphName: "F_TRIAGE", responseId: "resp_triage", callKind: "new" as const },
      { graphName: "F_SHORTLIST", responseId: "resp_screen", callKind: "new" as const },
      { graphName: "F_DECIDE", responseId: "resp_decide", callKind: "new" as const },
    ];
    expect(trailRowsAreChainSlots("find", okTrail)).toBe(true);
    expect(okTrail.every((row) => isChainGraphSlot("find", row.graphName))).toBe(true);

    const find8Loop = Array.from({ length: 24 }, (_, i) => ({
      graphName: "F_SHORTLIST",
      callKind: "new" as const,
      runId: `run_${i}`,
    }));
    expect(checkGraphRoundBounds("find", [{ graphName: "F_SHORTLIST", newRuns: 24, resumes: 0 }]).ok).toBe(false);
    expect(checkGraphRoundBounds("find", [{ graphName: "F_SHORTLIST", newRuns: 24, resumes: 0 }]).error).toMatch(
      /at most 2/,
    );
    expect(
      checkGraphRoundBounds("find", [
        { graphName: "F_SEARCH", newRuns: 1, resumes: 1 },
        { graphName: "F_TRIAGE", newRuns: 2, resumes: 0 },
        { graphName: "F_SHORTLIST", newRuns: 1, resumes: 1 },
        { graphName: "F_DECIDE", newRuns: 1, resumes: 0 },
      ]).ok,
    ).toBe(true);
    // A bare select step is not a chain slot.
    expect(isChainGraphSlot("find", "select")).toBe(false);
    expect(trailRowsAreChainSlots("find", find8Loop)).toBe(true); // names are valid, but the bound fails above
  });

  it("accepts a Resale trail of the five slots and the Radar / Check slots", () => {
    expect(
      trailRowsAreChainSlots("resale", [
        { graphName: "R_INTAKE" },
        { graphName: "R_SEARCH" },
        { graphName: "R_TRIAGE" },
        { graphName: "R_DECIDE" },
      ]),
    ).toBe(true);
    expect(checkGraphRoundBounds("resale", [{ graphName: "R_SCREEN", newRuns: 8, resumes: 0 }]).ok).toBe(false);
    expect(trailRowsAreChainSlots("radar", [{ graphName: "D_TRIAGE" }, { graphName: "D_ALERT" }])).toBe(true);
    expect(trailRowsAreChainSlots("check", [{ graphName: "C_CHECK", responseId: "resp_check" }])).toBe(true);
    expect(trailRowsAreChainSlots("find", [{ graphName: "select" }])).toBe(false);
    expect(trailRowsAreChainSlots("find", [])).toBe(false);
  });
});

describe("searchCountsFromHardLimits", () => {
  function car(partial: Partial<Listing> & Pick<Listing, "vin" | "priceUsd">): Listing & { marketBand?: "inventory" | "comps" } {
    return {
      year: 2022,
      make: "Honda",
      model: "CR-V",
      trim: null,
      miles: 30_000,
      city: "Dallas",
      state: "TX",
      zip: "75201",
      dealer: null,
      vdp: null,
      primaryImage: null,
      carfaxUrl: null,
      used: true,
      cpo: null,
      accidentCount: null,
      oneOwner: null,
      ownerCount: null,
      usageType: null,
      fuel: null,
      engine: null,
      drivetrain: null,
      bodyStyle: "suv",
      latitude: null,
      longitude: null,
      removedAt: null,
      source: "autodev",
      ...partial,
    };
  }

  it("counts in-budget inventory as found and does not report 0 passed when 116 cars passed (Find#8 copy bug)", () => {
    const inventory = Array.from({ length: 116 }, (_, i) =>
      car({ vin: `INV${String(i).padStart(14, "0")}`, priceUsd: 20_000 + i, marketBand: "inventory" }),
    );
    const comps = Array.from({ length: 20 }, (_, i) =>
      car({ vin: `CMP${String(i).padStart(14, "0")}`, priceUsd: 30_500, marketBand: "comps" }),
    );
    const counts = searchCountsFromHardLimits({
      journal: [{ kind: "tool", name: "search_listings", ok: true, resultCount: 136 }],
      listings: [...inventory, ...comps],
      eligibility: { budgetUsd: 30_000, maxRadiusMi: 50, milesMax: 59_999 },
    });
    expect(counts.found).toBe(116);
    expect(counts.passedLimits).toBe(116);
    expect(counts.passedLimits).not.toBe(0);
    expect(counts.comparisonBand).toBe(20);
    expect(counts.droppedByLimit).toEqual([]);
  });

  it("the shopper line counts 140 seen as 120 in budget plus 20 comparison-band cars, not as 20 left out", () => {
    const inventory = Array.from({ length: 120 }, (_, i) =>
      car({ vin: `INV${String(i).padStart(14, "0")}`, priceUsd: 20_000 + i, marketBand: "inventory" }),
    );
    const comps = Array.from({ length: 20 }, (_, i) =>
      car({ vin: `CMP${String(i).padStart(14, "0")}`, priceUsd: 30_500, marketBand: "comps" }),
    );
    const journal = [
      { kind: "tool", name: "search_listings", ok: true, resultCount: 54 },
      { kind: "tool", name: "search_listings", ok: true, resultCount: 20 },
    ];
    const counts = searchCountsFromHardLimits({
      journal,
      listings: [...inventory, ...comps],
      eligibility: { budgetUsd: 30_000, maxRadiusMi: 50, milesMax: 59_999 },
    });
    expect(searchCountsLine(counts)).toBe(
      "2 searches ran and found 140 cars (120 in budget, 20 similar listings just over the budget kept for comparison); 120 passed the hard limits.",
    );
    expect(searchCountsLine(counts)).not.toMatch(/left out: 20 priced over the budget/);
    expect(searchFinishedLine({ journal, carsSeen: 140, counts })).toBe(
      "Search finished: 140 cars seen in 2 searches (120 in budget, 20 similar listings just over the budget kept for comparison).",
    );
  });
});
