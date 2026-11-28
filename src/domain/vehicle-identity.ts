/**
 * Vehicle identity from the VIN decode.
 *
 * Seller and provider model names are free text ("Accord", "Accord Sedan", "Mustang Mach-E"), and every
 * attempt to normalise them is a hand-written rule that fails on the next spelling. So comparison identity
 * does not come from listing text at all: it comes from the NHTSA vPIC decode of the VIN, which names the
 * same car the same way every time. Two cars are the same model exactly when their decodes name the same
 * make and model; there is no alias list, suffix list or special case anywhere.
 *
 * A VIN that cannot be decoded has no identity (`null`). Such a car is never guessed from its text: it is
 * never a subject priced from comps and never a comp for another car.
 */
import type { Listing } from "./types";

export type VehicleIdentity = {
  /** vPIC "Make" exactly as decoded (for example "HONDA"). */
  make: string;
  /** vPIC "Model" exactly as decoded (for example "Accord"). */
  model: string;
  /** vPIC "ModelYear" when decoded. */
  year: number | null;
  /** vPIC "Series" and "Trim" as decoded; blank means vPIC did not publish one. */
  series: string | null;
  trim: string | null;
  bodyClass: string | null;
};

/** Whitespace/case-insensitive comparison key. Not a rule about any model: the decode's own words. */
function compact(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The grouping key: two cars with the same key decode to the same make and model. */
export function identityKey(identity: Pick<VehicleIdentity, "make" | "model">): string {
  return `${compact(identity.make)}|${compact(identity.model)}`;
}

export function sameIdentity(a: VehicleIdentity | null | undefined, b: VehicleIdentity | null | undefined): boolean {
  return Boolean(a && b && identityKey(a) === identityKey(b));
}

const text = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t ? t : null;
};

/**
 * vPIC error codes that mean the decode cannot be trusted for identity: 1 check digit wrong, 5 VIN has
 * errors, 6 incomplete, 7 manufacturer not registered, 8 no detailed data. Code 0 is a clean decode.
 */
const UNTRUSTED_VPIC_CODES = new Set(["1", "5", "6", "7", "8"]);

/** One vPIC DecodeVIN row to an identity, or `null` when it did not name a make and model cleanly. */
export function identityFromVpicRow(row: unknown): VehicleIdentity | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const make = text(r.Make);
  const model = text(r.Model);
  if (!make || !model) return null;
  const codes = String(r.ErrorCode ?? "")
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (codes.some((code) => UNTRUSTED_VPIC_CODES.has(code))) return null;
  const year = Number(r.ModelYear);
  return {
    make,
    model,
    year: Number.isInteger(year) && year > 1900 ? year : null,
    series: text(r.Series),
    trim: text(r.Trim),
    bodyClass: text(r.BodyClass),
  };
}

export function normalizeVinKey(vin: string | null | undefined): string {
  return (vin ?? "").trim().toUpperCase();
}

/** A VIN worth sending to the decoder: 17 characters, no I, O or Q. */
export function isDecodableVin(vin: string | null | undefined): boolean {
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(normalizeVinKey(vin));
}

/** The listing with its decoded identity attached (`null` = decode failed). Never changes seller text. */
export function withIdentity<T extends Listing>(listing: T, identity: VehicleIdentity | null): T {
  return { ...listing, vehicleIdentity: identity };
}

/**
 * The listing as the estimator should see it: make and model are the decode's, so the estimator's own
 * exact make/model match groups cars by decoded identity. Used only for estimation; the row keeps the
 * seller's text for display.
 */
export function asDecodedListing<T extends Listing>(listing: T): T {
  const identity = listing.vehicleIdentity;
  if (!identity) return listing;
  return { ...listing, make: identity.make, model: identity.model };
}
