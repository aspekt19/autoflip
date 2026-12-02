import { describe, expect, it } from "vitest";
import { TITLE_REGISTRATION_LINE, resolveTitleRegistrationFee, TEXAS_TITLE_AND_REGISTRATION_BASE_USD } from "./title-doc-fees";

describe("resolveTitleRegistrationFee", () => {
  it("uses the official Texas title and registration base, not $350", () => {
    const tx = resolveTitleRegistrationFee("TX");
    expect(tx.usd).toBe(TEXAS_TITLE_AND_REGISTRATION_BASE_USD);
    expect(tx.usd).toBe(83.75);
    expect(tx.basis).toMatch(/TxDMV Schedule of Texas Registration Fees/);
    expect(tx.basis).toMatch(/\$33/);
    expect(tx.basis).toMatch(/\$50\.75/);
    expect(tx.basis).not.toMatch(/\$350/);
  });

  it("leaves title and registration unknown when no public statewide amount is sourced", () => {
    const other = resolveTitleRegistrationFee("CA");
    expect(other.usd).toBeNull();
    expect(other.basis).toBe(TITLE_REGISTRATION_LINE);
  });
});
