/**
 * Root-cause fixtures from production runs on 2026-12-02 (Europe/Istanbul):
 *   Resale run_8b73536a2c094def8506 (Corolla LE published as a pick at a loss, $600 recon)
 *   Find run_b3ffafd0f6494afab916 vs Check run_56d9a86a54334ac58c2b (same VIN, two asks, two fairs)
 */
import { describe, expect, it } from "vitest";
import { currentListingForVin } from "@/domain/current-listing";
import { reconUsd } from "@/domain/recon";
import { resalePickHeading } from "@/domain/resale-presentation";
import { resaleSearchInputFromBrief } from "@/domain/resale-search-input";
import { buildVinDayValuation } from "@/domain/vin-day-valuation";
import { MemoryKv } from "@/io/kv";
import { getOrComputeValuation, writeVinDayValuationIfAbsent } from "@/io/vin-day-valuation-store";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { capResaleDecision, RESALE_NO_PROFIT_CAP } from "@/server/resale-graph-decide";
import type { ResaleDecision } from "@/server/resale-graph-decide";
import type { Listing } from "@/domain/types";

const COROLLA = "5YFB4MDE4TP360621";
const CRV = "7FARW1H55ME014306";

describe("recorded prod Resale run_8b73536a2c094def8506", () => {
  it("default recon is $600 when skill is unknown; as-is from the confirmed brief is $0", () => {
    expect(reconUsd({ miles: 50_830, accidentCount: 0, repairAbility: "unknown" }).usd).toBe(600);
    expect(reconUsd({ miles: 50_830, accidentCount: 0, repairAbility: "unknown", asIs: true }).usd).toBe(0);
  });

  it("a confirmed asIs brief reaches the cost inputs, and free text alone does not", () => {
    const fromBrief = resaleSearchInputFromBrief({
      summary: "Find a vehicle to resell locally near Dallas within the $20,000 budget.",
      budget: { maxUsd: 20_000, userQuote: "$20,000" },
      zip: "75201",
      radiusMi: 150,
      notes: "no repair work; clean cars only",
      asIs: true,
      sellWithinDays: 30,
    });
    expect(fromBrief.asIs).toBe(true);
    expect(fromBrief.sellWithinDays).toBe(30);
    expect(fromBrief.targetProfitUsd).toBeNull();
    expect(reconUsd({ miles: 50_830, accidentCount: 0, repairAbility: fromBrief.repairAbility, asIs: fromBrief.asIs }).usd).toBe(0);

    const textOnly = resaleSearchInputFromBrief({
      summary: "no repair work; clean cars only",
      budget: { maxUsd: 20_000, userQuote: "$20,000" },
      zip: "75201",
      radiusMi: 150,
      notes: "no repair work; clean cars only",
    });
    expect(textOnly.asIs).toBe(false);
    expect(reconUsd({ miles: 50_830, accidentCount: 0, repairAbility: textOnly.repairAbility, asIs: textOnly.asIs }).usd).toBe(600);
  });

  it("the recorded Corolla mid-loss is not published as a pick, even if the graph said inspect first", () => {
    const row = resaleRow({
      listing: resaleListing({
        vin: COROLLA,
        year: 2026,
        make: "Toyota",
        model: "Corolla",
        trim: "LE",
        miles: 50_830,
        priceUsd: 19_297,
      }),
      resaleMidUsd: 17_737,
      profitMidUsd: -1_560,
      compCount: 9,
    });
    const recorded = { ...row, profitMidUsd: -1_560, rankingProfitMidUsd: -1_560, profitLowUsd: -2_013, profitHighUsd: -1_144 };
    const decision = capResaleDecision({
      decidedBy: "graph",
      pickVin: COROLLA,
      action: "needs_inspection",
      confidence: "low",
      eligible: [recorded],
      caps: [],
      dropped: [],
    } as unknown as ResaleDecision);
    expect(recorded.profitMidUsd).toBe(-1_560);
    expect(decision.pickVin).toBeNull();
    expect(decision.action).toBe("pass");
    expect(decision.caps).toContain(RESALE_NO_PROFIT_CAP);
    expect(resalePickHeading("needs_inspection", true, -1_560)).toBe("No flip worth it here");
    expect(resalePickHeading(decision.action, true, recorded.profitMidUsd)).toBe("No flip worth it here");
  });
});

