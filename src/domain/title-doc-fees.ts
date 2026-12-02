import { stateFromZip } from "./zip-to-state";

/**
 * Title, registration, and dealer doc fees for the out-the-door estimate.
 * A figure is included only when a public source states it. Otherwise the copy says unknown.
 * Caps are ceilings, not the fee on this car and not a typical charge.
 */

export const TITLE_REGISTRATION_LINE =
  "Title and registration: unknown. No single statewide amount for a used car is in the checked-in public sources.";

export type FeeCitation = {
  line: string;
  sourceLabel: string;
  sourceUrl: string;
  asOf: string;
};

const DOC_FEES: Record<string, FeeCitation> = {
  CA: {
    line: "Dealer doc fee: unknown on this car. California law caps a document processing charge at $85 for DMV private-industry partners and $70 otherwise (California Vehicle Code section 4456.5, operative January 1, 2019). That cap is not this car's fee.",
    sourceLabel: "California Vehicle Code section 4456.5",
    sourceUrl:
      "https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=VEH&sectionNum=4456.5",
    asOf: "2019-01-01",
  },
  IN: {
    line: "Dealer doc fee: unknown on this car. Indiana's dealer division says it will not enforce a documentation preparation fee above $261.72 as of July 1, 2026. That ceiling is not this car's fee.",
    sourceLabel: "Indiana dealer documentation fee notice",
    sourceUrl: "https://www.in.gov/sos/dealer/files/Doc-Fees-in-2026.pdf",
    asOf: "2026-07-01",
  },
};

export function docFeeCitation(state: string | null | undefined): FeeCitation | null {
  if (!state) return null;
  return DOC_FEES[state.trim().toUpperCase()] ?? null;
}

export const DOC_FEE_UNKNOWN_LINE = "Dealer doc fee: unknown on this car.";

/**
 * Texas title and first-year registration amounts from checked-in public TxDMV sources.
 * There is no official single "title/fees $350" figure. County local fees and inspection vary
 * and are not included in this statewide-known base.
 */
export const TEXAS_TITLE_FEE_EMISSIONS_USD = 33;
export const TEXAS_TITLE_FEE_OTHER_USD = 28;
export const TEXAS_PASSENGER_REGISTRATION_USD = 50.75;
/** $33 (emissions-county title) + $50.75 (passenger registration ≤ 6,000 lb). */
export const TEXAS_TITLE_AND_REGISTRATION_BASE_USD = TEXAS_TITLE_FEE_EMISSIONS_USD + TEXAS_PASSENGER_REGISTRATION_USD;

export const TEXAS_TITLE_REGISTRATION_LINE =
  "Texas title and first-year registration assumption: $83.75. That is the $33 title application fee for emissions counties plus the $50.75 base registration fee for a passenger vehicle or truck of 6,000 lb or less (TxDMV Schedule of Texas Registration Fees, effective January 1, 2026; TxDMV military title packet and county title-fee notices list title application as $28 or $33 by county). This math uses the $33 emissions-county title amount. County local registration fees ($0–$31.50) and inspection fees are not included and are not a DMV quote for this car.";

export const TEXAS_TITLE_SOURCES = [
  {
    sourceLabel: "TxDMV Schedule of Texas Registration Fees (effective January 1, 2026)",
    sourceUrl: "https://www.txdmv.gov/sites/default/files/body-files/FeeChart_1C.pdf",
    asOf: "2026-01-01",
  },
  {
    sourceLabel: "TxDMV Military Packet to Title and Register Your Vehicle",
    sourceUrl: "https://www.txdmv.gov/sites/default/files/body-files/military-packet.pdf",
    asOf: "2026",
  },
] as const;

export type TitleRegistrationFee = {
  usd: number | null;
  basis: string;
  state: string | null;
};

/** Sourced title+registration dollars when a public source states them; otherwise unknown (never a made-up $350). */
export function resolveTitleRegistrationFee(state: string | null | undefined): TitleRegistrationFee {
  const st = state?.trim().toUpperCase() ?? null;
  if (st === "TX" || st === "TEXAS") {
    return { usd: TEXAS_TITLE_AND_REGISTRATION_BASE_USD, basis: TEXAS_TITLE_REGISTRATION_LINE, state: "TX" };
  }
  return { usd: null, basis: TITLE_REGISTRATION_LINE, state: st };
}

/** Prefer listing state; if state is missing, use the ZIP prefix table already used for tax. */
export function resolveTitleRegistrationFeeForLocation(input: {
  state?: string | null;
  zip?: string | null;
}): TitleRegistrationFee {
  const st = input.state?.trim() || null;
  if (st) return resolveTitleRegistrationFee(st);
  return resolveTitleRegistrationFee(stateFromZip(input.zip));
}
