/**
 * Shopper-facing report-credit lines. Say the real reason nothing was debited:
 * admin access is not a failed reservation.
 */
export const CREDIT_NOTE_CHARGED_FIND = "1 report credit used for this delivered Find verdict.";
export const CREDIT_NOTE_CHARGED_RESALE = "1 report credit used for this delivered Resale verdict.";
export const CREDIT_NOTE_ADMIN_BYPASS =
  "No report credit charged — admin access does not debit a report credit.";
export const CREDIT_NOTE_RESERVATION_FAILED =
  "No report credit charged — reservation could not be committed.";
export const CREDIT_NOTE_NOTHING_FIT =
  "No report credit charged — nothing fit; the reserved credit was released.";
export const CREDIT_NOTE_INCOMPLETE =
  "No report credit charged — incomplete search released the reservation.";

export function reportCreditNote(input: {
  charged: boolean;
  skipCredit?: boolean;
  delivered: boolean;
  nothingFit?: boolean;
  product: "find" | "resale";
}): string {
  if (input.charged) return input.product === "find" ? CREDIT_NOTE_CHARGED_FIND : CREDIT_NOTE_CHARGED_RESALE;
  if (input.skipCredit) return CREDIT_NOTE_ADMIN_BYPASS;
  if (input.nothingFit || !input.delivered) return input.nothingFit ? CREDIT_NOTE_NOTHING_FIT : CREDIT_NOTE_INCOMPLETE;
  return CREDIT_NOTE_RESERVATION_FAILED;
}
