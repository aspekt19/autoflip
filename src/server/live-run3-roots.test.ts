import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildCarDossier } from "@/domain/car-dossier";
import { listingFactsFromListing } from "@/domain/car-dossier-inputs";
import { carSourceRows, FIND_EVIDENCE_SOURCES, RESALE_EVIDENCE_SOURCES } from "@/domain/car-sources";
import { findCardPriceBadge } from "@/domain/find-card-price-badge";
import { NOT_ENOUGH_SIMILAR_CARS } from "@/domain/price-evaluation";
import { listingLinkLabel } from "@/domain/listing-link-label";
import { profitAtOffer, resaleChatCardView } from "@/domain/resale-chat-card";
import { formatSourcesCheckedLine } from "@/domain/serv-evidence-gate";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import { findCardCarsFor, findCardEvidence } from "@/server/find-graph-decide";
import { buildFindPickComputedReport } from "@/server/find-settle-serv";
import { buildResaleDecideGraphInput, resaleMaxBuyUsd } from "@/server/resale-graph-decide";

/**
 * Third live runs on prod after #262 (test account, 2026-11-29): the cards disagreed with themselves.
 *  - Find: the reason said "$19,121 fair value", the Fair price line said $20,127 for the same Kicks.
 *  - Flip: the Insight's Sources line said VIN decode and market comps were "not checked" beside the decoded
 *    VIN and the 6 comps; the text said "any offer is optional" while the action was Negotiate.
 * Fixtures are the stored records, trimmed.
 */
type Row = Record<string, unknown> & { key?: string; vin: string; priceUsd: number };
const find = JSON.parse(readFileSync("src/server/find-agent/fixtures/live-find-run3-kicks.json", "utf8")) as {
  pickVin: string;
  offerPool: Row[];
  ranked: Row[];
  sourcesCheckedByVin: Record<string, Array<{ source: string; status: string; label: string }>>;
  unknowns: string[];
  pickReasons: Array<{ text: string }>;
};
const flip = JSON.parse(readFileSync("src/server/find-agent/fixtures/live-flip-run3-insight.json", "utf8")) as {
  best: ResaleCandidatePnl;
  sourcesCheckedByVin: Record<string, Array<{ source: string; status: string }>>;
  unknowns: string[];
  reasons: Array<{ text: string }>;
};

// The trimmed fixture drops the per-car notes; a candidate always has these arrays.
const ranked = find.ranked.map((r) => ({ ...r, factors: [], unknowns: [], sellerQuestions: [] })) as never[];
const pick = ranked.find((r) => (r as { vin: string }).vin === find.pickVin)!;

describe("Find run 3: one fair value per car", () => {
  it("the stored record: the reason said 19,121 and the card said 20,127", () => {
    expect(find.pickReasons[0]!.text).toContain("$19,121 fair value");
  });

  // After c01c730, a VIN-decoded car is not priced from undecoded pool listings of the advertised
  // make and model. This fixture's offer pool has no matching decoded comps, so fair value is
  // honestly unknown (null + reason), never the old $19,121 and never $0.
  it("the card's recompute withholds fair value when there are not enough decoded similar cars", () => {
    const graphSide = buildFindPickComputedReport(pick, ranked, find.offerPool as never);
    expect(graphSide.fairValueUsd).toBeNull();
    expect(graphSide.fairValueUsd).not.toBe(0);
    expect(graphSide.compMethodNote).toMatch(/Not enough similar cars/i);
  });

  it("the server's per-car badge matches the graph: unknown, not $0 or $19,121", () => {
    const cards = findCardCarsFor({ peers: ranked, ranked, marketPool: find.offerPool as never, dossiers: [] });
    const kicks = cards.find((c) => c.key === find.pickVin)!;
    expect(kicks.fairValueUsd).toBeNull();
    expect(kicks.fairValueUsd).not.toBe(0);
    expect(kicks.compCount).toBeNull();
    const { priceBadgeByVin } = findCardEvidence(cards, {});
    const badge = priceBadgeByVin[find.pickVin]!;
    expect(badge.fairValueUsd).toBe(kicks.fairValueUsd);
    expect(badge.fairValueUsd).toBeNull();
    expect(badge.tone).toBe("unknown");
    expect(badge.label).toBe(NOT_ENOUGH_SIMILAR_CARS);
    expect(badge.sampleNote).toMatch(/No similar Kicks listings/i);
  });

  it("the browser fallback for an older stored result now reads the same honest unknown", () => {
    const fallback = findCardPriceBadge(pick, find.offerPool as never);
    expect(fallback.fairValueUsd).toBeNull();
    expect(fallback.fairValueUsd).not.toBe(0);
    expect(fallback.tone).toBe("unknown");
    expect(fallback.label).toBe(NOT_ENOUGH_SIMILAR_CARS);
    expect(fallback.sampleNote).toMatch(/No similar Kicks listings/i);
  });
});

describe("Find run 3: the Sources line is about the car shown", () => {
  it("the loop recorded sources only for two other cars, none for the Kicks", () => {
    expect(Object.keys(find.sourcesCheckedByVin)).not.toContain(find.pickVin);
  });

  it("a car with no loop record gets its sources from its own dossier and comparison", () => {
    const dossier = buildCarDossier({
      key: find.pickVin,
      listing: listingFactsFromListing(pick),
      gov: { recallsAvailable: false, openParkIt: null, openParkOutside: null, recallCampaignCount: null },
      market: { fairValueUsd: 19121, fairLowUsd: 18848, fairHighUsd: 19479, compCount: 6 },
      pnlLines: [],
      seller: null,
    });
    const rows = carSourceRows({ journalRows: null, dossier, comparison: { compCount: 6, valued: true }, required: FIND_EVIDENCE_SOURCES });
    const status = Object.fromEntries(rows.map((r) => [r.source, r.status]));
    expect(status.market_comps).toBe("checked");
    expect(status.vin_decode).toBe("checked");
    // Nothing fetched recalls for this car: it must still say so.
    expect(status.recalls_complaints).not.toBe("checked");
    expect(status.fuel_economy).toBe("not_checked");
  });

  it("stale per-VIN source lines are replaced by the published car's own", () => {
    const stale = find.unknowns.filter((l) => /^[A-Z0-9]{11,17}: Sources:/.test(l));
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.some((l) => l.startsWith(find.pickVin))).toBe(false);
  });
});

