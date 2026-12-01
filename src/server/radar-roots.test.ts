// Live Deal Radar (/radar, test account, Dec 1 2026): one paused resale watch (75201, sedan < $15k, profit ≥ $1,500).
// From KV: the global test-safety stop ("3-cycle safety limit", set by the Nov 29 14:05 UTC cron) stops every cron,
// Run now and Resume, but the feed never reported it; "Next run" showed a time although nothing was scheduled; five
// "Not reviewed … will retry on next Check" rows and the "price rating only" alerts belong to watches deleted on Nov 10–11
// (the code-only alerts predate the rule that only SERV raises an alert); SERV's review text and the journal printed
// stored field names and ids; and alerts read "distance unknown" when the feed row had no distance.
import { describe, expect, it } from "vitest";
import { enrichListingDistanceFromCentroidTable } from "@/domain/geo";
import { radarNextRunFor, remapLegacyServSkipAlert } from "@/domain/radar-legacy-skip";
import { buyerSafeResaleJournalText, formatResaleJournalInputId } from "@/domain/resale-journal-copy";

describe("Radar: alerts are SERV's; code-only rows are not alerts", () => {
  it("a stored code-only alert reads as not reviewed", () => {
    const row = { status: "new" as const, why: "2018 Toyota Corolla · $12,800. SERV was not available for this run; this alert uses the code price rating only." };
    expect(remapLegacyServSkipAlert(row).status).toBe("not_reviewed");
    expect(remapLegacyServSkipAlert({ ...row, status: "skipped" as const }).status).toBe("skipped");
  });
});

describe("Radar: the schedule line says what will happen", () => {
  const nextDailyIso = "2026-12-01T14:00:00.000Z";
  it("no next run while the test-safety stop is on, every watch is paused, or there is no plan", () => {
    expect(radarNextRunFor({ enabledWatches: 1, trialStopped: true, requiresPlan: false, nextDailyIso })).toEqual({
      nextRunAt: null,
      nextRunNote: "Not scheduled: test monitoring is stopped.",
    });
    expect(radarNextRunFor({ enabledWatches: 0, trialStopped: false, requiresPlan: false, nextDailyIso }).nextRunNote).toMatch(/every watch is paused/);
    expect(radarNextRunFor({ enabledWatches: 1, trialStopped: false, requiresPlan: true, nextDailyIso }).nextRunNote).toMatch(/no active Radar plan/);
    expect(radarNextRunFor({ enabledWatches: 1, trialStopped: false, requiresPlan: false, nextDailyIso })).toEqual({ nextRunAt: nextDailyIso, nextRunNote: null });
  });
});

describe("Radar: no stored field names or ids on the page", () => {
  it("SERV's review note with field names reads in words and dollars", () => {
    const text = buyerSafeResaleJournalText("2T1BURHE2JC055039 has askingUsd 12800, fairValueUsd 15679, profitMidUsd 1459, profitLowUsd -441, and confidence low.");
    expect(text).toBe("2T1BURHE2JC055039 has asking price $12,800, fair value $15,679, mid profit $1,459, low-end profit -$441, and confidence low.");
    expect(text).not.toMatch(/[a-z]Usd\b/);
  });

  it("the review graph's step reads as a decision, and watch and call ids are not printed", () => {
    expect(buyerSafeResaleJournalText("resale_graph_decide → needs_inspection for KMHLM4DG8TU121240")).toBe(
      "The review graph chose: get it inspected first for KMHLM4DG8TU121240",
    );
    expect(formatResaleJournalInputId("search:5adb736c-96be-4217-ab40-f86578aba88e")).toBe("your saved watch");
    expect(formatResaleJournalInputId("call:5dec4898-dd2e-4956-ae0a-969d2367f583")).toBe("");
    expect(formatResaleJournalInputId("check:resale_graph_decide")).toBe("the review graph");
    expect(buyerSafeResaleJournalText("based on search:5adb736c-96be-4217-ab40-f86578aba88e")).toBe("based on your saved watch");
  });
});

describe("Radar: distance from the watch's ZIP when the feed row has none", () => {
  it("fills miles from the ZIP centroids (no provider call)", () => {
    const [row] = enrichListingDistanceFromCentroidTable([{ distanceMiles: null, zip: "75040" }], "75201");
    expect(typeof row!.distanceMiles).toBe("number");
    expect(row!.distanceMiles!).toBeGreaterThan(5);
    expect(row!.distanceMiles!).toBeLessThan(40);
  });
});
