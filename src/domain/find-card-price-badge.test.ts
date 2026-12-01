import { describe, expect, it } from "vitest";
import { NOT_ENOUGH_SIMILAR_CARS } from "./price-evaluation";
import { findCardPriceBadge } from "./find-card-price-badge";

const focus = {
  vin: "1FADP3F20GL219352",
  year: 2016,
  make: "Ford",
  model: "Focus",
  trim: "SE",
  priceUsd: 6999,
  miles: 90439,
};

describe("findCardPriceBadge", () => {
  it("labels unknown when fair value cannot be computed from too few comps", () => {
    const badge = findCardPriceBadge(focus, [focus]);
    expect(badge.label).toBe(NOT_ENOUGH_SIMILAR_CARS);
    expect(badge.tone).toBe("unknown");
    expect(badge.fairValueUsd).toBeNull();
    expect(badge.label).not.toBe("Fair price");
  });

  it("keeps a Fair price label only when code math has a fair value", () => {
    const pool = [
      focus,
      { vin: "1FADP3F21GL200001", year: 2016, make: "Ford", model: "Focus", trim: "SE", priceUsd: 6800, miles: 90000 },
      { vin: "1FADP3F22GL200002", year: 2016, make: "Ford", model: "Focus", trim: "SE", priceUsd: 7200, miles: 88000 },
      { vin: "1FADP3F23GL200003", year: 2015, make: "Ford", model: "Focus", trim: "SE", priceUsd: 6500, miles: 95000 },
    ];
    const badge = findCardPriceBadge(focus, pool);
    expect(badge.fairValueUsd).not.toBeNull();
    expect(badge.tone === "unknown").toBe(false);
    expect(["Good price", "Fair price", "High price"]).toContain(badge.label);
  });

  it("withholds a fair value when the VIN decode names a different make and model than the listing", () => {
    const listed = {
      ...focus,
      make: "Toyota",
      model: "bZ4X",
      year: 2023,
      priceUsd: 20_000,
      vehicleIdentity: { make: "Subaru", model: "Solterra", year: 2023, series: null, trim: "Premium", bodyClass: null },
    };
    const pool = [
      listed,
      { vin: "JTMEB3FV0P0000001", year: 2023, make: "Toyota", model: "bZ4X", priceUsd: 200_939, miles: 10_000 },
      { vin: "JTMEB3FV0P0000002", year: 2023, make: "Toyota", model: "bZ4X", priceUsd: 199_000, miles: 12_000 },
      { vin: "JTMEB3FV0P0000003", year: 2024, make: "Toyota", model: "bZ4X", priceUsd: 210_000, miles: 8_000 },
    ];
    const badge = findCardPriceBadge(listed, pool);
    expect(badge.fairValueUsd).toBeNull();
    expect(badge.label).toBe(NOT_ENOUGH_SIMILAR_CARS);
    expect(badge.sampleNote).toMatch(/VIN decodes to 2023 Subaru Solterra/);
    expect(badge.sampleNote).toMatch(/listing says 2023 Toyota bZ4X/);
  });
});
