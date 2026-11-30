import { describe, expect, it } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import { splitConstraintList, nameKey } from "./constraint-list";
import { findEligibilityContextFrom, findHardConstraintRejection, pickGateRejection } from "./find-hard-eligibility";
import { wantedBodyClasses } from "./body-style";
import { briefTargetProfitUsd } from "./brief-target-profit";

describe("splitConstraintList", () => {
  it("splits a free-text list on punctuation and list words", () => {
    expect(splitConstraintList("Honda, Toyota or Mazda")).toEqual(["Honda", "Toyota", "Mazda"]);
    expect(splitConstraintList("SUV or minivan")).toEqual(["SUV", "minivan"]);
    expect(splitConstraintList("a Honda / Toyota & Mazda")).toEqual(["Honda", "Toyota", "Mazda"]);
    expect(splitConstraintList("Honda, Honda")).toEqual(["Honda"]);
    expect(splitConstraintList("  ")).toEqual([]);
  });
  it("keeps a name with its own punctuation whole", () => {
    expect(nameKey("Mercedes-Benz")).toBe(nameKey("mercedes benz"));
  });
});

const brief = {
  summary: "Honda, Toyota or Mazda sedan near Dallas",
  budget: { maxUsd: 15_000, userQuote: "up to $15,000" },
  zip: "75201",
  radiusMi: 40,
  notes: null,
  hardConstraints: [
    { key: "make", value: "Honda, Toyota or Mazda" },
    { key: "body", value: "sedan" },
    { key: "mileage", value: "Under 110,000 miles" },
    { key: "minimum_net_profit", value: "$1,200 after costs" },
  ],
  limits: briefLimits({ makes: ["Honda", "Toyota", "Mazda"], judged: ["sedan"], milesMax: 110_000, minProfitUsd: 1200 }),
};
const car = (make: string, over: Record<string, unknown> = {}) => ({
  vin: "1HGCV1F30LA000001",
  year: 2020,
  make,
  model: "Any",
  bodyStyle: "Sedan",
  style: "Sedan",
  priceUsd: 12_000,
  miles: 50_000,
  distanceMiles: 10,
  accidentCount: 0,
  ...over,
});

describe("a list of makes in the brief", () => {
  const ctx = findEligibilityContextFrom({ need: null, brief });
  it("accepts a car of any named make and rejects another", () => {
    for (const make of ["Honda", "Toyota", "Mazda", "TOYOTA"]) expect(findHardConstraintRejection(car(make), ctx)).toBeNull();
    expect(findHardConstraintRejection(car("Ford"), ctx)).toBe("make");
  });
  it("the loop's pick gate sees the same rejection", () => {
    expect(pickGateRejection(car("Ford"), ctx)).toBe("make");
    expect(pickGateRejection(car("Honda"), ctx)).toBeNull();
  });
});

describe("a list of body styles", () => {
  it("'SUV or minivan' wants both classes", () => {
    expect(wantedBodyClasses("SUV or minivan")).toEqual(expect.arrayContaining(["suv", "van"]));
  });
  it("a body wish is judged, not filtered: a van, an SUV and a sedan all pass code eligibility", () => {
    const ctx = findEligibilityContextFrom({
      need: null,
      brief: { ...brief, hardConstraints: [{ key: "body", value: "SUV or minivan" }], limits: briefLimits({ judged: ["SUV or minivan"] }) },
    });
    const van = car("Chrysler", { bodyStyle: "Minivan", style: "Passenger Minivan" });
    const suv = car("Chevrolet", { bodyStyle: "SUV", style: "4dr SUV" });
    expect(findHardConstraintRejection(van, ctx)).toBeNull();
    expect(findHardConstraintRejection(suv, ctx)).toBeNull();
    expect(findHardConstraintRejection(car("Toyota"), ctx)).not.toBe("body");
  });
});

describe("the profit the brief asked for", () => {
  it("reads the number from the confirmed brief's structured limits", () => {
    expect(briefTargetProfitUsd(brief)).toBe(1200);
    expect(briefTargetProfitUsd({ limits: briefLimits({ minProfitUsd: 2000 }) })).toBe(2000);
  });
  it("is null when the brief sets none, and never reads the number out of a row's words", () => {
    expect(briefTargetProfitUsd({ limits: briefLimits({ makes: ["Honda"] }) })).toBeNull();
    expect(briefTargetProfitUsd({ hardConstraints: [{ key: "profit", value: "at least 2k" }] } as never)).toBeNull();
    expect(briefTargetProfitUsd(null)).toBeNull();
  });
});
