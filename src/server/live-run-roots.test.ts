import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import { validateFindSubmitPicks } from "@/domain/find-agent";
import { validateResaleSubmitPicks } from "@/domain/resale-agent";
import { eligibilityFromConfirmedFacts, findEligibilityContextFrom, findHardConstraintRejection } from "@/domain/find-hard-eligibility";
import { pickDiverse } from "@/domain/shortlist-diversity";
import { buildCarDossier, dossierCardView, dossierPromptText } from "@/domain/car-dossier";
import { identityFromVpicRow } from "@/domain/vehicle-identity";
import { journalServUsedLabel } from "@/domain/serv-decision-journal-copy";
import { briefTargetProfitUsd } from "@/domain/brief-target-profit";
import { capFindDecideGraphPeers, GRAPH_PEERS_PER_MODEL } from "@/server/find-graph-decide";
import { resaleOutcome } from "@/server/resale-graph-decide";
import { sellerPagesNote } from "@/server/car-dossier-enrich";
import { compGroupKey } from "@/domain/vehicle-identity";

const fixture = JSON.parse(readFileSync(new URL("./find-agent/fixtures/live-find-family-car.json", import.meta.url), "utf8"));

const hardConstraints = [
  { key: "make", value: "Honda, Toyota or Mazda" },
  { key: "body", value: "sedan" },
];
const fordSedan = {
  vin: "1FADP3F20GL219352",
  year: 2020,
  make: "Ford",
  model: "Fusion",
  bodyStyle: "Sedan",
  style: "Sedan",
  priceUsd: 12_000,
  miles: 40_000,
  distanceMiles: 10,
  accidentCount: 0,
};

describe("a loop pick that breaks a confirmed hard limit is refused at submit time", () => {
  const eligibility = eligibilityFromConfirmedFacts({ limits: briefLimits({ makes: ["Honda", "Toyota", "Mazda"], judged: ["sedan"] }), budgetUsd: 15_000, maxRadiusMi: 40, radiusWidenAgreed: false });
  const picks = {
    summary: "Fusion fits.",
    confidence: "medium" as const,
    picks: [{ vin: fordSedan.vin, label: "Fusion", action: "buy" as const, offerUsd: 11_500, why: "Clean ask." }],
    relaxedConditions: [],
    passReason: null,
  };
  it("Find: sends the loop back to search again instead of passing the pick on", () => {
    const res = validateFindSubmitPicks(picks, { listingsByVin: new Map([[fordSedan.vin, fordSedan]]), budgetUsd: 15_000, eligibility });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.issues.some((i) => /breaks the confirmed brief/.test(i.message))).toBe(true);
  });
  it("Find: accepts the same pick when the brief names its make", () => {
    const ok = eligibilityFromConfirmedFacts({ limits: briefLimits({ makes: ["Ford", "Honda", "Toyota"] }), budgetUsd: 15_000, maxRadiusMi: 40, radiusWidenAgreed: false });
    const res = validateFindSubmitPicks(picks, { listingsByVin: new Map([[fordSedan.vin, fordSedan]]), budgetUsd: 15_000, eligibility: ok });
    expect(res.ok).toBe(true);
  });
  it("Resale: the same gate", () => {
    const res = validateResaleSubmitPicks(
      { ...picks, picks: [{ ...picks.picks[0], riskNotes: null }] },
      {
        listingsByVin: new Map([[fordSedan.vin, fordSedan]]),
        budgetUsd: 15_000,
        pnlByVin: new Map([[fordSedan.vin, { vin: fordSedan.vin, profitMidUsd: 1_500, rankingProfitMidUsd: 1_500 }]]),
        eligibility,
      },
    );
    expect(res.ok).toBe(false);
  });
});

