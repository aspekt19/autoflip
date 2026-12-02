import { decoderDouble } from "@/io/vin-identity.test-support";
/**
 * Regression for the prod Resale flip of 2026-11-28 15:17 UTC (graph run 1be03b5a-…, test account).
 *
 * Published: a 2026 Elantra SEL Sport Plus, 6,302 mi, 1 reported accident, ask $14,100, resale
 * $21,551 / $22,476 / $22,956 from 20 similar listings and $6,220 mid profit, with confidence
 * "High", the step "failed · rule_override" and 72 raw VIN tags on the page.
 *
 * Where the $22,476 came from: the loop called get_market_comps for "2026 Hyundai Elantra" (no
 * price cap). Those 20 used 2026 Elantras all ask more than the $15,000 budget, so each is removed
 * as a candidate (the ":price" tags) but is still the market for the model: code priced the pick
 * against them (adjusted for miles, trim tier and the pick's accident). The ask is 63% of that
 * value, just above the 60% too-good line, so nothing flagged a near-new car $8k under 20 siblings.
 *
 * The persisted session keeps the published rows, journal and trail (fixture). It does not keep
 * the 20 comps' asks, so the end-to-end case uses 20 synthetic 2026 Elantras at $20.9k–$23.6k.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resaleGapRisk } from "@/domain/price-risk";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import { resaleChatCardView } from "@/domain/resale-chat-card";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import { buildServDecisionJournal, stepFromResaleJournalStep, summarizeSecondCheck } from "@/domain/serv-decision-step";
import { formatJournalStepSentences, formatJournalOriginMarker } from "@/domain/serv-decision-journal-copy";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { Listing } from "@/domain/types";
import { resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import {
  capResaleDecision,
  decideResaleFromAgentLoop,
  resalePriceRisk,
  summarizeHardLimitDrops,
  withResalePriceRisk,
  type ResaleDecision,
} from "@/server/resale-graph-decide";
import type { GraphRunResult } from "@/server/serv/graph";

type Fixture = {
  best: ResaleCandidatePnl;
  alternatives: ResaleCandidatePnl[];
  journal: ResaleDecisionJournal;
  agentVerdict: { serv_steps: Array<{ decided: string; rawResponse?: string | null }> };
};

const fx = JSON.parse(
  readFileSync(join(__dirname, "resale-agent/fixtures/prod-resale-graph-v3-session.json"), "utf8"),
) as Fixture;
const PICK = "KMHLM4DG8TU121240";
const GRAPH = "gr_28beee6b8bffe5a9";
const rawGraphAnswer = fx.agentVerdict.serv_steps.find((s) => /review graph/i.test(s.decided))!.rawResponse!;
const legacyPickStep = fx.journal.steps.find((s) => s.decided === "Decided by the review graph.")!;
const elantraVins = legacyPickStep.rejected!.split(", ").filter((t) => t.startsWith("KMHL")).map((t) => t.split(":")[0]!);

const brief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000 },
  hardConstraints: [
    { key: "body_style", value: "sedan" },
    { key: "max_miles", value: "100000" },
  ],
} as unknown as ShopperBrief;

const searchInput: ResaleSearchInput = {
  budgetUsd: 15_000,
  zip: "75201",
  distanceMiles: 50,
  bodyStyle: null,
  preferredMakes: [],
  preferredModels: [],
  yearMin: null,
  yearMax: null,
  milesMax: null,
  repairAbility: "unknown",
  targetProfitUsd: 1_500,
  asIs: false,
  sellWithinDays: null,
  timeToSell: "any",
  resaleChannel: "private_party",
  freeText: "",
};

/** 20 used 2026 Elantras over the budget, the shape get_market_comps returned (asks not persisted). */
function elantraComps(): Listing[] {
  const trims = ["SE", "SEL", "SEL Sport", "Limited"];
  return elantraVins.map((vin, i) => ({
    ...fx.best.listing,
    vin,
    trim: trims[i % trims.length]!,
    miles: 4_000 + i * 1_300,
    priceUsd: 20_900 + (i % 10) * 300,
    accidentCount: 0,
    ownerCount: 1,
    oneOwner: true,
    dealer: `Dealer ${i}`,
    vdp: `https://example.test/vdp/${vin}`,
    distanceMiles: 5 + i,
  }));
}

function graphReply(text: string): (args: { instructions: string }) => Promise<GraphRunResult> {
  return async () => ({ ok: true, text, payload: {}, meta: { graphId: GRAPH, runId: "1be03b5a-b82e-466d-b1f0-2f208093a9a2", responseId: null, steps: null } as GraphRunResult["meta"] });
}

