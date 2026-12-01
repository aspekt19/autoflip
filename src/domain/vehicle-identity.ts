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
  /** What the decode publishes about the car's size. Each field is null when vPIC publishes no value. */
  size?: VehicleSize | null;
  /** What the decode publishes about the car's drivetrain and engine (live Find 22). Absent on decodes cached before. */
  config?: VehicleConfig | null;
};

/**
 * vPIC's own drivetrain and engine fields, kept as published. Two decodes of one model that publish different values
 * here are different cars for a price comparison (a 2020 Civic Sport's 2.0 L K20C2 is not a Type R's turbo K20C1).
 */
export type VehicleConfig = {
  driveType: string | null;
  displacementL: number | null;
  cylinders: number | null;
  /** vPIC "Turbo": true / false when published, null when not. */
  turbo: boolean | null;
  engineModel: string | null;
  engineHp: number | null;
  fuelPrimary: string | null;
  electrification: string | null;
};

/** vPIC's own size fields, kept as published. The graph judges what they mean; code compares nothing here. */
export type VehicleSize = {
  curbWeightLb: number | null;
  /** The weight class text vPIC gives, for example "Class 1C: 4,001 - 5,000 lb (1,814 - 2,268 kg)". */
  gvwrClass: string | null;
  doors: number | null;
  seats: number | null;
  seatRows: number | null;
  wheelbaseIn: number | null;
};

