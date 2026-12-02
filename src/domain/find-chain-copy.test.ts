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

  it("states a real nothing-fits shortlist after cars were found", () => {
    const copy = findChainNoPickCopy({
      found: 113,
      passedLimits: 113,
      triagePicked: 20,
      shortlistCount: 0,
      shortlistStatus: "nothing_fits",
    });
    expect(copy.objection).toMatch(/found 113 cars/);
    expect(copy.objection).toMatch(/shortlist graph returned no cars/i);
    expect(copy.objection).not.toMatch(/search found no cars that meet the brief/i);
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

  it("reads the triage picked count from the journal", () => {
    expect(
      triagePickedFromJournal([
        { kind: "tool", name: "search_listings", args: { resultCount: 113 } },
        { kind: "tool", name: "search_triage", args: { cars: 113, picked: 20, skipped: false } },
      ]),
    ).toBe(20);
  });
});
