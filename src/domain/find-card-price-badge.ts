import { listingConflictsWithVinDecode, type VehicleIdentity } from "./vehicle-identity";
import { priceBadge, type PriceBadge } from "./price-badge";
import { NOT_ENOUGH_SIMILAR_CARS } from "./price-evaluation";
import type { Listing } from "./types";

/** Loose car row from a Find shortlist or offer pool. */
export type FindCardCar = {
  vin?: string | null;
  year: number;
  make: string;
  model: string;
  trim?: string | null;
  priceUsd?: number | null;
  miles?: number | null;
  accidentCount?: number | null;
  /** Past use and owners change the comparison (a rental-history car is priced against its own kind); keep them. */
  usageType?: string | null;
  ownerCount?: number | null;
  oneOwner?: boolean | null;
  cpo?: boolean | null;
  fuel?: string | null;
  engine?: string | null;
  drivetrain?: string | null;
  bodyStyle?: string | null;
  titleBrand?: string | null;
  createdAt?: string | null;
  /** The VIN decode the car was ranked under; the badge compares only cars that decode to the same make and model. */
  vehicleIdentity?: VehicleIdentity | null;
};

function asListing(car: FindCardCar, fallbackKey: string): Listing {
  const vin = typeof car.vin === "string" && car.vin.trim() ? car.vin.trim().toUpperCase() : fallbackKey;
  return {
    vin,
    year: car.year,
    make: car.make,
    model: car.model,
    trim: car.trim ?? null,
    miles: car.miles ?? null,
    priceUsd: car.priceUsd ?? null,
    city: null,
    state: null,
    zip: null,
    dealer: null,
    vdp: null,
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: car.cpo ?? null,
    accidentCount: car.accidentCount ?? null,
    oneOwner: car.oneOwner ?? null,
    ownerCount: car.ownerCount ?? null,
    usageType: car.usageType ?? null,
    fuel: car.fuel ?? null,
    engine: car.engine ?? null,
    drivetrain: car.drivetrain ?? null,
    bodyStyle: car.bodyStyle ?? null,
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "autodev",
    ...(car.vehicleIdentity !== undefined ? { vehicleIdentity: car.vehicleIdentity } : {}),
  };
}

/**
 * Find card price badge recomputed in the browser from the offer/market pool. Only a fallback for a stored result
 * that predates `priceBadgeByVin`: the server stores the badge it computed from the same comparison the graph read,
 * and the card shows that one. Never labels Fair/Good/High price when fair value cannot be computed.
 */
export function findCardPriceBadge(subject: FindCardCar, pool: readonly FindCardCar[]): PriceBadge {
  const conflict = listingConflictsWithVinDecode(subject, subject.vehicleIdentity);
  if (conflict) {
    return {
      label: NOT_ENOUGH_SIMILAR_CARS,
      tone: "unknown",
      deltaUsd: null,
      deltaLabel: null,
      fairValueUsd: null,
      sampleSize: null,
      sampleNote: conflict,
    };
  }
  const listings = pool.map((row, index) => asListing(row, `POOL-${index + 1}`));
  const sub = asListing(subject, "SUBJECT");
  const withSubject = listings.some((row) => row.vin === sub.vin) ? listings : [sub, ...listings];
  return priceBadge(sub, withSubject, { mode: "personal" });
}