/** Whitespace/case-insensitive comparison key. Not a rule about any model: the decode's own words. */
function compact(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Letters and digits only, so "bZ4X" and "BZ 4X" are the same name without a model list. */
export function vehicleNameMatches(decoded: string, listed: string): boolean {
  const a = decoded.toLowerCase().replace(/[^a-z0-9]/g, "");
  const b = listed.toLowerCase().replace(/[^a-z0-9]/g, "");
  return Boolean(a && b) && (a === b || a.startsWith(b) || b.startsWith(a));
}

/**
 * When the VIN decode names a different year, make, or model than the listing, the listing text is not
 * this car's identity. Null when there is no decode or they agree.
 */
export function listingConflictsWithVinDecode(
  listing: { year?: number | null; make?: string | null; model?: string | null },
  identity: VehicleIdentity | null | undefined,
): string | null {
  if (!identity) return null;
  const mismatches: string[] = [];
  if (identity.year != null && listing.year != null && identity.year !== listing.year) {
    mismatches.push(`year ${identity.year} vs ${listing.year}`);
  }
  if (identity.make && listing.make && !vehicleNameMatches(identity.make, listing.make)) {
    mismatches.push(`make ${identity.make} vs ${listing.make}`);
  }
  if (identity.model && listing.model && !vehicleNameMatches(identity.model, listing.model)) {
    mismatches.push(`model ${identity.model} vs ${listing.model}`);
  }
  if (mismatches.length === 0) return null;
  const listed = [listing.year, listing.make, listing.model].filter((part) => part != null && String(part).trim()).join(" ");
  const decoded = [identity.year, identity.make, identity.model].filter((part) => part != null && String(part).trim()).join(" ");
  return `The listing says ${listed}; the VIN decodes to ${decoded} (${mismatches.join("; ")}). Price is withheld until the seller verifies the VIN.`;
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

const count = (value: unknown): number | null => {
  const n = Number(typeof value === "string" ? value.replace(/,/g, "") : value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function configFromVpicRow(r: Record<string, unknown>): VehicleConfig {
  const disp = Number(String(r.DisplacementL ?? "").replace(/,/g, ""));
  const turbo = text(r.Turbo);
  return {
    driveType: text(r.DriveType),
    displacementL: Number.isFinite(disp) && disp > 0 ? Math.round(disp * 10) / 10 : null,
    cylinders: count(r.EngineCylinders),
    turbo: turbo == null ? null : /^yes$/i.test(turbo) ? true : /^no$/i.test(turbo) ? false : null,
    engineModel: text(r.EngineModel),
    engineHp: count(r.EngineHP),
    fuelPrimary: text(r.FuelTypePrimary),
    electrification: text(r.ElectrificationLevel),
  };
}

function sizeFromVpicRow(r: Record<string, unknown>): VehicleSize {
  return {
    curbWeightLb: count(r.CurbWeightLB),
    gvwrClass: text(r.GVWR) ?? text(r.GVWR_to),
    doors: count(r.Doors),
    seats: count(r.Seats),
    seatRows: count(r.SeatRows),
    wheelbaseIn: count(r.WheelBaseShort) ?? count(r.WheelBaseLong),
  };
}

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
    size: sizeFromVpicRow(r),
    config: configFromVpicRow(r),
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

type NamedCar = { make: string; model: string; vehicleIdentity?: VehicleIdentity | null };

const textKey = (car: Pick<NamedCar, "make" | "model">) => `${compact(car.make)}|${compact(car.model)}`;

/**
 * Grouping key for a car. Decoded: the VIN decode's make and model. Not decoded (`undefined`, no lookup was made):
 * the seller's own words compared exactly, with no normalisation. An unknown car (`null`) groups only by text and
 * is never matched to a decoded one (see {@link sameVehicleForComps}).
 */
export function compGroupKey(car: NamedCar): string {
  return car.vehicleIdentity ? identityKey(car.vehicleIdentity) : textKey(car);
}

/**
 * May `item` be a comparable for `subject`? One rule for every price, comps pool, bait group and peer list:
 *  - both decoded: the same decoded make and model, nothing else;
 *  - either side's VIN did not decode (`null`): never comparable, the car is not guessed from its text;
 *  - either side was never looked up (`undefined`: no VIN, vPIC unreachable, cap spent): the listing text must
 *    match exactly, as it did before identity existed, so a missing source never changes a result.
 */
export function sameVehicleForComps(subject: NamedCar, item: NamedCar): boolean {
  if (subject.vehicleIdentity === null || item.vehicleIdentity === null) return false;
  const subjectId = subject.vehicleIdentity;
  const itemId = item.vehicleIdentity;
  if (subjectId && itemId) return identityKey(subjectId) === identityKey(itemId);
  if (subjectId && itemId === undefined) return identityKey(subjectId) === textKey(item);
  if (itemId && subjectId === undefined) return identityKey(itemId) === textKey(subject);
  return textKey(subject) === textKey(item);
}

/**
 * Every row of `pool` that {@link sameVehicleForComps} accepts for a subject, looked up instead of scanned: the
 * same rule, indexed once. Large scans (hundreds of cars) price each car against its own model only, so pricing
 * stays linear instead of comparing every car with every other car. `identityOnly` treats a car nobody looked up
 * like one that did not decode (identity mode). Rows keep the pool's order.
 */
export function comparablesIndex<T extends NamedCar>(pool: readonly T[], identityOnly = false): (subject: NamedCar) => T[] {
  const idOf = (car: NamedCar) => (identityOnly && car.vehicleIdentity === undefined ? null : car.vehicleIdentity);
  const byIdentity = new Map<string, Array<[number, T]>>();
  const lookedUpNeverByText = new Map<string, Array<[number, T]>>();
  const anyByText = new Map<string, Array<[number, T]>>();
  const push = (map: Map<string, Array<[number, T]>>, key: string, row: [number, T]) => {
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  };
  pool.forEach((row, i) => {
    const id = idOf(row);
    if (id === null) return;
    push(anyByText, textKey(row), [i, row]);
    if (id === undefined) push(lookedUpNeverByText, textKey(row), [i, row]);
    else push(byIdentity, identityKey(id), [i, row]);
  });
  return (subject) => {
    const id = idOf(subject);
    if (id === null) return [];
    const rows =
      id === undefined
        ? anyByText.get(textKey(subject)) ?? []
        : // Decoded subject: other decoded cars of the same identity, plus listings nobody looked up
          // whose *feed text* matches the decode — never the listing's possibly wrong make/model.
          [...(byIdentity.get(identityKey(id)) ?? []), ...(lookedUpNeverByText.get(identityKey(id)) ?? [])].sort((a, b) => a[0] - b[0]);
    return rows.map(([, row]) => row);
  };
}

/** A stored identity read back from a record: the identity, `null` (did not decode), or `undefined` (not there). */
export function parseStoredIdentity(value: unknown): VehicleIdentity | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  const make = text(r.make);
  const model = text(r.model);
  if (!make || !model) return undefined;
  return {
    make,
    model,
    year: typeof r.year === "number" && Number.isFinite(r.year) ? r.year : null,
    series: text(r.series),
    trim: text(r.trim),
    bodyClass: text(r.bodyClass),
    ...(r.size && typeof r.size === "object" ? { size: r.size as VehicleSize } : {}),
    ...(r.config && typeof r.config === "object" ? { config: r.config as VehicleConfig } : {}),
  };
}

const words = (value: string | null | undefined) => compact(value ?? "").replace(/[^a-z0-9/ ]+/g, " ").trim();

/** "SE/XLE Hybrid" → ["se", "xle hybrid"]: the options a decode or listing names. */
function options(value: string | null | undefined): string[] {
  return words(value)
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** True when two names share an option, or one option's words all appear in the other's ("sport" vs "sport sedan"). */
function namesCompatible(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const oa = options(a);
  const ob = options(b);
  if (!oa.length || !ob.length) return null;
  const tokens = (o: string) => new Set(o.split(/\s+/).filter(Boolean));
  for (const x of oa) {
    for (const y of ob) {
      if (x === y) return true;
      const tx = tokens(x);
      const ty = tokens(y);
      if ([...tx].every((t) => ty.has(t)) || [...ty].every((t) => tx.has(t))) return true;
    }
  }
  return false;
}

/**
 * Why `item` is not the same configuration as `subject` for a price comparison, from the VIN decode's own published
 * fields only: series, body class, drive type, engine (model, displacement, cylinders, turbo,
 * electrification). A field either decode does not publish is not compared. Null: nothing published differs.
 * Generic: no model, make or trim name appears in code (live Find 22: 2020 Civic Sport priced against Si / Type R).
 */
export function configurationDifference(
  subject: { vehicleIdentity?: VehicleIdentity | null },
  item: { vehicleIdentity?: VehicleIdentity | null },
): string | null {
  const a = subject.vehicleIdentity;
  const b = item.vehicleIdentity;
  if (!a || !b) return null;
  if (namesCompatible(a.series, b.series) === false) return "series";
  if (a.bodyClass && b.bodyClass && compact(a.bodyClass) !== compact(b.bodyClass)) return "body";
  const ca = a.config;
  const cb = b.config;
  if (!ca || !cb) return null;
  if (ca.driveType && cb.driveType && compact(ca.driveType) !== compact(cb.driveType)) return "drive";
  if (ca.electrification && cb.electrification && compact(ca.electrification) !== compact(cb.electrification)) return "engine";
  if (ca.engineModel && cb.engineModel && compact(ca.engineModel) !== compact(cb.engineModel)) return "engine";
  if (ca.displacementL != null && cb.displacementL != null && Math.abs(ca.displacementL - cb.displacementL) >= 0.1) return "engine";
  if (ca.cylinders != null && cb.cylinders != null && ca.cylinders !== cb.cylinders) return "engine";
  if (ca.turbo != null && cb.turbo != null && ca.turbo !== cb.turbo) return "engine";
  return null;
}

/**
 * The listing's own trim names, when both cars state one and the names share nothing (no option, no word set
 * contained in the other) after the drivetrain/body words every listing adds. Used only when the names cannot be
 * lined up on an equipment step; then the two listings are not known to be the same car.
 */
export function listingTrimsDisagree(a: string | null | undefined, b: string | null | undefined, noise: ReadonlySet<string>): boolean {
  const clean = (v: string | null | undefined) =>
    words(v)
      .split("/")
      .map((o) => o.split(/\s+/).filter((t) => t && !noise.has(t)).join(" "))
      .filter(Boolean)
      .join("/");
  return namesCompatible(clean(a), clean(b)) === false;
}