describe("the live Find run (family car, SUV or minivan)", () => {
  const ctx = findEligibilityContextFrom({ need: fixture.need, brief: fixture.confirmedBrief });
  it("no longer rejects the loop's minivan pick as the wrong body", () => {
    const van = fixture.offerPool.find((l: { model: string }) => l.model === "Pacifica");
    expect(van).toBeTruthy();
    expect(findHardConstraintRejection(van, ctx)).toBeNull();
  });
  it("sends the graph exactly the search agent's shortlist, not a code-filled set", () => {
    const trax = fixture.bestDeal.allRanked[0];
    const capped = capFindDecideGraphPeers({
      shortlistKeys: fixture.shortlistKeys,
      bestDeal: fixture.bestDeal as never,
      preferredKey: trax.key,
      maxCars: 5,
      need: fixture.need,
      marketPool: fixture.offerPool,
      brief: fixture.confirmedBrief,
    });
    const expected: string[] = [];
    const add = (key: string | null | undefined) => {
      const k = String(key ?? "").trim().toUpperCase();
      if (k && !expected.includes(k)) expected.push(k);
    };
    const fixtureKeys = (fixture.shortlistKeys ?? []) as string[];
    if (fixtureKeys.some((k: string) => String(k).trim().toUpperCase() === String(trax.key).trim().toUpperCase())) add(trax.key);
    for (const k of fixtureKeys) add(k);
    expect(capped.shortlistKeys.map((k) => k.toUpperCase())).toEqual(expected.slice(0, 5));
    expect(capped.peers.every((p) => expected.includes(String(p.key).toUpperCase()) || expected.includes(String(p.vin ?? "").toUpperCase()))).toBe(true);
  });
});

