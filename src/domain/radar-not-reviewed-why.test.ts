import { describe, expect, it } from "vitest";
import { honestRadarNotReviewedWhy } from "./radar-not-reviewed-why";

describe("honestRadarNotReviewedWhy", () => {
  it("rewrites the legacy did-not-finish card from a skipped review, and drops a retry promise when none is scheduled", () => {
    const stored =
      "Not reviewed — SERV verdict_decide did not finish (will retry on next Check). 2017 Chevrolet Malibu · $1,000. Facts: Unusually low price.";
    expect(honestRadarNotReviewedWhy(stored, false)).toBe(
      "Not reviewed — the review step did not run on that check. 2017 Chevrolet Malibu · $1,000. Facts: Unusually low price.",
    );
  });

  it("keeps an honest later why unchanged", () => {
    const why = "Not reviewed — Price evidence is incomplete.";
    expect(honestRadarNotReviewedWhy(why, true)).toBe(why);
  });
});
