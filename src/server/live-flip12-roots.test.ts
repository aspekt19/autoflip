/**
 * Live Flip 12 (run_438d88a8081d4499936b): the per-car confidence said "Lowered from High: conservative (low-end)
 * profit $1,406 misses the $1,500 flip target" while the card's profit line at the ask said low $574 (CR-V). Root:
 * the P&L row computed every profit (and the confidence cap) at an assumed 5% discount; the card restated them at
 * the ask. Since Flip 12 the row itself is at the asking price, so the cap, the card, Radar and the graph read one
 * figure; the assumed discount is only the labelled secondary line.
 */
import { describe, expect, it } from "vitest";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { confidenceBasisAt, profitAtOffer, resaleChatCardView, resaleProfitBasis } from "@/domain/resale-chat-card";
import { compactPnlCard } from "@/server/resale-agent/tools";

const crv = resaleRow({
  listing: resaleListing({ vin: "7FARW2H50NE000002", year: 2022, make: "Honda", model: "CR-V", miles: 40_000, priceUsd: 16_500 }),
  resaleMidUsd: 21_400,
  compCount: 12,
  profitMidUsd: 0,
  targetProfitUsd: 1_500,
});
const usd = (n: number) => `$${n.toLocaleString("en-US")}`;

describe("Live Flip 12: confidence reads the same profit as the card", () => {
  it("the row's profit and tax are at the asking price; the discount moves them only in the secondary line", () => {
    expect(profitAtOffer(crv, crv.askingUsd).profitLowUsd).toBe(crv.profitLowUsd);
    expect(profitAtOffer(crv, crv.negotiatedOfferUsd).profitLowUsd!).toBeGreaterThan(crv.profitLowUsd!);
    const view = resaleChatCardView({ car: crv });
    expect(view.profitLine).toContain(`at the ${usd(16_500)} asking price`);
    expect(view.profitLine).toContain(usd(crv.profitLowUsd!));
    expect(view.assumedLine).toContain(usd(profitAtOffer(crv, crv.negotiatedOfferUsd).profitLowUsd!));
  });

  it("a margin-capped confidence names the low at the ask, the number the profit line shows", () => {
    expect(crv.profitLowUsd!).toBeLessThan(1_500);
    expect(profitAtOffer(crv, crv.negotiatedOfferUsd).profitLowUsd!).toBeGreaterThanOrEqual(1_500);
    expect(crv.confidenceBasis).toMatch(/Lowered from High: conservative/);
    {
      expect(crv.confidence).not.toBe("High");
      expect(crv.confidenceBasis).toContain(`conservative (low-end) profit ${usd(crv.profitLowUsd!)} at the ${usd(16_500)} asking price misses the $1,500 flip target.`);
      expect(resaleChatCardView({ car: crv }).confidenceLine).toContain(usd(crv.profitLowUsd!));
    }
  });

  it("at the review graph's lower offer the cap sentence is restated at that offer, from the same basis", () => {
    const capped = { ...crv, confidence: "Medium" as const, confidenceBasis: `Confidence High: 12 similar listings. Lowered from High: conservative (low-end) profit ${usd(crv.profitLowUsd!)} at the ${usd(16_500)} asking price misses the $1,500 flip target.` };
    const offer = 16_000;
    const basis = resaleProfitBasis(capped, offer);
    const text = confidenceBasisAt(capped, basis);
    expect(text).not.toContain(usd(crv.profitLowUsd!));
    if (basis.profitLowUsd! < 1_500) expect(text).toContain(`profit ${usd(basis.profitLowUsd!)} at the review graph's offer of ${usd(offer)} misses`);
    else expect(text).toContain(`at the review graph's offer of ${usd(offer)} it is ${usd(basis.profitLowUsd!)}`);
    // At an offer equal to the ask nothing is restated.
    expect(confidenceBasisAt(capped, resaleProfitBasis(capped, 16_500))).toBe(capped.confidenceBasis.replace(/^Confidence High:\s*/, ""));
  });

  it("the search agent's card says the profit is at the ask and the discount is only an example", () => {
    const card = compactPnlCard(crv);
    expect(card.profitLowUsd).toBe(crv.profitLowUsd);
    expect(card.honesty).toMatch(/at the asking price; negotiatedOfferUsd is only an assumed-discount example/);
  });
});