describe("graph peer cap with several models", () => {
  it("holds one model to the cap while other models are available", () => {
    const models = ["Trax", "Equinox", "RAV4", "CR-V"];
    const rows = models.flatMap((model, m) =>
      [0, 1, 2, 3].map((i) => ({ key: `V${m}${i}`, vin: `V${m}${i}`, make: "X", model, vehicleIdentity: { make: "X", model } })),
    );
    const out = pickDiverse(rows, { limit: 5, perGroup: GRAPH_PEERS_PER_MODEL, groupOf: (r) => compGroupKey(r as never) });
    const counts = new Map<string, number>();
    for (const r of out) counts.set(r.model, (counts.get(r.model) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(GRAPH_PEERS_PER_MODEL);
    expect(counts.size).toBe(3);
  });
});

describe("pickDiverse", () => {
  const rows = [...Array(30).fill("a"), ...Array(10).fill("b"), "c"].map((group, i) => ({ group, i }));
  it("keeps every model reachable inside a cap, and the room left is filled in order", () => {
    const out = pickDiverse(rows, { limit: 12, perGroup: 4, groupOf: (r) => r.group });
    expect(out).toHaveLength(12);
    expect(new Set(out.map((r) => r.group))).toEqual(new Set(["a", "b", "c"]));
    expect(out.filter((r) => r.group === "a").length).toBe(4 + 3);
  });
  it("returns everything when it fits", () => {
    expect(pickDiverse(rows.slice(0, 3), { limit: 10, perGroup: 1, groupOf: (r) => r.group })).toHaveLength(3);
  });
});

describe("size evidence from the VIN decode", () => {
  const row = {
    Make: "CHEVROLET", Model: "Trax", ModelYear: "2026", BodyClass: "Sport Utility Vehicle [SUV]/Multipurpose Vehicle [MPV]",
    Doors: "4", GVWR: "Class 1C: 4,001 - 5,000 lb (1,814 - 2,268 kg)", CurbWeightLB: "3040", ErrorCode: "0",
  };
  it("reads the published fields and leaves the unpublished ones null", () => {
    expect(identityFromVpicRow(row)?.size).toEqual({
      curbWeightLb: 3040, gvwrClass: "Class 1C: 4,001 - 5,000 lb (1,814 - 2,268 kg)", doors: 4, seats: null, seatRows: null, wheelbaseIn: null,
    });
  });
  it("is a dossier fact the graph reads and the card shows", () => {
    const dossier = buildCarDossier({
      key: "KL77LGEP5TC048825",
      listing: { vin: "KL77LGEP5TC048825", year: 2026, make: "Chevrolet", model: "Trax", vehicleIdentity: identityFromVpicRow(row) } as never,
    } as never);
    expect(dossierPromptText(dossier)).toMatch(/Size \(VIN decode\): curb weight 3,040 lb, GVWR Class 1C: 4,001 - 5,000 lb, 4 doors/);
    expect(dossierCardView(dossier).keyFacts.map((f) => f.label)).toContain("Size (VIN decode)");
  });
});

describe("the seller-page line", () => {
  it("counts what was read and says why the rest was not used", () => {
    expect(
      sellerPagesNote({ requested: 5, cacheHits: 0, pagesFetched: 5, pagesFailed: 3, servCalls: 1, noLink: 0, skippedOverCap: 0, interpreted: 2, unreadReasons: ["The seller's page blocked the request."] }),
    ).toBe("5 asked, 2 read and interpreted, 3 not used (The seller's page blocked the request).");
    expect(sellerPagesNote(null)).toBe("None asked: the seller-page step did not run for this decision.");
  });
});

describe("one outcome for the Flip page", () => {
  const base = { pickVin: null, decidedBy: "fallback" as const, why: "One conditional inspection candidate clears the $1,200 target.", fallbackReason: "no car met the hard limits", eligible: [], dropped: [{ vin: "X", reason: "make" }] };
  it("says no car was published, and never repeats the loop's account of a car", () => {
    const caps = ["The search loop's pick broke the makes; no car was published in its place."];
    expect(resaleOutcome(base, caps, "One conditional candidate clears the $1,200 target.").summary).toBe(caps[0]);
    const noCaps = resaleOutcome(base, [], "One conditional candidate clears the $1,200 target.");
    expect(noCaps.published).toBe(false);
    expect(noCaps.summary).toBe("No car met the hard limits, so no flip was published.");
    expect(noCaps.summary).not.toMatch(/clears/);
  });
  it("a published car is explained by the loop when the graph did not decide", () => {
    const out = resaleOutcome({ ...base, pickVin: "V", eligible: [{}] as never }, [], "Accord clears the target.");
    expect(out).toEqual({ published: true, summary: "Accord clears the target." });
  });
  it("the page header agrees: no car means no verdict, never 'the pick was published'", () => {
    expect(journalServUsedLabel({ servUsed: true, secondCheck: { role: "graph_fallback", noCar: true } })).toBe("no verdict was made");
    expect(
      journalServUsedLabel({
        servUsed: true,
        secondCheck: { role: "graph_fallback", noCar: true, detail: "No car was chosen: the search found no cars that meet the brief." },
      }),
    ).toBe("no car to decide on");
  });
});

describe("the Radar offer starts from the brief's profit", () => {
  it("is the confirmed $1,200, not a fixed default", () => {
    expect(briefTargetProfitUsd({ limits: briefLimits({ minProfitUsd: 1200 }) })).toBe(1200);
    const offer = readFileSync(new URL("../components/ResaleChatFlow.tsx", import.meta.url), "utf8");
    expect(offer).toMatch(/briefTargetProfitUsd\(confirmedBrief\)/);
  });
});

describe("chat result cards do not print the raw VIN", () => {
  it.each(["FindChatFlow.tsx", "ResaleChatFlow.tsx"])("%s", (file) => {
    const src = readFileSync(new URL(`../components/${file}`, import.meta.url), "utf8");
    expect(src).not.toMatch(/VIN \{/);
    // Find cards render through the shared FindCarCardView (live Find 21), which carries the dossier panel.
    expect(src).toMatch(file === "FindChatFlow.tsx" ? /FindCarCardView/ : /CarDossierPanel/);
  });
});

describe("Find trail: Market comps line from the cards' own comparison", () => {
  it("counts the shown cars from the same per-car comparison the badges read", async () => {
    const { findCompsNote } = await import("@/server/find-graph-decide");
    const note = findCompsNote(
      [{ key: "A" }, { key: "B" }],
      [
        { key: "A", priceBadge: {} as never, fairValueUsd: null, compCount: 1, dossier: null },
        { key: "B", priceBadge: {} as never, fairValueUsd: 18_000, compCount: 6, dossier: null },
      ],
    );
    expect(note).toBe("1 of 2 cars shown has a value from similar listings; 1 with too few similar listings.");
  });
});

describe("Flip chat shows the same cars as the run page (live Flip 10: the 9th car was cut in chat)", () => {
  it("the chat card list is not cut to 8; the decision's shown list (pick + alternatives) is the only limit", () => {
    const src = readFileSync(new URL("../components/ResaleChatFlow.tsx", import.meta.url), "utf8");
    expect(src).not.toMatch(/cars\.slice\(0,\s*8\)/);
  });
});