async function replay() {
  // The loop priced the Altimas; its own get_flip_pnl call for the Elantra came back empty.
  const agent = resaleAgentOk(fx.alternatives, [
    { vin: PICK, action: "needs_inspection", offerUsd: null, why: "Loop pick.", riskNotes: null },
  ]);
  agent.listingsByVin.set(PICK, fx.best.listing);
  (agent as { journal: unknown[] }).journal = [
    { kind: "tool", name: "get_flip_pnl", args: { vins: [PICK] }, ok: true, summary: "get_flip_pnl → 0 cards, missing=1", result: { cards: [], missing: [PICK] } },
  ];
  for (const comp of elantraComps()) agent.listingsByVin.set(comp.vin.toUpperCase(), comp);
  return decideResaleFromAgentLoop({
    agent,
    identity: decoderDouble(agent.listingsByVin.values()),
    searchInput,
    brief,
    graphId: GRAPH,
    servKey: "test-key",
    remainingMs: 200_000,
    nowYear: 2026,
    now: new Date("2026-11-28T15:17:00Z"),
    runGraph: graphReply(rawGraphAnswer) as never,
  });
}

function checkBeforeBuyingNotes(verdict: { serv_steps: unknown[] }): string {
  const notes = (verdict.serv_steps.at(-1) as { notes?: Array<{ label: string; text: string }> }).notes ?? [];
  return notes.filter((n) => n.label === "Check before buying").map((n) => n.text).join(" ");
}

describe("prod Resale flip 2026-11-28: implausible P&L on a near-new car", () => {
  it("the published row was 63% of its resale value: under the 60% bait line, caught by the resale-gap guard", () => {
    const best = fx.best;
    expect(best.askingUsd / best.resaleMidUsd!).toBeGreaterThan(0.6);
    const risk = resalePriceRisk(best, 2026);
    expect(risk?.kind).toBe("resale_gap");
    expect(risk!.text).toMatch(/\$22,476 is 59% above the \$14,100 ask for a 2026 car with 6,302 miles/);
    expect(risk!.text).toMatch(/asking prices of 20 similar listings/);
    expect(risk!.text).toMatch(/reports 1 accident/);
  });

  it("the guard leads the car's risks and is stated next to the graph's decision, which stands; the car is never swapped", () => {
    const row = withResalePriceRisk(fx.best, 2026);
    expect(row.risks[0]).toMatch(/^The expected resale of \$22,476/);
    expect(row.confidence).toBe("Low");
    expect(row.profitMidUsd).toBe(fx.best.profitMidUsd);
    const decision = capResaleDecision(
      { decidedBy: "graph", pickVin: PICK, action: "needs_inspection", confidence: "medium", eligible: [row], caps: [], dropped: [] } as unknown as ResaleDecision,
      2026,
    );
    expect(decision.pickVin).toBe(PICK);
    expect(decision.action).toBe("needs_inspection");
    expect(decision.confidence).toBe("medium");
    expect(decision.caps).toEqual([]);
    expect((decision.warnings ?? []).join(" ")).toMatch(/Price warning: The expected resale/);
  });

  it("a buy on the same facts stays the graph's buy, with the price warning shown", () => {
    const row = withResalePriceRisk(fx.best, 2026);
    const decision = capResaleDecision(
      { decidedBy: "graph", pickVin: PICK, action: "buy", confidence: "high", eligible: [row], caps: [], dropped: [] } as unknown as ResaleDecision,
      2026,
    );
    expect(decision.action).toBe("buy");
    expect((decision.warnings ?? []).join(" ")).toMatch(/Price warning/);
  });

  it("an older car with plenty of comps and a normal gap is not flagged", () => {
    expect(resaleGapRisk({ askingUsd: 11_799, resaleMidUsd: 13_770, compCount: 14, year: 2020, miles: 79_999, nowYear: 2026 })).toBeNull();
    // Older car, wide gap, but 14 similar listings: the 60% rule alone decides.
    expect(resaleGapRisk({ askingUsd: 9_000, resaleMidUsd: 13_000, compCount: 14, year: 2016, nowYear: 2026 })).toBeNull();
    // Older car, wide gap, thin evidence: flagged.
    expect(resaleGapRisk({ askingUsd: 9_000, resaleMidUsd: 13_000, compCount: 3, year: 2016, nowYear: 2026 })?.kind).toBe("resale_gap");
  });

  it("the saved card called the accident history unknown although the listing reports 1 accident", () => {
    // The replay below shows the grounded line; this pins the contradiction that was published.
    expect(fx.best.listing.accidentCount).toBe(1);
    expect(fx.best.risks[0]).toMatch(/full accident history are unknown/);
  });

  it("replay: same pick, resale from the over-budget same-model listings, guard named next to the graph's action, journal truthful", async () => {
    const out = await replay();
    const best = out.delivery.best as ResaleCandidatePnl;
    expect(best.vin).toBe(PICK);
    expect(out.decision.decidedBy).toBe("graph");
    // Code recomputed the pick from the final pool: the 20 over-budget Elantras are its similar listings.
    expect(best.compCount).toBeGreaterThanOrEqual(3);
    expect(best.resaleMidUsd).not.toBeNull();
    expect(out.decision.dropped.filter((d) => d.reason === "price").map((d) => d.vin)).toEqual(expect.arrayContaining(elantraVins));
    // Grounded history line, consistent repair figure, guard first.
    expect(best.risks[0]).toMatch(/^The expected resale of \$[\d,]+ is \d+% above the \$14,100 ask for a 2026 car/);
    expect(best.risks).toContainEqual(expect.stringMatching(/^The listing reports 1 accident\./));
    expect(best.risks.join(" ")).not.toMatch(/full accident history are unknown/);
    expect(best.assumption).toContain(`Repair estimate: $${best.reconUsd.toLocaleString("en-US")}`);
    // The graph's choice, action and confidence stand; code states the price warning next to them.
    expect(out.decision.caps).toEqual([]);
    expect((out.decision.warnings ?? []).join(" ")).toMatch(/Price warning:/);

    const step = out.delivery.journal.steps.at(-1)!;
    expect(step.rejected).toBeNull();
    expect(step.limitedBy).toBeNull();
    expect(step.removed).toContain(`${elantraVins[0]}:price`);
    const view = stepFromResaleJournalStep(step);
    expect(view.status).toBe("ran");
    expect(view.origin).toBe("serv");
    expect(formatJournalStepSentences(view)).toMatch(/^The review graph made the final pick/);
    expect(formatJournalStepSentences(view)).not.toMatch(/did not finish|[A-Z0-9]{17}/);
    expect(formatJournalOriginMarker(view) ?? "").not.toMatch(/Limited by safety rule/);

    const verdict = out.delivery.agentVerdict!;
    expect(verdict.confidence).toBe(out.decision.confidence);
    expect(checkBeforeBuyingNotes(verdict)).toMatch(/Price warning/);
    expect(summarizeSecondCheck(verdict.second_pass).role).toBe("graph_decide");
    const notes = (verdict.serv_steps.at(-1) as { notes?: Array<{ label: string; text: string }> }).notes ?? [];
    const hard = notes.find((n) => n.label === "Hard limits")!.text;
    expect(hard).toMatch(/cars were set aside before the review: \d+ priced over the budget/);
    expect(hard).toMatch(/20 of the cars over the budget are the same model as a shortlisted car/);
    expect(hard).not.toMatch(/[A-Z0-9]{17}/);

    // The loop's own get_flip_pnl call came back empty, but the card has a code-computed profit.
    const sources = (out.delivery.sourcesCheckedByVin ?? {})[PICK] ?? [];
    expect(sources.find((r) => r.source === "flip_pnl")?.status).toBe("checked");

    const card = resaleChatCardView({ car: best, pick: { action: out.decision.action, confidence: out.decision.confidence } });
    // One confidence per card: the badge no longer carries a second label next to the estimate's.
    expect(card.badge).toBe("Pick · Inspect first");
    expect(card.confidence).toBe("Low");
    expect(card.confidenceLine).toMatch(/^Confidence: Low/);
    expect(card.confidenceLine).not.toMatch(/High/);
    expect(card.bodyLine).toMatch(/^Sedan/);
    expect(card.askLine).toMatch(/6,302 mi/);
    expect(card.compsLine).toBe(`Similar listings used: ${best.compCount}`);
    expect(card.vinLine).toMatch(/^VIN /);
    expect(card.purchaseLine).toMatch(/title\/fees \$84 \(Texas title and registration assumption; county local and inspection not included\) · repairs \$1,000 \(Lemonless repair assumption, not a shop quote\)/);
    expect(card.risks[0]).toMatch(/^The expected resale/);
  });
});

