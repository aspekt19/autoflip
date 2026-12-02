import { describe, expect, it } from "vitest";
import { watchCriteriaFromRunClarifications } from "./run-watch-criteria";

describe("watchCriteriaFromRunClarifications", () => {
  it("reads the Budget and Location lines Find chat stores on a run", () => {
    expect(
      watchCriteriaFromRunClarifications([
        "Budget $30,000 (“budget up to $30,000”)",
        "Location 75201 · 50 mi",
      ]),
    ).toEqual({ priceMax: 30_000, zip: "75201", radiusMiles: 50 });
  });

  it("returns null when the budget or ZIP is missing", () => {
    expect(watchCriteriaFromRunClarifications(["Location 75201 · 50 mi"])).toBeNull();
    expect(watchCriteriaFromRunClarifications(["Budget $30,000"])).toBeNull();
  });
});
