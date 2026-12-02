import { describe, expect, it } from "vitest";
import type { Listing } from "@/domain/types";
import { listingToCard } from "./tools";

describe("listingToCard ids", () => {
  it("copies vin onto id, key and car_id so a graph can cite car_id", () => {
    const vin = "3VWBM7BU0RM059367";
    const card = listingToCard({
      vin,
      year: 2024,
      make: "Volkswagen",
      model: "Jetta",
      trim: "Sport",
      miles: 12837,
      priceUsd: 14990,
      city: "Phoenix",
      state: "AZ",
      zip: "85040",
      dealer: "Expo Auto Sales",
      vdp: "https://expocarsales.com/vdp/example",
      primaryImage: null,
      carfaxUrl: null,
      used: true,
      cpo: false,
      accidentCount: null,
      oneOwner: null,
      ownerCount: null,
      usageType: null,
      fuel: "Gasoline",
      engine: null,
      drivetrain: "FWD",
      bodyStyle: "Sedan",
      distanceMiles: 3,
      latitude: null,
      longitude: null,
      removedAt: null,
      source: "autodev",
    } as Listing);
    expect(card?.vin).toBe(vin);
    expect(card?.id).toBe(vin);
    expect(card?.key).toBe(vin);
    expect(card?.car_id).toBe(vin);
  });
});
