/**
 * Adapters from the app's car shapes to {@link buildCarDossier}'s input. One mapping per shape, so a field
 * added to a source reaches every consumer (agent loop, graph input, card) at once.
 */
import type { DossierGov, DossierInput, DossierListingFacts, DossierMarket } from "./car-dossier";
import type { SellerClaimContext, SellerTextResult } from "./seller-claims";
import type { FuelFact, Listing } from "./types";

type CandidateLike = {
  key: string;
  year: number;
  make: string;
  model: string;
  trim?: string | null;
  priceUsd: number | null;
  miles: number | null;
  vin: string | null;
  dealer?: string | null;
  vdp?: string | null;
  drivetrain?: string | null;
  engine?: string | null;
  fuel?: string | null;
  accidentCount?: number | null;
  ownerCount?: number | null;
  oneOwner?: boolean | null;
  usageType?: string | null;
  cpo?: boolean | null;
  distanceMiles?: number | null;
  bodyStyle?: string | null;
  style?: string | null;
  titleBrand?: string | null;
  createdAt?: string | null;
  photoCount?: number | null;
  vehicleIdentity?: DossierListingFacts["vehicleIdentity"];
  recallCampaignCount?: number | null;
  complaintCount?: number | null;
  complaintsUnavailable?: boolean | null;
  fuelEconomy?: { state: "known" | "unknown"; value: string | null; detail: string } | null;
  ncapOverall?: number | null;
  stopSale?: boolean | null;
};

/** The data fields a seller claim is compared against, for one car. Missing = no record. */
export function sellerClaimContext(row: {
  accidentCount?: number | null;
  ownerCount?: number | null;
  oneOwner?: boolean | null;
  titleBrand?: string | null;
  usageType?: string | null;
  miles?: number | null;
}): SellerClaimContext {
  const ctx: SellerClaimContext = {};
  if (row.accidentCount != null) ctx.accident_count = row.accidentCount;
  const owners = row.ownerCount ?? (row.oneOwner === true ? 1 : null);
  if (owners != null) ctx.owner_count = owners;
  if (row.titleBrand?.trim()) ctx.title_brand = row.titleBrand.trim();
  if (row.usageType?.trim()) ctx.usage_type = row.usageType.trim();
  if (row.miles != null) ctx.miles = Math.round(row.miles);
  return ctx;
}

export function listingFactsFromCandidate(row: CandidateLike): DossierListingFacts {
  return {
    vin: row.vin,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim ?? null,
    miles: row.miles,
    priceUsd: row.priceUsd,
    dealer: row.dealer ?? null,
    vdp: row.vdp ?? null,
    cpo: row.cpo ?? null,
    usageType: row.usageType ?? null,
    accidentCount: row.accidentCount ?? null,
    ownerCount: row.ownerCount ?? null,
    oneOwner: row.oneOwner ?? null,
    titleBrand: row.titleBrand ?? null,
    drivetrain: row.drivetrain ?? null,
    engine: row.engine ?? null,
    fuel: row.fuel ?? null,
    bodyStyle: row.bodyStyle ?? null,
    style: row.style ?? null,
    createdAt: row.createdAt ?? null,
    photoCount: row.photoCount ?? null,
    distanceMiles: row.distanceMiles ?? null,
    ...(row.vehicleIdentity !== undefined ? { vehicleIdentity: row.vehicleIdentity } : {}),
  };
}

export function listingFactsFromListing(l: Listing): DossierListingFacts {
  return {
    vin: l.vin,
    year: l.year,
    make: l.make,
    model: l.model,
    trim: l.trim ?? null,
    miles: l.miles,
    priceUsd: l.priceUsd,
    dealer: l.dealer ?? null,
    vdp: l.vdp ?? null,
    cpo: l.cpo ?? null,
    usageType: l.usageType ?? null,
    accidentCount: l.accidentCount ?? null,
    ownerCount: l.ownerCount ?? null,
    oneOwner: l.oneOwner ?? null,
    titleBrand: l.titleBrand ?? null,
    drivetrain: l.drivetrain ?? null,
    engine: l.engine ?? null,
    fuel: l.fuel ?? null,
    transmission: l.transmission ?? null,
    bodyStyle: l.bodyStyle ?? null,
    style: l.style ?? null,
    createdAt: l.createdAt ?? null,
    photoCount: l.photoCount ?? null,
    distanceMiles: l.distanceMiles ?? null,
    ...(l.vehicleIdentity !== undefined ? { vehicleIdentity: l.vehicleIdentity } : {}),
  };
}

