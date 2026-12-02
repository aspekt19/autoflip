import { describe, expect, it, vi } from "vitest";
import { journalFromRadarActivity } from "@/domain/radar-activity-journal";
import type { Listing } from "@/domain/types";
import type { AlertNumbers } from "@/domain/radar-watch";
import type { PriceBadge } from "@/domain/price-badge";
import { BASE_MODEL } from "@/server/serv";
import { radarVerdictFacts, reviewPersonalCandidate } from "./radar-serv";

const listing = {
  vin: "4T1KZ1AK4MU060006",
  year: 2016,
  make: "Toyota",
  model: "RAV4",
  trim: null,
  priceUsd: 14_900,
  miles: 40_000,
  city: "Miami",
  state: "FL",
  zip: "33101",
  dealer: null,
  vdp: null,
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
  bodyStyle: "SUV",
  latitude: null,
  longitude: null,
  removedAt: null,
  source: "autodev",
} satisfies Listing;

const numbers: AlertNumbers = {
  priceUsd: 14_900,
  fairValueUsd: 17_000,
  priceLabel: "Good price",
  medianUsd: 17_000,
  lowUsd: 16_000,
  highUsd: 18_000,
  gapUsd: 2_100,
  miles: 40_000,
  expectedMiles: 90_000,
  roughMarginUsd: null,
};

const badge: PriceBadge = {
  label: "Good price",
  tone: "good",
  deltaUsd: -2_100,
  deltaLabel: "$2,100 below the fair value of $17,000",
  fairValueUsd: 17_000,
  sampleSize: 3,
  sampleNote: "Compared with 3 similar RAV4 listings.",
};

describe("radarVerdictFacts", () => {
  it("exposes code-computed fair value and allows buy for good tone", () => {
    const facts = radarVerdictFacts({ listing, numbers, badge, budgetUsd: 18_000 });
    expect(facts.fairValueUsd).toBe(17_000);
    expect(facts.priceTone).toBe("good");
    expect(facts.allowedActions).toContain("buy");
    expect(facts.codeBaselineAction).toBe("buy");
  });

  it("does not allow buy for fair tone", () => {
    const fairBadge: PriceBadge = { ...badge, tone: "fair", label: "Fair price" };
    const facts = radarVerdictFacts({ listing, numbers, badge: fairBadge, budgetUsd: null });
    expect(facts.allowedActions).not.toContain("buy");
    expect(facts.allowedActions).toContain("negotiate");
  });

  it("records historyOnListing honestly when accident/owner are null", () => {
    const facts = radarVerdictFacts({ listing, numbers, badge, budgetUsd: 18_000 });
    expect(facts.historyOnListing).toBe(false);
    expect(facts.recallsAvailable).toBe(false);
  });

  it("flags a typo-low ask as priceRisk data and still describes the comparison", () => {
    const typoListing = { ...listing, priceUsd: 1_000, vin: "1G1ZE5ST4HF118731", year: 2017, make: "Chevrolet", model: "Malibu" };
    const typoNumbers = { ...numbers, priceUsd: 1_000, fairValueUsd: 8_024, priceLabel: "Unusually low price" as const, gapUsd: 7_024 };
    const typoBadge: PriceBadge = {
      ...badge,
      label: "Unusually low price" as const,
      tone: "unknown",
      deltaUsd: -7_024,
      fairValueUsd: 8_024,
      sampleSize: 5,
    };
    const facts = radarVerdictFacts({ listing: typoListing, numbers: typoNumbers, badge: typoBadge, budgetUsd: 20_000 });
    expect(facts.priceRisk).toMatchObject({ kind: "too_good" });
    expect(facts.fairValueUsd).toBe(8_024);
    expect(facts.priceTone).toBe("unknown");
  });
});

describe("reviewPersonalCandidate failures", () => {
  it("does not alert on code price alone when SERV key is missing", async () => {
    const review = await reviewPersonalCandidate(
      {
        listing,
        numbers,
        badge,
        baseWhy: "Good price vs similar RAV4s.",
        budgetUsd: 18_000,
      },
      {
        fetchImpl: fetch,
        servKey: undefined,
        servModel: BASE_MODEL,
        timeoutMs: 8_000,
        searchId: "search-1",
        challenge: false,
        nowIso: "2026-11-10T06:00:00.000Z",
      },
      [],
    );
    expect(review.alertWorthy).toBe(false);
    expect(review.proofRecords.some((row) => row.purpose === "verdict_decide" && row.status === "skipped")).toBe(
      true,
    );
  });

  it("journals real HTTP error text and never shows a synthetic test id as response id", async () => {
    const synthetic = "synthetic-test-0fc22f78-ff49-41e6-9ac1-25ec62e96e62";
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { id: synthetic, error: { message: "Invalid schema for response_format", type: "invalid_request_error" } },
        { status: 400 },
      ),
    );
    const review = await reviewPersonalCandidate(
      {
        listing,
        numbers,
        badge,
        baseWhy: "Good price vs similar RAV4s.",
        budgetUsd: 18_000,
      },
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        servKey: "test-key",
        servModel: BASE_MODEL,
        timeoutMs: 8_000,
        searchId: "search-1",
        challenge: false,
        nowIso: "2026-11-10T06:00:00.000Z",
      },
      [],
    );
    expect(review.alertWorthy).toBe(false);
    expect(review.activity[0]?.ok).toBe(false);
    expect(review.activity[0]?.decision).toBe("http_error");
    expect(review.activity[0]?.note).toMatch(/SERV HTTP 400/i);
    expect(review.activity[0]?.responseId).toBeNull();
    const journal = journalFromRadarActivity(review.activity);
    expect(journal.steps[0]?.responseId).toBeNull();
    expect(journal.steps[0]?.why).toMatch(/SERV HTTP 400/i);
    expect(journal.steps[0]?.why).not.toMatch(/Agent call failed\.?$/);
  });

  it("still calls SERV for an unusually low typo-like ask when comps exist", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ id: "resp_d_alert_test", output_text: '{"verdict":"needs_inspection","note":"The ask of 1000 is far below 8024."}' }, { status: 200 }),
    );
    const typoListing = { ...listing, priceUsd: 1_000, vin: "1G1ZE5ST4HF118731", year: 2017, make: "Chevrolet", model: "Malibu" };
    const typoNumbers = { ...numbers, priceUsd: 1_000, fairValueUsd: 8_024, priceLabel: "Unusually low price" as const, gapUsd: 7_024 };
    const typoBadge: PriceBadge = {
      ...badge,
      label: "Unusually low price" as const,
      tone: "unknown",
      deltaUsd: -7_024,
      fairValueUsd: 8_024,
      sampleSize: 5,
    };
    const review = await reviewPersonalCandidate(
      {
        listing: typoListing,
        numbers: typoNumbers,
        badge: typoBadge,
        baseWhy: "Unusually low price versus similar Malibus.",
        budgetUsd: 20_000,
      },
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        servKey: "test-key",
        servModel: BASE_MODEL,
        timeoutMs: 90_000,
        searchId: "search-1",
        challenge: false,
        nowIso: "2026-12-02T16:27:49.000Z",
      },
      [],
    );
    expect(fetchImpl).toHaveBeenCalled();
    expect(review.proofRecords.some((row) => row.purpose === "verdict_decide" && row.status === "skipped")).toBe(false);
  });

});
