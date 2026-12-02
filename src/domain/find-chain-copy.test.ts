import { describe, expect, it } from "vitest";
import { findChainNoPickCopy, triagePickedFromJournal } from "./find-chain-copy";

describe("findChainNoPickCopy", () => {
  it("does not claim the search found nothing when 113 cars passed and the shortlist was invalid (Find #9)", () => {
    const copy = findChainNoPickCopy({
      found: 113,
      passedLimits: 113,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "invalid",
    });
    expect(copy.objection).toMatch(/found 113 cars that met the brief/i);
    expect(copy.objection).toMatch(/triage graph kept 20 cars/i);
    expect(copy.objection).toMatch(/did not return a valid shortlist/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
    expect(copy.why).not.toMatch(/search loop had no shortlist/i);
  });

  it("states a real nothing-fits shortlist after cars were found, including the graph's reason", () => {
    const copy = findChainNoPickCopy({
      found: 113,
      passedLimits: 113,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "nothing_fits",
      shortlistReason: "Expected cars and judgments arrays.",
    });
    expect(copy.objection).toMatch(/found 113 cars/);
    expect(copy.objection).toMatch(/shortlist graph returned no cars: Expected cars and judgments arrays/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
    expect(copy.objection).not.toMatch(/explained why nothing fit/i);
  });

  it("does not claim the graph explained why nothing fit when no reason was given", () => {
    const copy = findChainNoPickCopy({
      found: 120,
      passedLimits: 120,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "nothing_fits",
    });
    expect(copy.objection).toMatch(/returned no cars, without a written reason/i);
    expect(copy.objection).not.toMatch(/explained why/i);
  });

  it("says the shortlist graph's script failed and does not call that nothing-fits", () => {
    const copy = findChainNoPickCopy({
      found: 120,
      passedLimits: 120,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "script_error",
    });
    expect(copy.objection).toMatch(/found 120 cars that met the brief/i);
    expect(copy.objection).toMatch(/triage graph kept 20 cars/i);
    expect(copy.objection).toMatch(/shortlist graph's script failed/i);
    expect(copy.objection).not.toMatch(/returned no cars/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
  });

  it("credits an empty triage to the triage graph, not the screen graph or a failed search", () => {
    const copy = findChainNoPickCopy({
      found: 120,
      passedLimits: 120,
      triagePicked: 0,
      shortlistCount: 0,
      shortlistStatus: "triage_empty",
    });
    expect(copy.objection).toMatch(/found 120 cars that met the brief/i);
    expect(copy.objection).toMatch(/triage graph kept no cars/i);
    expect(copy.objection).toMatch(/screen graph and the final review were not run/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
    expect(copy.objection).not.toMatch(/did not return a valid shortlist/i);
  });

  it("says the triage graph failed with an unbilled 502 and does not claim no cars matched", () => {
    const copy = findChainNoPickCopy({
      found: 118,
      passedLimits: 118,
      triagePicked: null,
      shortlistCount: 0,
      shortlistStatus: "triage_failed",
      triageFailure: "unbilled_502",
    });
    expect(copy.objection).toMatch(/found 118 cars that met the brief/i);
    expect(copy.objection).toMatch(/triage graph failed \(unbilled 502\)/i);
    expect(copy.objection).toMatch(/no verdict was made/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
    expect(copy.objection).not.toMatch(/0 passed the hard limits/i);
    expect(copy.objection).not.toMatch(/kept no cars/i);
  });

  it("says the search found no cars only when none passed", () => {
    const copy = findChainNoPickCopy({
      found: 0,
      passedLimits: 0,
      triagePicked: 0,
      shortlistCount: 0,
      shortlistStatus: "not_run",
    });
    expect(copy.objection).toMatch(/search found no cars that meet the brief/i);
  });

  it("says the screen graph is not configured after triage, and does not call that nothing-fits", () => {
    const copy = findChainNoPickCopy({
      found: 120,
      passedLimits: 120,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "unconfigured",
    });
    expect(copy.objection).toMatch(/found 120 cars that met the brief/i);
    expect(copy.objection).toMatch(/triage graph kept 20 cars/i);
    expect(copy.objection).toMatch(/screen graph is not configured/i);
    expect(copy.objection).not.toMatch(/returned no cars/i);
  });

  it("reads the triage picked count from the journal", () => {
    expect(
      triagePickedFromJournal([
        { kind: "tool", name: "search_listings", args: { resultCount: 113 } },
        { kind: "tool", name: "search_triage", args: { cars: 113, picked: 20, skipped: false } },
      ]),
    ).toBe(20);
  });
});