export function govFromCandidate(
  row: CandidateLike,
  report: { recallsAvailable?: boolean | null; openParkIt?: boolean | null; openParkOutside?: boolean | null },
): DossierGov {
  return {
    recallsAvailable: report.recallsAvailable ?? null,
    openParkIt: report.openParkIt ?? null,
    openParkOutside: report.openParkOutside ?? null,
    recallCampaignCount: row.recallCampaignCount ?? null,
    complaintCount: row.complaintCount ?? null,
    complaintsUnavailable: row.complaintCount == null && row.complaintsUnavailable === true ? true : null,
    fuelEconomy: row.fuelEconomy ?? null,
    ncapOverall: row.ncapOverall ?? null,
    stopSale: row.stopSale ?? null,
  };
}

export function dossierInputFromCandidate(
  row: CandidateLike,
  extra: { gov?: DossierGov | null; market?: DossierMarket | null; seller?: SellerTextResult | null; pnlLines?: readonly string[]; asOf?: Date } = {},
): DossierInput {
  return {
    key: row.key,
    listing: listingFactsFromCandidate(row),
    gov: extra.gov ?? null,
    market: extra.market ?? null,
    seller: extra.seller ?? null,
    ...(extra.pnlLines ? { pnlLines: extra.pnlLines } : {}),
    ...(extra.asOf ? { asOf: extra.asOf } : {}),
  };
}

/**
 * The Check flow's VIN decode as a dossier identity. undefined = no VIN to decode (not looked up);
 * null = the decode did not name a make and model.
 */
export function identityFromVinDecode(
  vin: string | null | undefined,
  decode: { make: string | null; model: string | null; year: number | null; trim?: string | null; bodyClass?: string | null } | null | undefined,
): DossierListingFacts["vehicleIdentity"] {
  if (!vin?.trim()) return undefined;
  if (!decode?.make || !decode.model) return null;
  return { make: decode.make, model: decode.model, year: decode.year, series: null, trim: decode.trim ?? null, bodyClass: decode.bodyClass ?? null };
}

/**
 * What the Check flow's own government lookups answered, in the dossier's shape. The Check always asks
 * FuelEconomy.gov, the complaints service and the NHTSA crash-rating service, so a missing answer here means
 * "asked, nothing usable came back", never "not looked up" (live Check run_0f6aa…: the dossier said
 * "Not checked" for a crash rating and fuel economy that the same page listed as looked up).
 */
export function dossierGovFromCheckLookups(input: {
  recallsAvailable: boolean;
  openParkIt: boolean;
  openParkOutside: boolean;
  recallCampaignCount: number | null;
  complaintCount: number | null;
  complaintsAvailable: boolean;
  fuel: FuelFact | null;
  ncapOverall: number | null;
}): DossierGov {
  const fuel = input.fuel;
  const fuelEconomy: NonNullable<DossierGov["fuelEconomy"]> =
    fuel?.combMpg != null
      ? { state: "known", value: `${fuel.combMpg} mpg combined`, detail: "FuelEconomy.gov." }
      : fuel && (fuel.annualFuelCostLowUsd != null || fuel.configsConsidered > 0)
        ? { state: "unknown", value: null, detail: "FuelEconomy.gov listed configurations but published no single combined mpg." }
        : { state: "unknown", value: null, detail: "FuelEconomy.gov was asked and had no match, or did not answer." };
  return {
    recallsAvailable: input.recallsAvailable,
    openParkIt: input.openParkIt,
    openParkOutside: input.openParkOutside,
    recallCampaignCount: input.recallCampaignCount,
    complaintCount: input.complaintCount,
    complaintsUnavailable: input.complaintCount == null && !input.complaintsAvailable ? true : null,
    fuelEconomy,
    ncapOverall: input.ncapOverall,
  };
}
