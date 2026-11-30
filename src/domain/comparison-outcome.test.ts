import { describe, expect, it } from "vitest";
import { carSourceRows, FIND_EVIDENCE_SOURCES } from "./car-sources";
import { comparisonOutcome, comparisonSummary, targetOutcome } from "./comparison-outcome";
import { profitAtOffer, resaleCarOutcome, resaleChatCardView } from "./resale-chat-card";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";

describe("one computed outcome per car", () => {
  it("states plainly when the low end misses the target and the middle clears it (live round 4 Insight)", () => {
    const t = targetOutcome({ profitLowUsd: 1_026, profitMidUsd: 3_111, targetProfitUsd: 1_200 });
    expect(t.state).toBe("clears_mid_only");
    expect(t.sentence).toMatch(/Clears your \$1,200 profit target at the middle estimate \(\$3,111\) but not at the low estimate \(\$1,026\)/);
  });

  it("covers clears, misses, unknown and no target", () => {
    expect(targetOutcome({ profitLowUsd: 1_500, profitMidUsd: 2_000, targetProfitUsd: 1_200 }).state).toBe("clears");
    expect(targetOutcome({ profitLowUsd: 100, profitMidUsd: 900, targetProfitUsd: 1_200 }).state).toBe("misses");
    expect(targetOutcome({ profitLowUsd: null, profitMidUsd: null, targetProfitUsd: 1_200 }).state).toBe("unknown");
    expect(targetOutcome({ profitLowUsd: 100, profitMidUsd: 900, targetProfitUsd: null }).state).toBe("no_target");
  });

  it("names a thin comparison as too few, not as checked", () => {
    expect(comparisonOutcome({ compCount: 1, valued: false }).state).toBe("too_few");
    expect(comparisonOutcome({ compCount: 4, valued: false }).state).toBe("too_spread");
    expect(comparisonOutcome({ compCount: 0, valued: false }).state).toBe("none");
    expect(comparisonOutcome({ compCount: 7, valued: true }).state).toBe("valued");
  });

  it("the Sources status follows the car's own comparison even when the loop called the comps tool for it", () => {
    const rows = carSourceRows({
      journalRows: [{ source: "market_comps", status: "checked", label: "Market comps" }],
      comparison: { compCount: 1, valued: false },
      required: FIND_EVIDENCE_SOURCES,
    });
    expect(rows.find((r) => r.source === "market_comps")?.status).toBe("too_few");
  });

  it("the trail summary counts exactly the cars given", () => {
    const line = comparisonSummary([
      comparisonOutcome({ compCount: 8, valued: true }),
      comparisonOutcome({ compCount: 1, valued: false }),
      comparisonOutcome({ compCount: 0, valued: false }),
    ]);
    expect(line).toBe("1 of 3 cars shown has a value from similar listings; 1 with too few similar listings, 1 with no similar listings.");
  });

  it("the Resale card's target line is the outcome at the price it is computed at (the ask, or the graph's offer)", () => {
    const row = resaleRow({
      listing: resaleListing({ vin: "JHMZE2H7XNS000001", year: 2022, make: "Honda", model: "Insight", miles: 40_000, priceUsd: 15_000 }),
      resaleMidUsd: 19_000,
      compCount: 6,
      profitMidUsd: 3_111,
      targetProfitUsd: 1_200,
    });
    expect(resaleChatCardView({ car: row }).targetLine).toBe(profitAtOffer(row, row.askingUsd).target.sentence);
    // The row itself is at the ask (one source), so its outcome is the card's at the ask.
    expect(resaleCarOutcome(row).target.sentence).toBe(profitAtOffer(row, row.askingUsd).target.sentence);
    expect(resaleChatCardView({ car: row, graphOfferUsd: row.negotiatedOfferUsd }).targetLine).toBe(profitAtOffer(row, row.negotiatedOfferUsd).target.sentence);
  });

  it("profit at another offer moves by the price difference plus its sales tax, and restates the target", () => {
    const row = { askingUsd: 10_000, salesTaxUsd: 625, profitLowUsd: 1_000, profitMidUsd: 2_000, profitHighUsd: 3_000, targetProfitUsd: 1_500 };
    const at = profitAtOffer(row, 9_000);
    expect(at.profitMidUsd).toBe(3_063);
    expect(at.profitLowUsd).toBe(2_063);
    expect(at.target.state).toBe("clears");
  });
});