describe("Flip run 3: the Insight's sources and the action", () => {
  const car = flip.best;
  const vin = car.vin;
  const dossier = buildCarDossier({
    key: vin,
    listing: listingFactsFromListing(car.listing as never),
    gov: { recallsAvailable: car.recallsChecked === true, openParkIt: null, openParkOutside: null, recallCampaignCount: null },
    market: { fairValueUsd: car.resaleMidUsd, fairLowUsd: car.resaleLowUsd, fairHighUsd: car.resaleHighUsd, compCount: car.compCount },
    pnlLines: [],
    seller: null,
  });

  it("the stored line called the comps and the VIN decode 'not checked'", () => {
    expect(flip.unknowns[0]).toContain("Market comps (not checked)");
    expect(flip.unknowns[0]).toContain("VIN decode (not checked)");
  });

  it("now what was used for this car is checked, and what was not stays not checked", () => {
    const rows = carSourceRows({
      journalRows: flip.sourcesCheckedByVin[vin] as never,
      dossier,
      comparison: { compCount: car.compCount, valued: car.resaleMidUsd != null },
      flipPnl: car.profitMidUsd != null,
      required: RESALE_EVIDENCE_SOURCES,
    });
    const line = formatSourcesCheckedLine(rows);
    expect(line).toContain("Market comps (checked)");
    expect(line).toContain("Flip P&L (checked)");
    expect(line).toContain("VIN decode (checked)");
    expect(line).toContain("Fuel economy (not checked)");
    expect(line).toContain("Safety ratings (not checked)");
  });

  it("the card shows the highest buy price that still reaches the target, and the assumed discount only as a labelled second line", () => {
    const view = resaleChatCardView({ car, pick: { action: "negotiate", confidence: "low" } });
    // The stored row's figures are read as at the $15,000 ask (Flip 12): max buy = 15,000 + (3,111 − 1,200) / (1 + 891/15,000).
    expect(view.maxAskLine).toBe("Highest buy price that still reaches your $1,200 profit target at the middle estimate: $16,803");
    expect(resaleMaxBuyUsd(car)).toBe(16803);
    expect(profitAtOffer(car, 16803).profitMidUsd).toBeGreaterThanOrEqual(1_200);
    expect(profitAtOffer(car, 16805).profitMidUsd).toBeLessThan(1_200);
    expect(view.purchaseLine).toContain("Profit math: buy price $15,000 (the asking price)");
    expect(view.profitLine).toMatch(/^Profit after costs at the \$15,000 asking price/);
    expect(view.assumedLine).toMatch(/^Assumed discount \(secondary, not an offer\): if bought 5% under the ask, at \$14,250/);
  });

  it("the $15,000 ask is the dealer's price, below the $15,750 ceiling, not a ceiling echo", () => {
    expect(car.askingUsd).toBe(15000);
    expect(Math.round(15000 * 1.05)).toBe(15750);
    expect(car.askingUsd).toBeLessThan(15750);
  });
});

describe("listing link label", () => {
  it("names the site the link opens", () => {
    expect(listingLinkLabel("https://berkshirehathawayautomotive.com/used/x.htm")).toBe("View listing on berkshirehathawayautomotive.com");
    expect(listingLinkLabel("https://www.makkaautosalestx.com/details/1")).toBe("View listing on makkaautosalestx.com");
    expect(listingLinkLabel("not a url")).toBe("View listing");
  });
});

describe("Flip run 3: what the graph is told about the offer and the actions", () => {
  const built = buildResaleDecideGraphInput({ rows: [flip.best], ctx: {} as never, targetProfitUsd: 1_200 });
  it("the input is valid", () => expect(built.errors).toEqual([]));
  it("each car's profit is at the asking price, the base of every offer step, with no assumed discount", () => {
    const text = built.input.cars[0]!.listing_text;
    expect(text).toContain("expected profit after costs if bought at the $15,000 asking price: $3,111");
    expect(text).toContain("profit target at the asking price: Clears your $1,200 profit target at the middle estimate ($3,111) but not at the low estimate ($1,026).");
    expect(text).toContain("maximum buy price for the profit target: $16,803, the highest buy price that still reaches the profit target at the middle estimate");
    expect(text).not.toContain("$14,250");
  });
  it("the instructions define buy and negotiate, and say the reason must agree with the action", () => {
    const req = built.input.shopper_requirements;
    expect(req).toMatch(/buy = the ask itself is acceptable/);
    expect(req).toMatch(/negotiate = the car is worth buying only if the seller comes down/);
    expect(req).toMatch(/do not call an offer optional and then choose negotiate/);
    expect(req).toMatch(/Every profit figure is at the asking price/);
    expect(req).not.toMatch(/profit figures assume the offer/);
  });
  it("the max-ask figure the graph gets is the one the card shows", () => {
    expect(built.input.cars[0]!.fair_value).toBe(16803);
    expect(resaleChatCardView({ car: flip.best }).maxAskLine).toContain("$16,803");
  });
});
