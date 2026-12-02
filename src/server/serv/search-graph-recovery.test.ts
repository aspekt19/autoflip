import { describe, expect, it } from "vitest";
import { canTriageAfterSearchGraphFailure, searchStoppedEarlyNote, SEARCH_STOPPED_EARLY_SHOPPER } from "./search-graph-recovery";
import { buildSearchTriageInput, compactSearchTriageRows, confirmedBriefText } from "./search-triage-graph";

describe("search graph recovery after a failed run", () => {
  it("recovers only during search when eligible cars were already gathered", () => {
    expect(canTriageAfterSearchGraphFailure({ step: "search", eligibleCount: 38 })).toBe(true);
    expect(canTriageAfterSearchGraphFailure({ step: "search", eligibleCount: 0 })).toBe(false);
    expect(canTriageAfterSearchGraphFailure({ step: "intake", eligibleCount: 38 })).toBe(false);
    expect(canTriageAfterSearchGraphFailure({ step: "verdict", eligibleCount: 38 })).toBe(false);
  });

  it("sends search_stopped_early to R_TRIAGE and keeps confirmed_brief a string and cars an array", () => {
    const brief = { facts: { zip: "75201" }, limits: {} };
    const stopped = searchStoppedEarlyNote(38);
    const built = buildSearchTriageInput({
      product: "resale",
      brief,
      rows: compactSearchTriageRows([
        { vin: "VIN1", year: 2018, make: "Honda", model: "Civic", miles: 1, priceUsd: 1 } as never,
      ]),
      maxPicks: 16,
      searchStoppedEarly: stopped,
    });
    const request = JSON.parse(built.request) as {
      confirmed_brief: unknown;
      cars: unknown;
      search_stopped_early: { reason: string; message: string; cars_gathered: number };
    };
    expect(typeof request.confirmed_brief).toBe("string");
    expect(request.confirmed_brief).toBe(confirmedBriefText(brief));
    expect(Array.isArray(request.cars)).toBe(true);
    expect(request.search_stopped_early).toEqual(stopped);
    expect(request.search_stopped_early.message).toBe(SEARCH_STOPPED_EARLY_SHOPPER);
  });
});
