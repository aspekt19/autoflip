import { describe, expect, it } from "vitest";
import {
  comparablesIndex,
  listingConflictsWithVinDecode,
  sameVehicleForComps,
  type VehicleIdentity,
} from "./vehicle-identity";

const solterra: VehicleIdentity = {
  make: "Subaru",
  model: "Solterra",
  year: 2023,
  series: null,
  trim: "Premium",
  bodyClass: null,
};

describe("listingConflictsWithVinDecode", () => {
  it("is silent when the listing and the decode name the same car", () => {
    expect(
      listingConflictsWithVinDecode({ year: 2023, make: "Subaru", model: "Solterra Premium" }, solterra),
    ).toBeNull();
  });

  it("reports a make and model conflict without a per-model rule", () => {
    const note = listingConflictsWithVinDecode(
      { year: 2023, make: "Toyota", model: "bZ4X" },
      solterra,
    );
    expect(note).toMatch(/listing says 2023 Toyota bZ4X/);
    expect(note).toMatch(/VIN decodes to 2023 Subaru Solterra/);
  });
});

describe("sameVehicleForComps / comparablesIndex", () => {
  const decodedSolterra = {
    vin: "SUB1",
    year: 2023,
    make: "Toyota",
    model: "bZ4X",
    priceUsd: 20_000,
    vehicleIdentity: solterra,
  };
  const undecodedBz4x = {
    vin: "TOY1",
    year: 2023,
    make: "Toyota",
    model: "bZ4X",
    priceUsd: 200_939,
    vehicleIdentity: undefined,
  };
  const undecodedSolterra = {
    vin: "SUB2",
    year: 2023,
    make: "Subaru",
    model: "Solterra",
    priceUsd: 28_000,
    vehicleIdentity: undefined,
  };
  const decodedSolterraPeer = {
    vin: "SUB3",
    year: 2024,
    make: "Subaru",
    model: "Solterra",
    priceUsd: 32_000,
    vehicleIdentity: solterra,
  };

  it("does not treat an undecoded listing of the advertised make/model as a comp for a differently decoded VIN", () => {
    expect(sameVehicleForComps(decodedSolterra, undecodedBz4x)).toBe(false);
    expect(sameVehicleForComps(decodedSolterra, undecodedSolterra)).toBe(true);
    expect(sameVehicleForComps(decodedSolterra, decodedSolterraPeer)).toBe(true);
    const comps = comparablesIndex([decodedSolterra, undecodedBz4x, undecodedSolterra, decodedSolterraPeer])(
      decodedSolterra,
    );
    expect(comps.map((row) => row.vin).sort()).toEqual(["SUB1", "SUB2", "SUB3"]);
  });
});
