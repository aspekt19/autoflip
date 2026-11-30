import { fixtureIdentity } from "@/io/vin-identity.test-support";
import { describe, expect, it } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import {
  excludeImplausiblyPriced,
  filterByFindHardConstraints,
  findEligibilityContextFrom,
  findHardConstraintRejection,
  implausiblePriceReason,
  listingMeetsFindHardConstraints,
} from "./find-hard-eligibility";

const sedan = {
  vin: "JTDEPMAE1N3007256",
  year: 2022,
  make: "Toyota",
  model: "Corolla",
  bodyStyle: "Car",
  style: "Sedan",
  priceUsd: 12_499,
  miles: 42_000,
  distanceMiles: 10,
  accidentCount: 1,
};

const jeep = {
  vin: "1C4RJEBG3LC366749",
  year: 2020,
  make: "Jeep",
  model: "Grand Cherokee",
  bodyStyle: "SUV",
  style: "SUV",
  priceUsd: 13_995,
  miles: 99_131,
  distanceMiles: 17,
  accidentCount: null,
};

const brief = {
  summary: "Used sedan near Dallas",
  budget: { maxUsd: 15_000, userQuote: "$15,000" },
  zip: "75201",
  radiusMi: 50,
  notes: null,
  hardConstraints: [
    { key: "body", value: "sedan" },
    { key: "milesMax", value: "under 100,000 miles" },
  ],
  limits: briefLimits({ judged: ["sedan"], milesMax: 100_000 }),
};

describe("listingMeetsFindHardConstraints", () => {
  const ctx = findEligibilityContextFrom({ brief });

  it("reads the mileage limit from the confirmed brief; body is never a code limit (judged by SERV)", () => {
    expect("bodyStyle" in ctx).toBe(false);
    expect(ctx.milesMax).toBe(100_000);
    expect(ctx.budgetUsd).toBe(15_000);
    expect(ctx.maxRadiusMi).toBe(50);
  });

  it("a sedan wish never filters by body: an SUV, an unknown body and a coupe all reach the screening model", () => {
    expect(listingMeetsFindHardConstraints(sedan, ctx)).toBe(true);
    expect(listingMeetsFindHardConstraints(jeep, ctx)).toBe(true);
    expect(findHardConstraintRejection({ ...jeep, bodyStyle: null, style: null }, ctx)).toBeNull();
    for (const style of ["2D Coupe", "4D Hatchback", "4D Wagon", "Convertible"]) {
      expect(findHardConstraintRejection({ ...sedan, bodyStyle: "Car", style }, ctx), style).toBeNull();
    }
  });

  it("rejects a known over-budget, over-miles, or out-of-radius listing", () => {
    expect(listingMeetsFindHardConstraints({ ...sedan, priceUsd: 16_000 }, ctx)).toBe(false);
    expect(listingMeetsFindHardConstraints({ ...sedan, miles: 120_000 }, ctx)).toBe(false);
    expect(listingMeetsFindHardConstraints({ ...sedan, distanceMiles: 80 }, ctx)).toBe(false);
  });

  it("does not reject missing price, miles, or distance", () => {
    expect(listingMeetsFindHardConstraints({ ...sedan, priceUsd: null }, ctx)).toBe(true);
    expect(listingMeetsFindHardConstraints({ ...sedan, miles: null }, ctx)).toBe(true);
    expect(listingMeetsFindHardConstraints({ ...sedan, distanceMiles: null }, ctx)).toBe(true);
  });
});

describe("price sanity (placeholder asks)", () => {
  const ctx = findEligibilityContextFrom({ brief });
  const charger = { ...sedan, vin: "2C3CDXBG5LH000001", year: 2020, make: "Dodge", model: "Charger", priceUsd: 1 };
  const legacy = { ...sedan, vin: "4S3BWAN67P3000002", year: 2023, make: "Subaru", model: "Legacy", priceUsd: 220 };

  it("rejects a $1 Charger and a $220 2023 Legacy through the one shared rule", () => {
    expect(findHardConstraintRejection(charger, ctx)).toBe("price_implausible");
    expect(findHardConstraintRejection(legacy, ctx)).toBe("price_implausible");
    expect(filterByFindHardConstraints([sedan, charger, legacy], ctx).map((row) => row.vin)).toEqual([sedan.vin]);
    // Even with no brief at all (no budget, no body): the rule is not tied to a confirmed constraint.
    expect(findHardConstraintRejection(charger, findEligibilityContextFrom({}))).toBe("price_implausible");
  });

  it("uses the model year: a recent car under the floor is out, an old cheap car is a real ask", () => {
    expect(implausiblePriceReason({ priceUsd: 3_000, year: 2024 }, 2026)).toBe("below_floor");
    expect(implausiblePriceReason({ priceUsd: 1_500, year: 2008 }, 2026)).toBeNull();
    expect(implausiblePriceReason({ priceUsd: 999, year: 2008 }, 2026)).toBe("placeholder");
  });

  it("compares with the comp fair value when it is known", () => {
    expect(implausiblePriceReason({ priceUsd: 2_500, year: 2018, fairValueUsd: 20_000 }, 2026)).toBe("below_comps");
    expect(implausiblePriceReason({ priceUsd: 14_000, year: 2018, fairValueUsd: 20_000 }, 2026)).toBeNull();
  });

  it("never rejects an unknown price and never rewrites a price", () => {
    expect(findHardConstraintRejection({ ...sedan, priceUsd: null }, ctx)).toBeNull();
    const rows = [sedan, { ...sedan, vin: "X", priceUsd: null }, charger];
    const kept = excludeImplausiblyPriced(rows);
    expect(kept.map((row) => row.priceUsd)).toEqual([12_499, null]);
  });
});

import check8 from "@/server/find-agent/fixtures/prod-check8-b50f0b05.json";
import check9 from "@/server/find-agent/fixtures/prod-check9-288b611f.json";

describe("earlier Find fixtures (checks 8 and 9): body is judged, never filtered", () => {
  it("check 8: with only a sedan wish, no car is rejected for its body", () => {
    const ctx = findEligibilityContextFrom({ brief: { ...(check8.brief as object), limits: briefLimits({ judged: ["sedan"] }) } as never });
    const rows = check8.listings as unknown as Array<Parameters<typeof findHardConstraintRejection>[0]>;
    for (const l of rows) {
      const reason = findHardConstraintRejection({ ...l, miles: null, priceUsd: null, distanceMiles: null }, ctx);
      expect(reason === "body" || reason === "body_unknown", `${l.model} ${l.bodyStyle}`).toBe(false);
    }
  });

  it("check 9: every shortlisted car passes code eligibility", () => {
    const ctx = findEligibilityContextFrom({ brief: { ...(check9.confirmedBrief as object), limits: briefLimits({ judged: ["sedan"] }) } as never });
    for (const car of check9.shortlist as Array<{ key: string; year: number; make: string; model: string }>) {
      const row = { vin: car.key, year: car.year, make: car.make, model: car.model, bodyStyle: "Car", style: "4D Sedan" };
      expect(findHardConstraintRejection(row, ctx), car.model).toBeNull();
    }
  });
});
