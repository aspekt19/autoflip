import { describe, expect, it } from "vitest";
import type { Listing } from "@/domain/types";
import {
  assertTriageChecksMatchEvidenceTools,
  checksByVinFromPicks,
  countNamedChecks,
  evidenceNoteForChecks,
  parseNamedChecks,
  planRequestedCheckCalls,
  TRIAGE_CHECK_TOOLS,
} from "./triage-checks";

const VIN_A = "JTMRWRFV0KJ123456";
const VIN_B = "3GNAXHEG7SL189344";

function listing(partial?: Partial<Listing>): Listing {
  return {
    vin: VIN_A,
    year: 2021,
    make: "Toyota",
    model: "RAV4",
    trim: "XLE",
    miles: 42000,
    priceUsd: 24_500,
    city: "Dallas",
    state: "TX",
    zip: "75201",
    dealer: "Test Dealer",
    vdp: "https://example.com/vdp",
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: false,
    accidentCount: 0,
    oneOwner: true,
    ownerCount: 1,
    usageType: null,
    fuel: "Gasoline",
    engine: null,
    drivetrain: "AWD",
    bodyStyle: "SUV",
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "autodev",
    ...partial,
  };
}

describe("triage named checks", () => {
  it("keeps only known check tool names, in first-seen order, with no duplicates", () => {
    expect(parseNamedChecks(["get_vin_decode", "invented_tool", "get_vin_decode", "get_market_comps"])).toEqual([
      "get_vin_decode",
      "get_market_comps",
    ]);
    expect(parseNamedChecks(null)).toEqual([]);
    expect(parseNamedChecks(["submit_picks"])).toEqual([]);
  });

  it("treats missing checks on a pick as none, and does not invent a default list", () => {
    const byVin = checksByVinFromPicks([
      { id: VIN_A, checks: ["get_recalls_complaints"] },
      { id: VIN_B },
    ]);
    expect(byVin[VIN_A]).toEqual(["get_recalls_complaints"]);
    expect(byVin[VIN_B]).toEqual([]);
    expect(countNamedChecks(byVin)).toBe(1);
    expect(evidenceNoteForChecks({ [VIN_A]: [], [VIN_B]: [] }, 2)).toMatch(/named no checks/i);
    expect(evidenceNoteForChecks(byVin, 2)).toMatch(/named 1 check/);
  });

  it("plans exactly the named checks and fills tool args from listing and brief facts only", () => {
    const listings = new Map<string, Listing>([
      [VIN_A, listing()],
      [VIN_B, listing({ vin: VIN_B, year: 2021, make: "Toyota", model: "RAV4" })],
    ]);
    const planned = planRequestedCheckCalls({
      checksByVin: {
        [VIN_A]: ["get_vin_decode", "get_recalls_complaints", "get_market_comps"],
        [VIN_B]: ["get_vin_decode", "get_recalls_complaints"],
      },
      listingsByVin: listings,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
    });
    const decode = planned.find((row) => row.tool === "get_vin_decode");
    expect(decode?.vins.sort()).toEqual([VIN_A, VIN_B].sort());
    expect(decode?.args).toEqual({ vins: expect.arrayContaining([VIN_A, VIN_B]) });
    const recalls = planned.filter((row) => row.tool === "get_recalls_complaints");
    expect(recalls).toHaveLength(1);
    expect(recalls[0]?.args).toEqual({ year: 2021, make: "Toyota", model: "RAV4" });
    const comps = planned.find((row) => row.tool === "get_market_comps");
    expect(comps?.vins).toEqual([VIN_A]);
    expect(comps?.args).toMatchObject({
      make: "Toyota",
      model: "RAV4",
      yearMin: 2021,
      yearMax: 2021,
      priceMaxUsd: 30_000,
      zip: "75201",
      radiusMi: 50,
      limit: 20,
    });
    expect(planned.some((row) => row.tool === "get_safety_ratings" || row.tool === "get_fuel_economy")).toBe(false);
  });

  it("records an honest failure when a named check cannot be built from the listing", () => {
    const planned = planRequestedCheckCalls({
      checksByVin: { [VIN_A]: ["get_recalls_complaints"] },
      listingsByVin: new Map([[VIN_A, listing({ make: "", model: "", year: 0 as unknown as number })]]),
    });
    expect(planned).toHaveLength(1);
    expect(planned[0]?.args.error).toMatch(/lacks year, make or model/);
  });

  it("keeps the triage check catalog in lockstep with the evidence tool names", () => {
    expect(TRIAGE_CHECK_TOOLS.map((row) => row.name)).toHaveLength(5);
    expect(() => assertTriageChecksMatchEvidenceTools()).not.toThrow();
  });
});
