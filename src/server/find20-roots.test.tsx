// @vitest-environment jsdom
/**
 * Live Find 20 (run_5e6b852f162e438cb505, 2017 Toyota Prius, Negotiate, Low). Roots, from the saved session and run:
 *  1. No car had a comps value while SERV's own prose quoted a local comps range. (a) The pricing pool was the
 *     40-row, model-varied display pool (one Prius), not every car the search saw, so the listings the loop's own
 *     get_market_comps returned never reached the price comparison. (b) The same-model top-up ran for 2 groups but
 *     the brief named only "Phoenix" (no ZIP), so the fetcher failed both with "no search ZIP" and 0 calls; the
 *     search's resolved centre now supplies the ZIP, and the reason is kept in the trail.
 *  2. Complaints: the run page copied the recalls row's status onto complaints ("queried with data") and the dossier
 *     said "not checked" for a lookup NHTSA did not answer. One fact per half, one word ("unavailable").
 *  3. The closing chat message was the search loop's pre-graph summary ("Inspect these two hybrids…") under the
 *     graph's Negotiate; the loop's "(inspect first)" note stood alone. 4. "queried with data" / "not attempted" on the
 *     run page vs "checked" / "not checked" in chat. 5. The graph's "Second: car_2 — also listed as…" reason was shown
 *     as a lowercase fragment. 6. "Prius Two" from a listing trim the VIN decode ("One/Two") could not confirm.
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CarDossierPanel } from "@/components/CarDossierPanel";
import { SourcesCheckedLine } from "@/components/SourcesCheckedLine";
import { honestTrim } from "@/domain/buyer-trim";
import { carSourceRows, FIND_EVIDENCE_SOURCES } from "@/domain/car-sources";
import { buildCarDossier, dossierCardView } from "@/domain/car-dossier";
import { dossierInputFromCandidate, govFromCandidate } from "@/domain/car-dossier-inputs";
import { readGraphRanking } from "@/domain/decide-graph-v4";
import { plainDecisionAction } from "@/domain/find-buyer-copy";
import { loopGovFacts, withLoopGovFacts } from "@/domain/loop-recalls";
import { formatSourceAttemptLine, sourceAttemptsFromEvidenceRows } from "@/domain/normalized-vehicle";
import { formatSourcesCheckedLine } from "@/domain/serv-evidence-gate";
import type { Listing } from "@/domain/types";
import { candidateFromListing } from "@/server/find-agent/map-to-decide";
import { scanComparisonListings } from "@/server/find-chat";
import { findCardCarsFor } from "@/server/find-graph-decide";
import { createResaleCompsFetcher } from "@/server/resale-comps";
import { topUpSameModelComps } from "@/server/scan-evidence";

const PRIUS = "JTDKBRFU4H3040965";
const synthVin = (i: number) => `JTDKARFU${String(i).padStart(9, "0")}`.slice(0, 17);
const id = { make: "TOYOTA", model: "Prius", year: 2017, series: "ZVW50L/ZVW51L", trim: "One/Two", bodyClass: null };
const listing = (vin: string, over: Partial<Listing> = {}): Listing =>
  ({ vin, year: 2017, make: "Toyota", model: "Prius", trim: "Two", miles: 110_000, priceUsd: 14_390, city: "Mesa", state: "AZ", zip: "85201", dealer: null, vdp: null, primaryImage: null, carfaxUrl: null, used: true, cpo: null, vehicleIdentity: id, ...over }) as Listing;

describe("Find 20 root 1: one comparison pool (every car the search saw) for cards, run page and graph", () => {
  const pick = listing(PRIUS);
  const others = Array.from({ length: 6 }, (_, i) => listing(synthVin(i), { priceUsd: 12_500 + i * 500, miles: 95_000 + i * 5_000 }));
  const seen = new Map([pick, ...others].map((l) => [l.vin, l] as const));

  it("the display pool alone (one Prius) gives no value; the scan's other listings do", () => {
    const cand = candidateFromListing(pick, PRIUS);
    const shownOnly = findCardCarsFor({ peers: [cand], ranked: [cand], marketPool: [pick], dossiers: [] });
    expect(shownOnly[0]!.fairValueUsd).toBeNull();
    const scan = scanComparisonListings(seen, new Set([PRIUS]));
    expect(scan.map((l) => l.vin)).toEqual(others.map((l) => l.vin));
    const withScan = findCardCarsFor({ peers: [cand], ranked: [cand], marketPool: [pick, ...scan], dossiers: [] });
    expect(withScan[0]!.fairValueUsd).not.toBeNull();
    expect(withScan[0]!.compCount).toBeGreaterThanOrEqual(3);
  });

  it("drops placeholder prices and the cars already shown", () => {
    const junk = listing(synthVin(50), { priceUsd: 1 });
    const scan = scanComparisonListings(new Map([...seen, [junk.vin, junk]]), new Set([PRIUS, others[0]!.vin]));
    expect(scan.some((l) => l.vin === junk.vin || l.vin === PRIUS || l.vin === others[0]!.vin)).toBe(false);
  });

  it("a brief with no ZIP made every same-model lookup fail with 0 calls; the reason now reaches the trail", async () => {
    const fetchSpy = vi.fn();
    const noZip = createResaleCompsFetcher({ fetch: fetchSpy as never, autodevKey: "k", zip: null, radiusMi: 50, kv: null as never, identity: null as never });
    const out = await topUpSameModelComps({ candidates: [pick], pool: [pick], fetchComps: noZip, budgetMs: 20_000 });
    expect(out.report.autodevCalls).toBe(0);
    expect(out.report.groups[0]).toMatchObject({ source: "failed", failure: "no search ZIP" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Find 20 root 2: complaints are their own fact, said once in one word", () => {
  const journal = [
    { kind: "tool", name: "get_recalls_complaints", ok: true, result: { make: "Toyota", model: "Prius", year: 2017, recallsAvailable: true, recallCount: 3, recalls: [], complaintsAvailable: false, complaintCount: null } },
  ];
  const cand = withLoopGovFacts(candidateFromListing(listing(PRIUS), PRIUS), loopGovFacts(journal));
  const dossier = buildCarDossier(dossierInputFromCandidate(cand, { gov: govFromCandidate(cand, { recallsAvailable: true, openParkIt: false, openParkOutside: false }) }));

  it("a complaints lookup NHTSA did not answer is 'unavailable', not 'not checked' and not 'queried with data'", () => {
    expect(cand.complaintsUnavailable).toBe(true);
    const fact = dossier.facts.find((f) => f.id === "complaints")!;
    expect(fact.state).toBe("unknown");
    expect(dossier.notChecked).not.toContain("NHTSA owner complaints (model year)");
    const view = dossierCardView(dossier);
    expect(view.noAnswer).toEqual(["NHTSA owner complaints (model year)"]);
    const { container } = render(<CarDossierPanel dossier={view} />);
    expect(container.textContent).toMatch(/Looked up, but the source did not answer \(not a clean result\): NHTSA owner complaints/);
    expect(container.textContent).not.toMatch(/Not checked:[^.]*complaints/i);
  });

  it("chat and run page split recalls and complaints the same way", () => {
    const rows = carSourceRows({ journalRows: [{ source: "recalls_complaints", status: "checked", label: "Recalls & complaints" }], dossier, required: FIND_EVIDENCE_SOURCES });
    expect(formatSourcesCheckedLine(rows)).toMatch(/Recalls \(checked\) · Complaints \(unavailable\)/);
    const attempts = sourceAttemptsFromEvidenceRows(rows);
    expect(attempts.find((a) => a.source === "complaints")!.status).toBe("unavailable");
    expect(formatSourceAttemptLine(attempts)).toMatch(/Recalls \(checked\) · Complaints \(unavailable\)/);
  });

  it("a later answered lookup wins over the failed one", () => {
    const answered = loopGovFacts([...journal, { ...journal[0]!, result: { ...journal[0]!.result, complaintsAvailable: true, complaintCount: 12 } }]);
    const row = withLoopGovFacts(candidateFromListing(listing(PRIUS), PRIUS), answered);
    expect(row.complaintCount).toBe(12);
    expect(row.complaintsUnavailable).toBeUndefined();
  });
});

describe("Find 20 roots 3–6: action word, status words, sentence starts, ambiguous trims", () => {
  it("every surface spells the actions the same way", () => {
    expect(plainDecisionAction("needs_inspection")).toBe("Inspect first");
    expect(plainDecisionAction("negotiate")).toBe("Negotiate");
    expect(plainDecisionAction("pass")).toBe("Pass");
  });

  it("the run page prints the chat's words: checked / not checked / too few", () => {
    const attempts = sourceAttemptsFromEvidenceRows([
      { source: "fuel_economy", status: "not_checked", label: "Fuel economy" },
      { source: "vin_decode", status: "checked", label: "VIN decode" },
      { source: "market_comps", status: "too_few", label: "Market comps" },
    ]);
    const { container } = render(<SourcesCheckedLine items={attempts} />);
    expect(container.textContent).toBe("Sources: Fuel economy (not checked) · VIN decode (checked) · Market comps (too few)");
  });

  it("a ranking reason written as the tail of 'Second: car_2 — …' starts like a sentence", () => {
    const ranking = readGraphRanking({
      text: "Pick: car_1\nAction: negotiate\nSecond: car_2 — also listed as a hybrid, but its structured drivetrain is unknown.\nThird: car_3 — xDrive trim, older.",
      slotToKey: new Map([["car_1", "A"], ["car_2", "B"], ["car_3", "C"]]),
      permittedKeys: ["A", "B", "C"],
      pickKey: "A",
    });
    const reasons = new Map((ranking?.ok ? ranking.entries : []).map((r) => [r.key, r.reason] as const));
    expect(reasons.get("B")).toBe("Also listed as a hybrid, but its structured drivetrain is unknown.");
    expect(reasons.get("C")).toBe("xDrive trim, older.");
  });

  it("an ambiguous VIN decode never confirms one of its trims", () => {
    expect(honestTrim("Two", "One/Two")).toBe("One or Two");
    expect(honestTrim(null, "One/Two")).toBe("One or Two");
    expect(honestTrim("Base", "One/Two")).toBe("Base");
    expect(honestTrim("SE", "SE")).toBe("SE");
    expect(candidateFromListing(listing(PRIUS), PRIUS).trim).toBe("One or Two");
  });
});
