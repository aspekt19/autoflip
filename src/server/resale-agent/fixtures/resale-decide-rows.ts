/** Test / probe fixtures for the Resale decide chokepoint. Built through the real P&L code. */
import type { FlipEstimate } from "@/domain/flip-rank";
import { buildResaleCandidatePnl, type ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleAgentPick } from "@/domain/resale-agent";
import type { Listing } from "@/domain/types";
import type { ResaleAgentLoopResult } from "@/server/resale-agent/loop";

type AgentOk = Extract<ResaleAgentLoopResult, { ok: true }>;

export function resaleListing(partial: Partial<Listing> & Pick<Listing, "vin" | "year" | "miles" | "priceUsd" | "make" | "model">): Listing {
  return {
    trim: null,
    city: "Dallas",
    state: "TX",
    zip: "75201",
    dealer: null,
    vdp: null,
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: null,
    accidentCount: 0,
    oneOwner: null,
    ownerCount: 1,
    usageType: null,
    fuel: null,
    engine: null,
    drivetrain: "FWD",
    bodyStyle: "sedan",
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "autodev",
    askingPriceKind: "purchase_ask",
    createdAt: "2026-11-01T00:00:00Z",
    ...partial,
  } as Listing;
}

export function resaleRow(input: {
  listing: Listing;
  resaleMidUsd: number | null;
  compCount?: number;
  profitMidUsd: number | null;
  targetProfitUsd?: number | null;
  distanceMiles?: number | null;
}): ResaleCandidatePnl {
  const ask = input.listing.priceUsd ?? 0;
  const mid = input.resaleMidUsd;
  const estimate: FlipEstimate = {
    vin: input.listing.vin,
    listing: { ...input.listing, ...(input.distanceMiles != null ? { distanceMiles: input.distanceMiles } : {}) } as Listing,
    compCount: input.compCount ?? 6,
    resaleLowUsd: mid != null ? mid - 1_000 : null,
    resaleMidUsd: mid,
    resaleHighUsd: mid != null ? mid + 1_000 : null,
    costUsd: 950,
    profitLowUsd: input.profitMidUsd != null ? input.profitMidUsd - 1_000 : null,
    profitMidUsd: input.profitMidUsd,
    profitHighUsd: input.profitMidUsd != null ? input.profitMidUsd + 1_000 : null,
    confidence: "ok",
    speed: "typical",
    speedBasis: "Listing age about 30 days.",
    excluded: false,
    excludeReason: null,
    score: input.profitMidUsd ?? 0,
    clearsTarget: input.targetProfitUsd != null && input.profitMidUsd != null ? input.profitMidUsd >= input.targetProfitUsd : true,
    assumption: "fixture",
  } as FlipEstimate;
  const pnl = buildResaleCandidatePnl(estimate, { targetProfitUsd: input.targetProfitUsd ?? null });
  if (!pnl) throw new Error(`fixture P&L not built for ${input.listing.vin} (ask ${ask})`);
  return pnl;
}

export function resaleAgentOk(rows: ResaleCandidatePnl[], picks: ResaleAgentPick[], summary = "Loop summary."): AgentOk {
  return {
    ok: true,
    agentMode: "serv_tools",
    requestedMode: "auto",
    toolRounds: 3,
    verdictReached: true,
    verdict: { summary, confidence: "medium", picks, relaxedConditions: [] },
    relaxedConditions: [],
    journal: [],
    knownVins: rows.map((r) => r.vin),
    listingsByVin: new Map(rows.map((r) => [r.vin.toUpperCase(), r.listing] as const)),
    pnlByVin: new Map(rows.map((r) => [r.vin.toUpperCase(), r] as const)),
    droppedPicks: [],
    featureRejections: [],
    featureFlags: [],
    servFeatures: {} as AgentOk["servFeatures"],
  } as unknown as AgentOk;
}

/** Dallas sedan flip shortlist with a pickup and an SUV that must never reach the graph. */
export function dallasSedanFlipRows(): ResaleCandidatePnl[] {
  return [
    resaleRow({ listing: resaleListing({ vin: "1HGCV1F30LA000001", year: 2020, make: "Honda", model: "Accord", miles: 61_000, priceUsd: 14_200 }), resaleMidUsd: 17_400, profitMidUsd: 1_900, targetProfitUsd: 1_500, distanceMiles: 12 }),
    resaleRow({ listing: resaleListing({ vin: "4T1B11HK5KU000002", year: 2019, make: "Toyota", model: "Camry", miles: 72_000, priceUsd: 13_500 }), resaleMidUsd: 17_900, profitMidUsd: 3_100, targetProfitUsd: 1_500, distanceMiles: 18 }),
    resaleRow({ listing: resaleListing({ vin: "3N1AB8CV4MY000003", year: 2021, make: "Nissan", model: "Sentra", miles: 48_000, priceUsd: 12_900 }), resaleMidUsd: 14_600, profitMidUsd: 700, targetProfitUsd: 1_500, distanceMiles: 9 }),
    resaleRow({ listing: resaleListing({ vin: "1GCUYDED5LZ000004", year: 2020, make: "Chevrolet", model: "Silverado 1500", miles: 80_000, priceUsd: 14_900, bodyStyle: "pickup" }), resaleMidUsd: 21_000, profitMidUsd: 4_800, targetProfitUsd: 1_500, distanceMiles: 20 }),
    resaleRow({ listing: resaleListing({ vin: "1C4PJLCB0KD000005", year: 2019, make: "Jeep", model: "Cherokee", miles: 70_000, priceUsd: 13_900, bodyStyle: "suv" }), resaleMidUsd: 18_500, profitMidUsd: 3_500, targetProfitUsd: 1_500, distanceMiles: 15 }),
  ];
}