describe("prod Resale flip 2026-11-28: decision status and rejection display", () => {
  it("the saved session's pick step (hard-limit list stored in `rejected`) renders as ran, not failed · rule_override", () => {
    const view = stepFromResaleJournalStep(legacyPickStep);
    expect(view.status).toBe("ran");
    expect(view.origin).toBe("serv");
    expect(view.originReason).toBeNull();
    expect(view.removedDetail?.split(", ")).toHaveLength(72);
    expect(formatJournalStepSentences(view)).toBe(
      "The review graph made the final pick from the shortlist that already passed the checks. Profit figures came from code.",
    );
    expect(formatJournalOriginMarker(view)).toBe("");
    const journal = buildServDecisionJournal({ resaleJournal: fx.journal, agentVerdict: fx.agentVerdict as never });
    expect(journal.steps.every((s) => s.status === "ran")).toBe(true);
  });

  it("a real failure in `rejected` (Radar timeout) still shows as failed", () => {
    const view = stepFromResaleJournalStep({ ...legacyPickStep, actor: "SERV", rejected: "timeout" });
    expect(view.status).toBe("failed");
    expect(view.origin).toBe("rule_override");
  });

  it("rejections are counted by reason in plain English", () => {
    const dropped = legacyPickStep.rejected!.split(", ").map((t) => ({ vin: t.split(":")[0]!, reason: t.split(":")[1]! }));
    expect(summarizeHardLimitDrops(dropped)).toBe(
      "72 cars were set aside before the review: 37 priced over the budget, 28 not the body style asked for and 7 over the mileage limit.",
    );
  });

  it("the old card showed the generic family as the body; the canonical class is Sedan", () => {
    expect(fx.best.listing.bodyStyle).toBe("Car");
    const card = resaleChatCardView({ car: fx.best, pick: null });
    expect(card.bodyLine).toBe("Sedan · FWD");
    expect(card.badge).toBe("Alternative");
  });
});