describe("recorded prod Find vs Check on 7FARW1H55ME014306", () => {
  const findListing = {
    vin: CRV,
    priceUsd: 19_453,
    dealer: "AutoNation Honda Thornton Road",
    vdp: "https://shelbyhonda.com/used/Honda/2021-Honda-CR-V-08374c7bac18250c48c621dfd043560b.htm",
  };
  const checkListing = {
    vin: CRV,
    priceUsd: 20_651,
    dealer: "AutoNation Honda Thornton Road",
    vdp: "https://www.autonation.com/cars/7farw1h55me014306/honda-cr-v-2021",
  };

  it("the two recorded rows are different listings (two VDPs, two asks), and the picker takes the lower ask", () => {
    expect(findListing.vdp).not.toBe(checkListing.vdp);
    expect(currentListingForVin([checkListing, findListing])?.priceUsd).toBe(19_453);
    expect(currentListingForVin([checkListing, findListing])?.vdp).toBe(findListing.vdp);
  });

  it("Check reuses the Find fair value and comp count for the same VIN on the same day, even with a different ZIP and ask", async () => {
    const kv = new MemoryKv();
    const now = new Date("2026-12-02T16:00:00.000Z");
    const stored = buildVinDayValuation({
      vin: CRV,
      model: "CR-V",
      zip: "30303",
      radiusMiles: 100,
      askUsd: 19_453,
      fairValueUsd: 21_526,
      sampleSize: 52,
      label: "Good price",
      tone: "good",
      deltaUsd: -2_073,
      deltaLabel: "$2,073 below the fair value of $21,526, based on 52 similar CR-V listings",
      comparisonSentence: "Compared with 52 similar CR-V listings within 100 mi of 30303.",
      methodNote: "recorded Find run_b3ffafd0f6494afab916",
      source: "find",
      now,
    });
    expect(stored).not.toBeNull();
    await writeVinDayValuationIfAbsent(kv, stored!);

    const subject: Listing = {
      vin: CRV,
      year: 2021,
      make: "Honda",
      model: "CR-V",
      trim: "EX",
      miles: 84_005,
      priceUsd: 20_651,
      city: "Lithia Springs",
      state: "GA",
      zip: "30122",
      dealer: checkListing.dealer,
      vdp: checkListing.vdp,
      primaryImage: null,
      carfaxUrl: null,
      used: true,
      cpo: null,
      accidentCount: null,
      oneOwner: null,
      ownerCount: null,
      usageType: null,
      fuel: null,
      engine: null,
      drivetrain: null,
      bodyStyle: null,
      latitude: null,
      longitude: null,
      removedAt: null,
      createdAt: null,
      source: "autodev",
    };

    const otherPool: Listing[] = [
      subject,
      { ...subject, vin: "7FARW1H54ME015432", priceUsd: 24_000, miles: 67_000, zip: "30122" },
      { ...subject, vin: "7FARW1H52KE019833", priceUsd: 23_000, miles: 90_000, zip: "30122" },
      { ...subject, vin: "5J6RW1H50KA024186", priceUsd: 22_000, miles: 100_000, zip: "30122" },
    ];

    const check = await getOrComputeValuation({
      kv,
      vin: CRV,
      zip: "30122",
      radiusMiles: 100,
      priceUsd: 20_651,
      subject,
      pool: otherPool,
      source: "check_vin",
      now,
    });
    expect(check.valuation?.fairValueUsd).toBe(21_526);
    expect(check.valuation?.sampleSize).toBe(52);
    expect(check.valuation?.source).toBe("find");
    expect(check.badge.fairValueUsd).toBe(21_526);
    expect(check.badge.sampleSize).toBe(52);
    expect(check.valuation?.askUsd).toBe(20_651);
    expect(check.valuation?.deltaUsd).toBe(20_651 - 21_526);
  });
});
