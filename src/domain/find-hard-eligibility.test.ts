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
  limits: briefLimits({ bodyStyle: "sedan", milesMax: 100_000 }),
};

describe("listingMeetsFindHardConstraints", () => {
  const ctx = findEligibilityContextFrom({ brief });

  it("reads body and mileage hard constraints from the confirmed brief", () => {
    expect(ctx.bodyStyle?.toLowerCase()).toBe("sedan");
    expect(ctx.milesMax).toBe(100_000);
    expect(ctx.budgetUsd).toBe(15_000);
    expect(ctx.maxRadiusMi).toBe(50);
  });

  it("rejects a known SUV when the brief has a hard sedan body, and keeps a sedan", () => {
    expect(listingMeetsFindHardConstraints(sedan, ctx)).toBe(true);
    expect(listingMeetsFindHardConstraints(jeep, ctx)).toBe(false);
    expect(filterByFindHardConstraints([sedan, jeep], ctx).map((row) => row.vin)).toEqual([sedan.vin]);
  });

  it("never accepts a listing whose body is unknown as a sedan; only the feed or the VIN decode can settle it", () => {
    const unknown = { ...jeep, bodyStyle: null, style: null };
    expect(listingMeetsFindHardConstraints(unknown, ctx)).toBe(false);
    expect(findHardConstraintRejection(unknown, ctx)).toBe("body_unknown");
    expect(findHardConstraintRejection({ ...unknown, bodyStyle: "Car" }, ctx)).toBe("body_unknown");
    // A model name settles nothing (no table). A Camry with no decode fails closed; its real vPIC decode passes it.
    const camry = { ...unknown, make: "Toyota", model: "Camry" };
    expect(findHardConstraintRejection(camry, ctx)).toBe("body_unknown");
    expect(findHardConstraintRejection({ ...camry, vehicleIdentity: null }, ctx)).toBe("body_unknown");
    expect(listingMeetsFindHardConstraints({ ...camry, vehicleIdentity: fixtureIdentity("4T1BF1FK5HU644745") }, ctx)).toBe(true);
    expect(findHardConstraintRejection({ ...camry, vehicleIdentity: fixtureIdentity("JTNK4RBE4K3029170") }, ctx)).toBe("body");
    // A decoded VIN writes its body class into bodyStyle.
    expect(listingMeetsFindHardConstraints({ ...unknown, bodyStyle: "Sedan/Saloon" }, ctx)).toBe(true);
  });

  it("rejects coupes, hatchbacks and wagons under a hard sedan limit", () => {
    for (const style of ["2D Coupe", "4D Hatchback", "4D Wagon", "Convertible"]) {
      expect(findHardConstraintRejection({ ...sedan, bodyStyle: "Car", style }, ctx), style).toBe("body");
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

describe("earlier Find fixtures (checks 8 and 9) under the canonical sedan limit", () => {
  // These prod briefs predate the structured limits; the model now states the sedan limit in limits.bodyStyle.
  it("check 8: the real Sentras/Elantras still pass; the Silverado and SUVs are still rejected", () => {
    const sedanCtx = findEligibilityContextFrom({ brief: { ...(check8.brief as object), limits: briefLimits({ bodyStyle: "sedan" }) } as never });
    const rows = check8.listings as unknown as Array<Parameters<typeof findHardConstraintRejection>[0]>;
    const body = rows.map((l) => [l.model, l.bodyStyle, findHardConstraintRejection({ ...l, miles: null, priceUsd: null, distanceMiles: null }, sedanCtx)] as const);
    const passed = body.filter(([, , r]) => r == null).map(([m]) => m);
    expect(passed.length).toBe(5);
    for (const [model, bodyStyle, reason] of body) {
      if (/Silverado|Cherokee|Murano/i.test(String(model))) expect(reason, `${model} ${bodyStyle}`).toBe("body");
    }
  });

  it("check 9: every shortlisted sedan is kept by the sedan limit", () => {
    const sedanCtx = findEligibilityContextFrom({ brief: { ...(check9.confirmedBrief as object), limits: briefLimits({ bodyStyle: "sedan" }) } as never });
    expect(sedanCtx.bodyStyle?.toLowerCase()).toBe("sedan");
    for (const car of check9.shortlist as Array<{ key: string; year: number; make: string; model: string }>) {
      const row = { vin: car.key, year: car.year, make: car.make, model: car.model, bodyStyle: "Car", style: "4D Sedan" };
      expect(findHardConstraintRejection(row, sedanCtx), car.model).toBeNull();
    }
  });
});
