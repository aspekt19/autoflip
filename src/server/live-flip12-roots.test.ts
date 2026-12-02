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
  resaleMidUsd: 21_000,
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

  it("a low under the target no longer lowers confidence (live Flip 17); the target line states the miss", () => {
    expect(crv.profitLowUsd!).toBeLessThan(1_500);
    expect(crv.confidenceBasis).not.toMatch(/Lowered from High|flip target/);
    const view = resaleChatCardView({ car: crv });
    expect(view.confidenceLine).toMatch(/^Confidence: \w+ \(our profit math's data check\)/);
    expect(view.confidenceLine).not.toMatch(/flip target/);
  });

  it("the search agent's card says the profit is at the ask and the discount is only an example", () => {
    const card = compactPnlCard(crv);
    expect(card.profitLowUsd).toBe(crv.profitLowUsd);
    expect(card.honesty).toMatch(/at the asking price; negotiatedOfferUsd is only an assumed-discount example/);
  });
});
