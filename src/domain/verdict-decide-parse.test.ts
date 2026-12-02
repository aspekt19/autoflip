import { describe, expect, it } from "vitest";
import { parseServVerdict } from "./verdict-decide";

describe("parseServVerdict", () => {
  it("reads a top-level verdict and note", () => {
    expect(parseServVerdict('{"verdict":"needs_inspection","note":"Check the title."}')).toEqual({
      verdict: "needs_inspection",
      note: "Check the title.",
    });
  });

  it("reads a verdict wrapped in the JSON-schema name, as D_ALERT returned on the typo-low smoke", () => {
    const text =
      '{"report_verdict_decision":{"verdict":"needs_inspection","note":"Verify title status, VIN, and whether $1,000 is the full price before proceeding; these uncertainties need document and transaction checks."}}';
    expect(parseServVerdict(text)).toEqual({
      verdict: "needs_inspection",
      note: "Verify title status, VIN, and whether $1,000 is the full price before proceeding; these uncertainties need document and transaction checks.",
    });
  });

  it("rejects a wrapper whose inner object is not a verdict", () => {
    expect(parseServVerdict('{"report_verdict_decision":{"action":"buy"}}')).toBeNull();
  });
});
