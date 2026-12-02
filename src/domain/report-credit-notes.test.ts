import { describe, expect, it } from "vitest";
import { CREDIT_NOTE_ADMIN_BYPASS, CREDIT_NOTE_RESERVATION_FAILED, reportCreditNote } from "./report-credit-notes";

describe("reportCreditNote", () => {
  it("does not call an admin bypass a failed reservation", () => {
    expect(
      reportCreditNote({ charged: false, skipCredit: true, delivered: true, nothingFit: false, product: "resale" }),
    ).toBe(CREDIT_NOTE_ADMIN_BYPASS);
    expect(CREDIT_NOTE_ADMIN_BYPASS).toMatch(/admin access does not debit/);
    expect(CREDIT_NOTE_ADMIN_BYPASS).not.toMatch(/reservation could not be committed/);
  });

  it("keeps the reservation-failed line only when a credit was reserved and commit failed", () => {
    expect(
      reportCreditNote({ charged: false, skipCredit: false, delivered: true, nothingFit: false, product: "resale" }),
    ).toBe(CREDIT_NOTE_RESERVATION_FAILED);
  });
});
