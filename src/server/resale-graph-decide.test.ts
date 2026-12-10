import { listingBodyClass } from "@/domain/body-style";
import { buildServDecisionJournal } from "@/domain/serv-decision-step";
import { journalIntroFor, journalServUsedLabel } from "@/domain/serv-decision-journal-copy";
import { decoderDouble } from "@/io/vin-identity.test-support";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { briefLimits } from "@/domain/brief-limits";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import {
  dallasSedanFlipRows,
  resaleAgentOk,
  resaleListing,
  resaleRow,
} from "@/server/resale-agent/fixtures/resale-decide-rows";
import {
  buildResaleDecideGraphInput, RESALE_CORRECTION_PREFIX,
  decideResaleFromAgentLoop,
  parkAgentForDecide,
  resaleDecideGraphId,
  resaleEligibilityContext,
  resaleReasonWording,
  graphOfferTrailText,
  restoreAgentForDecide,
  shouldDeferResaleGraph,
  resaleAfterSearchDecideNote,
  RESALE_GRAPH_MAX_CARS,
  RESALE_NO_PROFIT_FACT,
} from "@/server/resale-graph-decide";
import type { GraphRunResult } from "@/server/serv/graph";
import type { ResaleAgentJournalEntry } from "@/server/resale-agent/loop";

const GRAPH = "gr_28beee6b8bffe5a9";
const ACCORD = "1HGCV1F30LA000001";
const CAMRY = "4T1B11HK5KU000002";
const SILVERADO = "1GCUYDED5LZ000004";
const CHEROKEE = "1C4PJLCB0KD000005";
const BAIT = "1HGCY1F30TA000006";

const brief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000 },
  hardConstraints: [
    { key: "make", value: "Honda, Toyota or Nissan" },
    { key: "body_style", value: "sedan" },
    { key: "max_miles", value: "100000" },
  ],
  // The make list is the objective limit code checks; "sedan" is judged by the screening model and the graph.
  limits: briefLimits({ makes: ["Honda", "Toyota", "Nissan"], judged: ["sedan"], milesMax: 100_000 }),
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

function graphReply(text: string, sent: string[] = []): (args: { instructions: string }) => Promise<GraphRunResult> {
  return async (args) => {
    sent.push(args.instructions);
    return { ok: true, text, payload: {}, meta: { graphId: GRAPH, runId: "run-1", responseId: null, steps: null } as GraphRunResult["meta"] };
  };
}

function reply(pick: string, action = "buy", why = "The Camry has the strongest stated expected profit and its ask is at or below fair value.") {
  return `Pick: ${pick}\nAction: ${action}\nConfidence: medium\nReview: confirmed\n${why}\nEvidence: car:${pick}, pnl:${pick}`;
}

function baitRow() {
  return resaleRow({
    listing: resaleListing({ vin: BAIT, year: 2026, make: "Honda", model: "Accord", miles: 4_000, priceUsd: 9_672 }),
    resaleMidUsd: null,
    compCount: 0,
    profitMidUsd: 8_000,
    targetProfitUsd: 1_500,
    distanceMiles: 14,
  });
}

async function decide(opts: {
  rows?: ReturnType<typeof dallasSedanFlipRows>;
  loopVin?: string;
  text?: string;
  graphId?: string | null;
  sent?: string[];
  runGraph?: (args: { instructions: string }) => Promise<GraphRunResult>;
}) {
  const rows = opts.rows ?? dallasSedanFlipRows();
  const agent = resaleAgentOk(rows, [{ vin: opts.loopVin ?? ACCORD, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null }]);
  return decideResaleFromAgentLoop({
    agent,
    identity: decoderDouble(agent.listingsByVin.values()),
    searchInput,
    brief,
    graphId: opts.graphId === undefined ? GRAPH : opts.graphId,
    servKey: "test-key",
    remainingMs: 200_000,
    nowYear: 2026,
    runGraph: (opts.runGraph ?? graphReply(opts.text ?? reply(CAMRY), opts.sent)) as never,
  });
}

describe("Resale decide chokepoint", () => {
  it("off-limit leak: a make-limited brief never sends, publishes or lists a car of another make", async () => {
    const sent: string[] = [];
    const out = await decide({ sent, loopVin: SILVERADO });
    const input = JSON.parse(sent[0]!);
    expect(input.permitted_car_keys).not.toContain(SILVERADO);
    expect(input.permitted_car_keys).not.toContain(CHEROKEE);
    expect(out.decision.dropped.map((d) => d.vin).sort()).toEqual([SILVERADO, CHEROKEE].sort());
    expect(out.decision.eligible.map((r) => r.vin)).not.toContain(SILVERADO);
    expect(out.delivery.best?.vin).toBe(CAMRY);
    expect(out.delivery.alternatives.map((r) => r.vin)).not.toContain(SILVERADO);
    expect(out.delivery.alternatives.map((r) => r.vin)).not.toContain(CHEROKEE);
  });

  it("an ineligible graph pick is rejected, labelled as fallback, and never replaced by another car", async () => {
    const out = await decide({ text: reply("car_9"), loopVin: SILVERADO });
    expect(out.decision.decidedBy).toBe("fallback");
    expect(out.decision.fallbackReason).toMatch(/not one of the permitted cars|could not be read/);
    // The loop's pick (a pickup) broke the body limit, so nothing is published in its place.
    expect(out.decision.pickVin).toBeNull();
    expect(out.delivery.best).toBeNull();
    const steps = out.delivery.agentVerdict?.serv_steps ?? [];
    expect(steps.at(-1)?.decided).toMatch(/^Decided by fallback: /);
  });

  it("no swap: the graph's eligible pick is published even when the loop chose another car", async () => {
    const out = await decide({ loopVin: ACCORD, text: reply(CAMRY) });
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.pickVin).toBe(CAMRY);
    expect(out.delivery.best?.vin).toBe(CAMRY);
    const step = out.delivery.agentVerdict?.serv_steps.at(-1);
    expect(step?.decided).toBe("Decided by the review graph.");
    expect(step?.model).toBe(`graph:${GRAPH}`);
    expect(step?.responseId).toBe("run-1");
    expect(JSON.stringify(step?.notes)).toContain("tentative pick");
    expect(JSON.stringify(out.delivery.agentVerdict)).not.toMatch(/Code overrode/i);
    expect(out.delivery.proofRecords?.some((p) => p.purpose === "resale_graph_decide" && p.status === "ok")).toBe(true);
  });

  it("no swap on fallback: a graph pick outside the shortlist falls back to the loop's own eligible pick", async () => {
    const out = await decide({ loopVin: ACCORD, text: reply(SILVERADO) });
    expect(out.decision.decidedBy).toBe("fallback");
    expect(out.decision.pickVin).toBe(ACCORD);
    expect(out.delivery.best?.vin).toBe(ACCORD);
  });

  it("bait price: the graph's action stands; the price risk is shown next to it as a warning", async () => {
    const rows = [...dallasSedanFlipRows(), baitRow()];
    const out = await decide({ rows, loopVin: BAIT, text: reply(BAIT, "buy", "Cheapest car with the biggest margin.") });
    expect(out.decision.pickVin).toBe(BAIT);
    expect(out.decision.action).toBe("buy");
    expect(out.decision.priceRisk?.kind).toBe("too_good_for_year");
    expect(out.decision.caps).toEqual([]);
    expect((out.decision.warnings ?? []).join(" ")).toMatch(/unusually low for a 2026 car/);
  });

  it("bait price: a placeholder ask under $1,000 never reaches the graph", async () => {
    const junk = resaleRow({
      listing: resaleListing({ vin: "1HGCV1F30LA000099", year: 2021, make: "Honda", model: "Accord", miles: 30_000, priceUsd: 499 }),
      resaleMidUsd: 19_000,
      profitMidUsd: 15_000,
      targetProfitUsd: 1_500,
      distanceMiles: 5,
    });
    const sent: string[] = [];
    const out = await decide({ rows: [...dallasSedanFlipRows(), junk], sent });
    expect(JSON.parse(sent[0]!).permitted_car_keys).not.toContain("1HGCV1F30LA000099");
    expect(out.decision.dropped).toContainEqual({ vin: "1HGCV1F30LA000099", reason: "price_implausible" });
  });

  it("no positive profit after costs: no resale is published and the review graph is not called", async () => {
    // Priced by code from same-model listings (identity from the VIN decode): five Altimas asking about what
    // the one we would buy asks, so the resale value cannot cover tax, title and recon.
    const mk = (vin: string, priceUsd: number, miles: number) =>
      resaleListing({ vin, year: 2020, make: "Nissan", model: "Altima", miles, priceUsd, distanceMiles: 10 });
    const listings = [
      mk("1N4BL4BV5LC000010", 14_000, 60_000),
      mk("1N4BL4BV5LC000011", 13_400, 61_000),
      mk("1N4BL4BV5LC000012", 13_500, 59_000),
      mk("1N4BL4BV5LC000013", 13_600, 62_000),
      mk("1N4BL4BV5LC000014", 13_300, 58_000),
      mk("1N4BL4BV5LC000015", 13_700, 60_500),
    ];
    const agent = resaleAgentOk([], [{ vin: listings[0]!.vin, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null }]);
    for (const l of listings) agent.listingsByVin.set(l.vin.toUpperCase(), l);
    const sent: string[] = [];
    const lost = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(listings),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "test-key",
      remainingMs: 200_000,
      nowYear: 2026,
      runGraph: graphReply(reply(listings[0]!.vin), sent) as never,
    });
    expect(sent).toHaveLength(0);
    expect(lost.decision.pickVin).toBeNull();
    expect(lost.decision.action).toBe("pass");
    expect(lost.decision.decidedBy).toBe("fact");
    expect(lost.decision.why).toBe(RESALE_NO_PROFIT_FACT);
    expect(lost.delivery.best).toBeNull();
  });

  it("labels the fallback honestly when no graph is configured, keeping the loop's eligible pick", async () => {
    const out = await decide({ graphId: null, loopVin: ACCORD });
    expect(out.decision.decidedBy).toBe("fallback");
    expect(out.decision.fallbackReason).toBe("no resale decide graph is configured");
    expect(out.delivery.best?.vin).toBe(ACCORD);
    expect(out.delivery.agentVerdict?.serv_steps.at(-1)?.decided).toBe(
      "Decided by fallback: no resale decide graph is configured.",
    );
  });

  it("falls back with the reason when the graph errors", async () => {
    const out = await decide({
      runGraph: async () => ({ ok: false, error: "timeout", transportErrorClass: "timeout", payload: null, meta: { graphId: GRAPH, runId: null, responseId: null, steps: null } as GraphRunResult["meta"] }),
    });
    expect(out.decision.fallbackReason).toBe("the graph timed out (limit 90.0 s)");
    expect(out.decision.pickVin).toBe(ACCORD);
    expect(out.delivery.proofRecords?.some((p) => p.purpose === "resale_graph_decide" && p.status !== "ok")).toBe(true);
  });

  it("builds a schema-valid v3 input with code-computed max buy and P&L text", () => {
    const rows = dallasSedanFlipRows().slice(0, 3);
    const ctx = resaleEligibilityContext({ brief, searchInput });
    const built = buildResaleDecideGraphInput({ rows, ctx, targetProfitUsd: 1_500, loopPickVin: ACCORD });
    expect(built.errors).toEqual([]);
    const camry = built.input.cars.find((c) => c.key === CAMRY)!;
    const row = rows.find((r) => r.vin === CAMRY)!;
    const rate = row.salesTaxUsd != null ? row.salesTaxUsd / row.askingUsd : 0;
    expect(camry.fair_value).toBe(Math.floor(row.askingUsd + ((row.rankingProfitMidUsd ?? 0) - 1_500) / (1 + rate)));
    expect(camry.listing_text).toMatch(/expected profit after costs if bought at the \$13,500 asking price: \$[\d,]+/);
    expect(camry.listing_text).toMatch(/sales tax/);
    expect(built.input.shopper_requirements).toMatch(/reseller/);
    expect(built.input.shopper_requirements).not.toMatch(/body sedan/);
  });

  it("job form limits are enforced too (API / MCP path); body is judged, never a code filter", () => {
    const ctx = resaleEligibilityContext({ brief: null, searchInput: { ...searchInput, bodyStyle: "Sedan", milesMax: 65_000 } });
    expect("bodyStyle" in ctx).toBe(false);
    expect(ctx.milesMax).toBe(65_000);
    expect(ctx.maxRadiusMi).toBe(50);
  });

  it("parks a finished loop for the next hop when too little time is left, and restores it intact", () => {
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 30_000 })).toBe(true);
    expect(shouldDeferResaleGraph({ graphId: GRAPH, servKey: "k", remainingMs: 120_000 })).toBe(false);
    expect(shouldDeferResaleGraph({ graphId: null, servKey: "k", remainingMs: 1_000 })).toBe(false);
    const agent = resaleAgentOk(dallasSedanFlipRows(), []);
    const back = restoreAgentForDecide(JSON.parse(JSON.stringify(parkAgentForDecide(agent))));
    expect(back.pnlByVin.get(CAMRY)?.askingUsd).toBe(agent.pnlByVin.get(CAMRY)?.askingUsd);
    expect(back.listingsByVin.size).toBe(agent.listingsByVin.size);
  });

  it("reads SERV_GRAPH_RESALE_DECIDE_ID and ignores malformed ids", () => {
    expect(resaleDecideGraphId({ SERV_GRAPH_RESALE_DECIDE_ID: GRAPH })).toBe(GRAPH);
    expect(resaleDecideGraphId({ SERV_GRAPH_RESALE_DECIDE_ID: "nope" })).toBeNull();
    expect(resaleDecideGraphId({})).toBeNull();
  });

  it("never calls the graph's max-buy figure a market 'fair value' in shopper text", () => {
    expect(resaleReasonWording("its $13,500 ask is at or below fair value")).toBe(
      "its $13,500 ask is at or below the maximum buy price for your profit target",
    );
  });
});

describe("Resale entry points share the chokepoint", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
  it("chat and job publish only through the shared decide step (stepResaleDecide → the same chokepoint)", () => {
    expect(read("src/server/resale-graph-decide.ts")).toMatch(/export async function stepResaleDecide[\s\S]*finishResaleDecide\(input, ctx, decided\)/);
    for (const file of ["src/server/resale-chat.ts", "src/server/resale-job.ts"]) {
      const src = read(file);
      expect(src).toContain("stepResaleDecide(");
      expect(src).not.toContain("mapResaleAgentLoopToSettle(");
    }
  });
  it("the chokepoint uses the same hard-eligibility check as Find and the shared price-risk rule", () => {
    const src = read("src/server/resale-graph-decide.ts");
    expect(src).toContain("findHardConstraintRejection(");
    expect(src).toContain("priceRiskFor(");
    expect(read("src/domain/find-publish-eligibility.ts")).toContain("findHardConstraintRejection");
  });
});

// ---- Prod run df861fdf (test account, 2026-11-28 13:30 UTC): "eligible sedans have no available P&L" ----
import fixture from "@/server/resale-agent/fixtures/prod-resale-graph-v1-listings.json";
import type { Listing } from "@/domain/types";
import { computeAndRememberPnl, createResaleAgentToolState } from "@/server/resale-agent/tools";
import { completeResalePnl } from "@/server/resale-graph-decide";
import { formatJournalStepSentences } from "@/domain/serv-decision-journal-copy";
import { stepFromResaleJournalStep } from "@/domain/serv-decision-step";
import { chatMessagesForDisplay } from "@/domain/serv-chat";
import { executeFindAgentTool } from "@/server/find-agent/tools";
import { resaleAgentStableInstructions } from "@/server/resale-agent/loop";

const SONATA = "5NPE24AF7KH740077";
const NOW = new Date("2026-11-28T12:00:00Z");
const prodBrief = {
  goal: "flip",
  zip: "75201",
  radiusMi: 50,
  budget: { maxUsd: 15_000, userQuote: "Buy at $15,000 or less" },
  hardConstraints: [
    { key: "bodyStyle", value: "sedan" },
    { key: "mileage", value: "under 100,000 miles" },
    { key: "location", value: "within 50 miles of ZIP 75201" },
  ],
  limits: briefLimits({ judged: ["sedan"], milesMax: 100_000 }),
} as unknown as ShopperBrief;
const prodInput: ResaleSearchInput = { ...searchInput };

function prodAgent(summary = "No verified profitable purchase: eligible sedans have no available P&L calculation. Pass pending verified economics.") {
  // The loop searched with bodyStyle=sedan (SERV's own search choice); body is not a code filter since Flip 15.
  const listings = (fixture.listings as unknown as Listing[]).filter((l) => listingBodyClass(l).cls === "sedan");
  const state = createResaleAgentToolState();
  for (const l of listings) state.listingsByVin.set(l.vin.toUpperCase(), l);
  // The loop's own P&L tool, exactly as in prod: priced against the scan only.
  computeAndRememberPnl(listings, state, { targetProfitUsd: 1_500 });
  return {
    loopRows: state.pnlByVin.size,
    agent: {
      ...resaleAgentOk([], [], summary),
      knownVins: listings.map((l) => l.vin),
      listingsByVin: state.listingsByVin,
      pnlByVin: state.pnlByVin,
    } as ReturnType<typeof resaleAgentOk>,
  };
}

describe("prod Resale run df861fdf: empty shortlist before the graph", () => {
  it("root cause: the loop's P&L tool prices none of a sparse scan (no model has 3 similar listings)", () => {
    expect(prodAgent().loopRows).toBe(0);
  });

  it("code computes a P&L row for every eligible car; unknown resale and profit are explicit, never guessed", () => {
    const { agent } = prodAgent();
    const ctx = resaleEligibilityContext({ brief: prodBrief, searchInput: prodInput });
    const out = completeResalePnl({ agent, ctx, searchInput: prodInput, now: NOW });
    expect(out.added).toBeGreaterThan(10);
    const sonata = out.rows.get(SONATA)!;
    expect(sonata.resaleMidUsd).toBeNull();
    expect(sonata.profitMidUsd).toBeNull();
    expect(sonata.clearsTarget).toBeNull();
    expect(sonata.confidence).toBe("Low");
    expect(sonata.negotiatedOfferUsd).toBeGreaterThan(0);
    expect(sonata.salesTaxUsd).not.toBeNull();
    expect(sonata.risks.join(" ")).toMatch(/resale value is unknown/i);
    // No SUV, pickup, van or placeholder / over-budget ask got a row.
    for (const row of out.rows.values()) {
      expect(row.listing.bodyStyle).not.toMatch(/suv|truck|van/i);
      expect(row.askingUsd).toBeGreaterThan(1_000);
      expect(row.askingUsd).toBeLessThanOrEqual(15_000);
    }
    expect(out.dropped.map((d) => d.reason)).toEqual(expect.arrayContaining(["price", "price_implausible"]));
    expect(out.dropped.map((d) => d.reason)).not.toContain("body");
  });

  it("the graph runs whenever at least one eligible car exists, and sees only eligible cars (max 5)", async () => {
    const { agent } = prodAgent();
    const sent: string[] = [];
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput: prodInput,
      brief: prodBrief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      now: NOW,
      nowYear: 2026,
      runGraph: graphReply(reply(SONATA, "negotiate", "The Sonata has one owner and no reported accidents; its profit is unknown."), sent) as never,
    });
    expect(sent).toHaveLength(1);
    const input = JSON.parse(sent[0]!);
    expect(input.permitted_car_keys.length).toBeGreaterThan(0);
    expect(input.permitted_car_keys.length).toBeLessThanOrEqual(5);
    const ctx = resaleEligibilityContext({ brief: prodBrief, searchInput: prodInput });
    for (const key of input.permitted_car_keys as string[]) {
      const l = (fixture.listings as unknown as Listing[]).find((x) => x.vin === key)!;
      expect(resaleListingRejectionForTest(l, ctx)).toBeNull();
    }
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.pickVin).toBe(SONATA);
    // The graph said negotiate with profit unknown: its action stands; code shows the unknown profit as a warning.
    expect(out.decision.action).toBe("negotiate");
    expect((out.decision.warnings ?? []).join(" ")).toMatch(/profit is unknown/);
    expect(out.delivery.best?.vin).toBe(SONATA);
    expect(out.delivery.agentVerdict?.serv_steps.at(-1)?.decided).toBe("Decided by the review graph.");
    expect(JSON.stringify(out.delivery.agentVerdict)).not.toMatch(/no car met the hard limits/i);
    // Live Flip run 9: "disagreed" with the same car and no reason. The record now says what differed.
    const second = out.delivery.agentVerdict!.second_pass!;
    const sameCar = out.decision.pickVin === out.decision.loopPickVin;
    expect(second.objection).toMatch(
      sameCar
        ? second.status === "agreed"
          ? /same car and action as the search agent/
          : /same car as the search agent but changed the action from .+ to Inspect first/
        : /different car|had not picked/,
    );
  });

  it("a graph 'pass' is published as no flip, with the graph's reason (not the loop's 'no P&L' line)", async () => {
    const { agent } = prodAgent();
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput: prodInput,
      brief: prodBrief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      now: NOW,
      runGraph: graphReply(reply(SONATA, "pass", "No car has a known resale value, so none can be called profitable.")) as never,
    });
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.pickVin).toBeNull();
    expect(out.delivery.best).toBeNull();
    expect(out.summary).toMatch(/none can be called profitable/);
    expect(out.summary).not.toMatch(/no available P&L/i);
    // Live Flip run 2: the graph looked at 8 eligible cars and passed, yet the header said "no car to decide on".
    const second = out.delivery.agentVerdict!.second_pass!;
    expect(second.noCar).toBeUndefined();
    const journal = buildServDecisionJournal({ proofRecords: [], agentVerdict: out.delivery.agentVerdict as never });
    expect(journalServUsedLabel(journal)).toBe("the review graph decided");
    expect(journalIntroFor(journal)).not.toMatch(/found none/);
    // The seller-page line is always recorded, including when the step did not run (no trace in live runs 1 and 2).
    const notes = out.delivery.agentVerdict!.serv_steps.at(-1)!.notes ?? [];
    expect(notes.find((n) => n.label === "Seller pages")?.text).toMatch(/^(None asked: |\d+ asked)/);
  });

  it("with no eligible car at all the graph is not called and the empty pool is labelled as fact", async () => {
    const { agent } = prodAgent();
    const strict = { ...prodBrief, budget: { maxUsd: 900 } } as unknown as ShopperBrief;
    let called = 0;
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput: { ...prodInput, budgetUsd: 900 },
      brief: strict,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      now: NOW,
      runGraph: (async () => {
        called += 1;
        throw new Error("must not be called");
      }) as never,
    });
    expect(called).toBe(0);
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.why).toMatch(/hard limits|found \d+ car/i);
    expect(out.delivery.agentVerdict!.second_pass!.noCar).toBe(true);
    expect(out.delivery.agentVerdict!.serv_steps.at(-1)?.decided).not.toMatch(/Decided by fallback/i);
  });
});

import { findHardConstraintRejection } from "@/domain/find-hard-eligibility";
function resaleListingRejectionForTest(l: Listing, ctx: Parameters<typeof findHardConstraintRejection>[1]) {
  return findHardConstraintRejection(
    { vin: l.vin, year: l.year, make: l.make, model: l.model, bodyStyle: l.bodyStyle, style: l.style ?? null, priceUsd: l.priceUsd, miles: l.miles, distanceMiles: l.distanceMiles ?? null },
    ctx,
  );
}

describe("no-pick copy and brief flow (same prod run)", () => {
  const step = (decided: string, changed: string, actor: "SERV" | "code" = "SERV") =>
    stepFromResaleJournalStep({
      id: "s", kind: "pick", actor, decided, why: "", inputsUsed: [], changed, model: null, responseId: null,
      recordedAt: "2026-11-28T13:32:36.018Z", rejected: null,
    });

  it("never says a car was picked when the step ended in pass", () => {
    for (const s of [
      step("Agentic Resale loop (tools)", "pass"),
      step("Decided by fallback: no car met the hard limits.", "pass", "code"),
      step("Decided by the review graph.", "pass"),
    ]) {
      expect(formatJournalStepSentences(s)).not.toMatch(/picked a car/i);
    }
    expect(formatJournalStepSentences(step("Decided by the review graph.", "pick=VIN"))).toMatch(/final pick/);
  });

  it("shows the brief once while the brief card is on screen", () => {
    const card = "Find profitable used sedan flips.\nBudget: $15,000";
    const msgs = [
      { role: "user", content: "flip sedans" },
      { role: "assistant", content: card },
    ];
    expect(chatMessagesForDisplay(msgs, card)).toHaveLength(1);
    expect(chatMessagesForDisplay(msgs, null)).toHaveLength(2);
    expect(chatMessagesForDisplay([...msgs, { role: "user", content: "ok" }], card)).toHaveLength(3);
  });

  it("a clarifying question reaches the shopper whatever its wording; only a confirmed brief closes asking", async () => {
    // The recorded R_INTAKE question (run_81d82c7c, 292 chars) used to be rejected by a regex on its text.
    const asked =
      "Please confirm: used sedans within 50 miles of ZIP 75201, purchase price at most $15,000, under 100,000 miles, targeting about $1,500 profit after fees. Any additional constraints, or should I proceed with these?";
    const state = createResaleAgentToolState();
    const deps = { autodev: { cache: new Map(), counter: {} } } as never;
    const res = await executeFindAgentTool("ask_shopper", { question: asked }, deps, state as never);
    expect(res.ok).toBe(true);
    expect((res.result as { question?: string }).question).toBe(asked);
    const fact = await executeFindAgentTool("ask_shopper", { question: "Will you do repairs, and how soon do you want to sell?" }, deps, state as never);
    expect(fact.ok).toBe(true);
    state.briefConfirmed = true;
    const late = await executeFindAgentTool("ask_shopper", { question: "Anything else?" }, deps, state as never);
    expect(late.ok).toBe(false);
    expect((late.result as { error?: string }).error).toBe("brief_confirmed_search_now");
  });

  it("the asked question text is logged", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const state = createResaleAgentToolState();
    await executeFindAgentTool("ask_shopper", { question: "Repairs ok?\nSell by when?" }, { autodev: { cache: new Map(), counter: {} } } as never, state as never);
    expect(info.mock.calls.map((c) => String(c[0])).some((l) => l.includes('ask_shopper confirmed=false question="Repairs ok? Sell by when?"'))).toBe(true);
    info.mockRestore();
  });

  it("the Resale prompt lets the agent ask once for cost facts but never to confirm in chat", () => {
    const p = resaleAgentStableInstructions();
    expect(p).toMatch(/Never ask the shopper to confirm the brief in chat/);
    expect(p).toMatch(/repairAbility/);
    expect(p).toMatch(/When they stated everything, call submit_brief immediately/);
  });
});

describe("the search agent's order drives the review shortlist", () => {
  it("puts every agent pick first, in the agent's order, then the rest in arrival order (no profit rank)", async () => {
    const { shortlistInAgentOrder, selectResaleCompsGroups } = await import("@/server/resale-graph-decide");
    const rows = dallasSedanFlipRows();
    const picks = [
      { vin: "3N1AB8CV4MY000003", action: "negotiate" as const, offerUsd: null, why: "w", riskNotes: null },
      { vin: ACCORD, action: "buy" as const, offerUsd: null, why: "w", riskNotes: null },
    ];
    const out = shortlistInAgentOrder(rows, picks).map((r) => r.vin);
    expect(out.slice(0, 2)).toEqual(["3N1AB8CV4MY000003", ACCORD]);
    expect(out).toHaveLength(rows.length);
    expect(new Set(out)).toEqual(new Set(rows.map((r) => r.vin)));
    const unpriced = rows.map((r) => ({ ...r, resaleMidUsd: null, profitMidUsd: null, rankingProfitMidUsd: null }));
    const groups = selectResaleCompsGroups(unpriced, { agentPicks: picks });
    expect(groups[0]!.vins).toContain("3N1AB8CV4MY000003");
  });

  it("gives the graph each car's profit range, target status and estimate dependability", () => {
    const ctx = resaleEligibilityContext({ brief, searchInput });
    const built = buildResaleDecideGraphInput({ rows: dallasSedanFlipRows(), ctx, targetProfitUsd: 1_500 });
    const text = built.input.cars.map((c) => (c as { listing_text?: string }).listing_text ?? "").join("\n");
    expect(text).toMatch(/profit target: /);
    expect(text).toMatch(/how dependable this estimate is: (High|Medium|Low)/);
    expect(text).toMatch(/range \$[\d,]+ to \$[\d,]+/);
    expect(built.input.shopper_requirements).toMatch(/You weigh the cars/);
  });

  it("a retry correction is marked as a private note to the graph, not a shopper requirement", () => {
    const ctx = resaleEligibilityContext({ brief, searchInput });
    const built = buildResaleDecideGraphInput({ rows: dallasSedanFlipRows(), ctx, targetProfitUsd: 1_500, corrections: ["A previous answer's offer was unusable."] });
    expect(built.input.shopper_requirements).toContain(`${RESALE_CORRECTION_PREFIX} A previous answer's offer was unusable.`);
    expect(RESALE_CORRECTION_PREFIX).toMatch(/never mention this note/);
  });
});

describe("Resale decide graph v4: ranking and offer", () => {
  const GRAPH4 = "gr_aaaaaaaaaaaaaaaa";
  const SENTRA = "3N1AB8CV4MY000003";
  const v4Reply = (offer: string) =>
    [
      `Pick: ${CAMRY}`,
      "Action: negotiate",
      "Confidence: medium",
      "Review: kept",
      `Rank 1: ${CAMRY} — most dependable profit.`,
      `Rank 2: ${ACCORD} — thinner profit.`,
      `Offer: ${offer}`,
      "The Camry clears the target.",
      `Evidence: car:${CAMRY}`,
    ].join("\n");

  async function pick(text: string, sent: string[] = []) {
    const { decideResalePick, capResaleDecision, orderByGraphRanking } = await import("@/server/resale-graph-decide");
    const rows = dallasSedanFlipRows();
    const agent = resaleAgentOk(rows, [{ vin: ACCORD, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null }]);
    const decided = capResaleDecision(
      await decideResalePick({
        agent,
        ctx: resaleEligibilityContext({ brief, searchInput }),
        searchInput,
        targetProfitUsd: 1_500,
        graphId: GRAPH4,
        servKey: "test-key",
        remainingMs: 200_000,
        nowYear: 2026,
        sellerText: null,
        runGraph: graphReply(text, sent) as never,
      }),
      2026,
    );
    return { ...decided, eligible: orderByGraphRanking(decided.eligible, decided.pickVin, decided.graphRanking) };
  }

  it("uses the graph's order for the alternatives and its validated offer", async () => {
    process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID = GRAPH4;
    try {
      const sent: string[] = [];
      const d = await pick(v4Reply("$12,900 — the ask is above the max ask for the target."), sent);
      expect(JSON.parse(sent[0]!).shopper_requirements).toMatch(/name the second-best and third-best flip by slot/);
      expect(d.pickVin).toBe(CAMRY);
      expect(d.action).toBe("negotiate");
      expect(d.eligible.map((r) => r.vin).slice(0, 2)).toEqual([CAMRY, ACCORD]);
      expect(d.eligible.map((r) => r.vin)).toContain(SENTRA);
      expect(d.graphRanking?.map((e) => e.key)).toEqual([CAMRY, ACCORD]);
      expect(d.graphOffer).toEqual({ usd: 12_900, reason: "The ask is above the max ask for the target.", percentUnder: null });
      expect(d.rankingNote).toMatch(/ranked all 2 cars/);
    } finally {
      delete process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID;
    }
  });

  it("console shape: pick + Second, offer step turned into dollars by code; the rest keep the agent's order", async () => {
    process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID = GRAPH4;
    try {
      const text = [
        `Pick: ${CAMRY}`,
        "Action: negotiate",
        "Confidence: medium",
        "Review: kept",
        `Second: ${ACCORD} — a clean comparison.`,
        "Third: none",
        "Offer: 3% under — the ask is a little above the max ask for the target.",
        "The Camry clears the target.",
        `Evidence: car:${CAMRY}`,
      ].join("\n");
      const d = await pick(text);
      expect(d.pickVin).toBe(CAMRY);
      expect(d.graphRanking?.map((e) => e.key)).toEqual([CAMRY, ACCORD]);
      expect(d.eligible.map((r) => r.vin).slice(0, 2)).toEqual([CAMRY, ACCORD]);
      expect(d.eligible.map((r) => r.vin)).toContain(SENTRA);
      const ask = d.eligible[0]!.askingUsd as number;
      expect(d.graphOffer).toEqual({ usd: Math.round(ask * 0.97), reason: "The ask is a little above the max ask for the target.", percentUnder: 3 });
      expect(d.rankingNote).toMatch(/ranked all 2 cars/);
    } finally {
      delete process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID;
    }
  });

  it("graph-authored reasons never show slot ids (any case)", async () => {
    process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID = GRAPH4;
    try {
      const text = [
        `Pick: ${CAMRY}`,
        "Action: negotiate",
        "Confidence: medium",
        "Review: kept",
        "Second: car_3 — Car_3's low estimate misses the target.",
        "Third: none",
        "Offer: 3% under — car_2 clears the target even at the low estimate",
        "Car_2 edges out car_1 on dependable profit.",
        `Evidence: car:${CAMRY}`,
      ].join("\n");
      const d = await pick(text);
      const shown = [d.why, d.graphOffer?.reason ?? "", ...(d.graphRanking ?? []).map((e) => e.reason ?? "")].join(" ");
      expect(shown).not.toMatch(/car_\d/i);
      expect(d.graphOffer?.reason).toMatch(/^The 20\d\d \w+/);
    } finally {
      delete process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID;
    }
  });

  it("an offer above the ask is rejected (never clamped) and the car is never swapped", async () => {
    process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID = GRAPH4;
    try {
      const d = await pick(v4Reply("$13,900 — anchor high."));
      expect(d.pickVin).toBe(CAMRY);
      expect(d.graphOffer).toBeNull();
      expect(d.offerNote).toMatch(/did not give a usable example offer/);
    } finally {
      delete process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID;
    }
  });

  it("a ranking naming an unknown car is not used, and the trail says so", async () => {
    process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID = GRAPH4;
    try {
      const d = await pick(`${v4Reply("$12,900 — ok")}\nRank 3: 1FAKEVIN000000000 — invented.`);
      expect(d.pickVin).toBe(CAMRY);
      expect(d.graphRanking).toBeNull();
      expect(d.rankingNote).toMatch(/ranking was not used/);
    } finally {
      delete process.env.SERV_GRAPH_RESALE_DECIDE_V4_ID;
    }
  });

  it("v3 stays as it was: no ranking request in the input and the agent's order for the alternatives", async () => {
    const sent: string[] = [];
    const out = await decide({ sent });
    expect(JSON.parse(sent[0]!).shopper_requirements).not.toMatch(/second-best and third-best/);
    expect(out.delivery.agentVerdict?.ranking ?? null).toBeNull();
  });
});

describe("v4 page wording", () => {
  it("names the maximum buy price without doubling the article", () => {
    expect(resaleReasonWording("the ask is below its $16,911 fair value")).toBe(
      "the ask is below its maximum buy price for your profit target ($16,911)",
    );
    expect(resaleReasonWording("well under its fair value")).toBe("well under its maximum buy price for your profit target");
  });

  it("says which offer step the graph chose", () => {
    expect(graphOfferTrailText(14_250, 5)).toBe(
      "The review graph chose 5% under the ask, $14,250 (example, not a seller quote); the profit at that offer is our math.",
    );
    expect(graphOfferTrailText(15_000, 0)).toMatch(/^The review graph chose the asking price, \$15,000/);
    expect(graphOfferTrailText(12_900, null)).toMatch(/^The review graph proposed \$12,900 \(example/);
  });
});

describe("facts learned from seller pages are gated before the graph sees the shortlist", () => {
  const titleBrief = {
    ...brief,
    hardConstraints: [...(brief as unknown as { hardConstraints: unknown[] }).hardConstraints, { key: "title", value: "no title problems" }],
    limits: briefLimits({ judged: ["sedan"], milesMax: 100_000, excludeTitleBrands: true }),
  } as unknown as ShopperBrief;
  const branded = (key: string) => ({
    state: "known" as const,
    reason: null,
    url: null,
    text: "This vehicle has a Branded Title",
    claims: [
      {
        kind: "title_status",
        statement: "The seller says the title is branded.",
        quote: "This vehicle has a Branded Title",
        concern: true,
        conflictsWith: null,
        source: "seller_stated",
      },
    ],
    droppedClaims: 0,
    checkedAt: "2026-11-29T00:00:00Z",
    key,
  });

  it("sets the seller-branded car aside, never sends it to the graph, and the graph's pick is published", async () => {
    const { decideResalePick } = await import("@/server/resale-graph-decide");
    const rows = dallasSedanFlipRows();
    const calls: string[][] = [];
    const sent: string[] = [];
    const d = await decideResalePick({
      agent: resaleAgentOk(rows, [{ vin: CAMRY, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null }]),
      ctx: resaleEligibilityContext({ brief: titleBrief, searchInput }),
      searchInput,
      targetProfitUsd: 1_500,
      graphId: GRAPH,
      servKey: "test-key",
      remainingMs: 200_000,
      nowYear: 2026,
      sellerText: (async (targets: ReadonlyArray<{ key: string }>) => {
        calls.push(targets.map((t) => t.key));
        const byKey = new Map(targets.map((t) => [t.key, t.key === CAMRY ? branded(t.key) : { state: "unknown", reason: null, url: null, text: null, claims: [], droppedClaims: 0, checkedAt: null }] as const));
        return { byKey, stats: { requested: targets.length, cacheHits: 0, pagesFetched: targets.length, pagesFailed: 0, servCalls: targets.length, noLink: 0, skippedOverCap: 0 } };
      }) as never,
      runGraph: graphReply(reply("car_1", "negotiate", "Its ask is below the maximum buy price."), sent) as never,
    });
    const input = JSON.parse(sent[0]!);
    expect(input.permitted_car_keys).not.toContain(CAMRY);
    expect(d.dropped).toContainEqual({ vin: CAMRY, reason: "title_brand" });
    expect(d.decidedBy).toBe("graph");
    expect(d.pickVin).toBe(input.permitted_car_keys[0]);
    expect(d.eligible.map((r) => r.vin.toUpperCase())).not.toContain(CAMRY);
    expect(calls.length).toBe(1);
  });
});


describe("Resale#6 graph handoff (search v4 finish → triage picks → screen)", () => {
  const PICKS = [
    "3GCUKHEL5TG323344",
    "JF2SKASC5KH485502",
    "KMHLM4DG8TU121240",
    "1FMCU0G65NUC01576",
    "KMHLL4DG7TU182694",
    "5FNYF6H01GB086522",
  ];

  function sedan(vin: string, i: number) {
    return resaleRow({
      listing: resaleListing({
        vin,
        year: 2020 - (i % 3),
        make: i % 2 === 0 ? "Honda" : "Toyota",
        model: i % 2 === 0 ? "Accord" : "Camry",
        miles: 40_000 + i * 1_000,
        priceUsd: 12_000 + i * 100,
        bodyStyle: "sedan",
      }),
      resaleMidUsd: 16_000,
      profitMidUsd: 2_000,
      targetProfitUsd: 1_500,
      distanceMiles: 10 + i,
    });
  }

  function serv(partial: { responseId: string; model: string; graphName: string; graphId: string; runId: string; callKind: "new" | "resume"; retried: boolean; step: "intake" | "search" | "triage" }) {
    return {
      kind: "serv" as const,
      latencyMs: 1,
      mode: "tools" as const,
      finishReason: "stop",
      hadToolCalls: partial.step === "search" && partial.callKind === "new",
      endpoint: "responses" as const,
      features: [],
      promptGuard: "not_used" as const,
      shadowRequested: false,
      shadowMaxIterations: null,
      shadowOutcome: null,
      featureRejections: [],
      featureFlags: [],
      ...partial,
    };
  }

  function searchJournal(found: number, triage?: { cars: number; picked: number; skipped?: boolean; note?: string }): ResaleAgentJournalEntry[] {
    const rows: ResaleAgentJournalEntry[] = [
      serv({
        responseId: "resp_intake",
        model: "gr_intake",
        graphName: "R_INTAKE",
        graphId: "gr_intake",
        runId: "run_intake",
        callKind: "new",
        retried: false,
        step: "intake",
      }),
      serv({
        responseId: "resp_search",
        model: "gr_556b2ef1f00627a4",
        graphName: "R_SEARCH",
        graphId: "gr_556b2ef1f00627a4",
        runId: "run_search",
        callKind: "resume",
        retried: false,
        step: "search",
      }),
      {
        kind: "tool" as const,
        name: "search_listings",
        ok: true,
        resultCount: found,
        summary: `search_listings → ${found} hits`,
        args: { zip: "75201" },
      },
      serv({
        responseId: "resp_a3586792-2c19-4ba0-9ae5-b55e4a34cb2d",
        model: "gr_baeb9e1cad6b2869",
        graphName: "R_TRIAGE",
        graphId: "gr_baeb9e1cad6b2869",
        runId: "a3586792-2c19-4ba0-9ae5-b55e4a34cb2d",
        callKind: "new",
        retried: true,
        step: "triage",
      }),
    ];
    if (triage) {
      rows.push({
        kind: "tool" as const,
        name: "search_triage",
        ok: true,
        summary: triage.skipped
          ? `R_TRIAGE skipped: ${triage.cars} eligible cars already fit the review.`
          : `R_TRIAGE picked ${triage.picked} of ${triage.cars} eligible cars.`,
        args: { cars: triage.cars, picked: triage.picked, skipped: triage.skipped === true, ...(triage.note ? { note: triage.note } : {}) },
      });
    }
    return rows;
  }

  it("triage picks from a v4 text-finish search reach R_SCREEN, not a code fallback", async () => {
    const extras = Array.from({ length: 32 }, (_, i) =>
      sedan(`1HGCV1F30LA${String(100000 + i).slice(-6)}`, i + 6),
    );
    const picked = PICKS.map((vin, i) => sedan(vin, i));
    const rows = [...picked, ...extras];
    const agent = {
      ...resaleAgentOk(rows, []),
      journal: searchJournal(38),
      reviewVins: PICKS,
      verdict: { summary: "Search finished; the picking graph chose cars to review.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    const screened: string[] = [];
    let decideCalled = 0;
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(PICKS),
      reviewAll: true,
      runScreen: async (body) => {
        const input = JSON.parse(body.user) as { cars: string };
        screened.push(...input.cars.split("\n").map((line) => line.split("|")[0]!));
        return {
          ok: true,
          text: JSON.stringify({
            shortlist: PICKS.slice(0, 5).map((key) => ({ key, reason: "Fits the brief." })),
            others: "The sixth car was left out of this shortlist.",
          }),
          model: "test",
          shadowOutcome: "",
          rawStatus: 200,
          proof: { openserv: { id: "chatcmpl-screen-resale6" } },
          httpAttempts: 1,
          transportPolicy: "production",
          responseShape: null,
        } as never;
      },
      runGraph: (async () => {
        decideCalled += 1;
        return { ok: true, text: reply(PICKS[0]!, "buy", "This Honda clears the profit target."), payload: {}, meta: { graphId: GRAPH, runId: "run-decide", responseId: "resp-decide", steps: null } };
      }) as never,
    });
    expect(screened.sort()).toEqual([...PICKS].sort());
    expect(decideCalled).toBeGreaterThan(0);
    expect(out.decision.decidedBy).toBe("graph");
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.pickVin).toBe(PICKS[0]);
    const kinds = out.delivery.journal.steps.map((s) => `${s.actor}:${s.kind}:${s.decided}`);
    expect(kinds.some((k) => k.includes("R_INTAKE"))).toBe(true);
    expect(kinds.some((k) => k.includes("R_SEARCH"))).toBe(true);
    expect(kinds.some((k) => k.includes("R_TRIAGE"))).toBe(true);
    expect(kinds.some((k) => /Screening:/i.test(k))).toBe(true);
    expect(kinds.some((k) => /Decided by the review graph/i.test(k))).toBe(true);
    expect(kinds.join(" ")).not.toMatch(/Decided by fallback/i);
    expect(kinds.join(" ")).not.toMatch(/Agentic Resale loop/i);
    const journal = buildServDecisionJournal({
      proofRecords: [],
      agentVerdict: out.delivery.agentVerdict as never,
      resaleJournal: out.delivery.journal,
    });
    const texts = journal.steps.map((s) => s.output).join(" | ");
    expect(texts).toMatch(/R_INTAKE/);
    expect(texts).toMatch(/R_SEARCH/);
    expect(texts).toMatch(/R_TRIAGE/);
  });

  it("every shortlisted car is reviewed or named as set aside, and the counts agree (live Flip run_85e68184)", async () => {
    const picked = PICKS.map((vin, i) => sedan(vin, i)).map((row, i) =>
      i >= 4 ? { ...row, profitLowUsd: -900, profitMidUsd: -300, profitHighUsd: 2_000, rankingProfitMidUsd: -300 } : row,
    );
    const extras = Array.from({ length: 6 }, (_, i) => sedan(`1HGCV1F30LA${String(300000 + i).slice(-6)}`, i + 6));
    const agent = {
      ...resaleAgentOk([...picked, ...extras], []),
      journal: searchJournal(12),
      reviewVins: PICKS,
      verdict: { summary: "Search finished; the picking graph chose cars to review.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(PICKS),
      reviewAll: true,
      runScreen: async () =>
        ({
          ok: true,
          text: JSON.stringify({ shortlist: PICKS.map((key) => ({ key, reason: "Fits the brief." })), others: "The rest were left out." }),
          model: "test",
          shadowOutcome: "",
          rawStatus: 200,
          proof: { openserv: { id: "chatcmpl-screen-counts" } },
          httpAttempts: 1,
          transportPolicy: "production",
          responseShape: null,
        }) as never,
      runGraph: (async () => ({ ok: true, text: reply(PICKS[0]!, "buy", "This Honda clears the profit target."), payload: {}, meta: { graphId: GRAPH, runId: "run-decide", responseId: "resp-decide", steps: null } })) as never,
    });
    const review = out.decision.review!;
    // The model chose 6; code set 4 aside before the rounds; the graph reviewed the other 2. One number for "shortlisted".
    expect(review.shortlisted).toBe(6);
    expect(review.eligible).toBe(2);
    expect(review.note).toMatch(/chose 6 for the final decision/);
    expect(review.note).toMatch(/reviewed 2 of the 6 shortlisted cars/);
    expect(review.note).toMatch(/4 cars were set aside after the shortlist, before the review graph's rounds/);
    const named = (review.setAside ?? []).filter((x) => x.stage === "after_shortlist").map((x) => x.key).sort();
    expect(named).toEqual([PICKS[1], PICKS[3], PICKS[4], PICKS[5]].sort());
    expect(review.note).not.toMatch(/chose 2 for the final decision/);
  });

  it("an empty triage list after cars were found is a fact, not 'the searches returned no cars'", async () => {
    const rows = PICKS.map((vin, i) => sedan(vin, i)).concat(
      Array.from({ length: 32 }, (_, i) => sedan(`1HGCV1F30LA${String(200000 + i).slice(-6)}`, i + 6)),
    ).map((row) => ({
      ...row,
      listing: { ...row.listing, priceUsd: 12_000, marketBand: "inventory" as const },
    }));
    const agent = {
      ...resaleAgentOk(rows, []),
      journal: searchJournal(38, { cars: 38, picked: 0, note: "none of the supplied cars has adequate supporting evidence." }),
      reviewVins: [] as string[],
      verdict: { summary: "Search finished; the picking graph chose no cars to review.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    let screenCalled = 0;
    let decideCalled = 0;
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(),
      reviewAll: true,
      runScreen: async () => {
        screenCalled += 1;
        throw new Error("screen must not run when triage picked no cars");
      },
      runGraph: (async () => {
        decideCalled += 1;
        throw new Error("decide must not run when triage picked no cars");
      }) as never,
    });
    expect(screenCalled).toBe(0);
    expect(decideCalled).toBe(0);
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.pickVin).toBeNull();
    expect(out.decision.why).toMatch(/The triage graph kept no cars, so the screen graph and the final review were not run/i);
    expect(out.decision.why).toMatch(/1 search ran and found 38 cars; 38 passed the hard limits/i);
    expect(out.decision.why).toMatch(/Its own reason: "none of the supplied cars has adequate supporting evidence"\./);
    expect(out.decision.why).not.toMatch(/0 passed the hard limits/i);
    expect(out.decision.why).not.toMatch(/searches returned no cars/i);
    expect(out.summary).toMatch(/The triage graph kept no cars, so the screen graph and the final review were not run/i);
    expect(out.delivery.agentVerdict!.second_pass!.objection).not.toMatch(/Decided by fallback/i);
    expect(out.delivery.agentVerdict!.serv_steps.at(-1)?.decided).not.toMatch(/Decided by fallback/i);
    const kinds = out.delivery.journal.steps.map((s) => `${s.actor}:${s.kind}:${s.decided}`);
    expect(kinds.some((k) => k.includes("R_INTAKE"))).toBe(true);
    expect(kinds.some((k) => k.includes("R_SEARCH"))).toBe(true);
    expect(kinds.some((k) => k.includes("R_TRIAGE"))).toBe(true);
    expect(kinds.join(" ")).not.toMatch(/Decided by fallback/i);
  });


  it("Resale#7: 19 in-budget cars plus 20 comps is not '0 of 39 passed the hard limits'", async () => {
    const inventory = Array.from({ length: 19 }, (_, i) =>
      resaleRow({
        listing: resaleListing({
          vin: `1HGCV1F30LA${String(300000 + i).slice(-6)}`,
          year: 2020,
          make: "Honda",
          model: "Accord",
          miles: 40_000,
          priceUsd: 12_000 + i * 100,
          bodyStyle: "sedan",
          marketBand: "inventory",
        }),
        resaleMidUsd: 16_000,
        profitMidUsd: 2_000,
        targetProfitUsd: 1_500,
        distanceMiles: 10,
      }),
    );
    const comps = Array.from({ length: 20 }, (_, i) =>
      resaleRow({
        listing: resaleListing({
          vin: `1HGCV1F30LB${String(400000 + i).slice(-6)}`,
          year: 2019,
          make: "Honda",
          model: "Accord",
          miles: 50_000,
          priceUsd: 15_100 + i * 20,
          bodyStyle: "sedan",
          marketBand: "comps",
        }),
        resaleMidUsd: 16_000,
        profitMidUsd: 500,
        targetProfitUsd: 1_500,
        distanceMiles: 12,
      }),
    );
    const agent = {
      ...resaleAgentOk([...inventory, ...comps], []),
      journal: searchJournal(19, { cars: 19, picked: 0 }),
      reviewVins: [] as string[],
      verdict: { summary: "Search finished; the picking graph chose no cars to review.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput: { ...searchInput, distanceMiles: 75 },
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(),
      reviewAll: true,
      runScreen: async () => {
        throw new Error("screen must not run when triage picked no cars");
      },
      runGraph: (async () => {
        throw new Error("decide must not run when triage picked no cars");
      }) as never,
    });
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.why).toMatch(/The triage graph kept no cars, so the screen graph and the final review were not run/i);
    expect(out.decision.why).toMatch(/1 search ran and found 39 cars \(19 in budget, 20 similar listings just over the budget kept for comparison\); 19 passed the hard limits/i);
    expect(out.decision.why).not.toMatch(/0 passed the hard limits/i);
    expect(out.decision.why).not.toMatch(/found 39 cars;/i);
  });

  it("does not blame the picking graph when no car passed the hard limits", async () => {
    const comps = Array.from({ length: 20 }, (_, i) =>
      resaleRow({
        listing: resaleListing({
          vin: `1HGCV1F30LC${String(500000 + i).slice(-6)}`,
          year: 2019,
          make: "Honda",
          model: "Accord",
          miles: 50_000,
          priceUsd: 15_200,
          bodyStyle: "sedan",
          marketBand: "comps",
        }),
        resaleMidUsd: 16_000,
        profitMidUsd: 400,
        targetProfitUsd: 1_500,
        distanceMiles: 12,
      }),
    );
    const agent = {
      ...resaleAgentOk(comps, []),
      journal: searchJournal(0, { cars: 0, picked: 0, skipped: true }),
      reviewVins: [] as string[],
      verdict: { summary: "Search finished.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(),
      reviewAll: true,
      runScreen: async () => {
        throw new Error("screen must not run");
      },
      runGraph: (async () => {
        throw new Error("decide must not run");
      }) as never,
    });
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.why).not.toMatch(/picking graph|triage graph kept no cars/i);
    expect(out.decision.why).toMatch(/1 search ran and found 20 cars \(0 in budget, 20 similar listings just over the budget kept for comparison\); 0 passed the hard limits/i);
  });

  it("a confirmed profit target is a hard limit: cars whose known high-end profit is below it are dropped, and if none remain there is no fallback pick", async () => {
    const cars = [
      { vin: "1HGCV1F30LA100001", make: "Honda", model: "Accord" },
      { vin: "4T1B11HK5KU100002", make: "Toyota", model: "Camry" },
      { vin: "1N4AL3AP1EC100003", make: "Nissan", model: "Altima" },
      { vin: "1HGCV2F30LA100004", make: "Honda", model: "Civic" },
      { vin: "4T1B11HK5KU100005", make: "Toyota", model: "Corolla" },
      { vin: "3N1AB8CV4MY100006", make: "Nissan", model: "Sentra" },
      { vin: "1HGCV1F30LA100007", make: "Honda", model: "Insight" },
      { vin: "4T1BZ1HK5KU100008", make: "Toyota", model: "Avalon" },
    ];
    const vins = cars.map((c) => c.vin);
    const rows = cars.map((c, i) =>
      resaleRow({
        listing: resaleListing({
          vin: c.vin,
          year: 2020,
          make: c.make,
          model: c.model,
          miles: 40_000,
          priceUsd: 12_000,
          bodyStyle: "sedan",
        }),
        resaleMidUsd: 14_000,
        profitMidUsd: 400,
        targetProfitUsd: 1_500,
        distanceMiles: 10 + i,
      }),
    );
    // Same-model comps at $14,000 so completeResalePnl (which re-prices when identity is required)
    // still yields a known mid above 0 and a known high below the $1,500 target.
    const comps = cars.flatMap((c, i) =>
      Array.from({ length: 6 }, (_, j) =>
        resaleListing({
          vin: `${c.vin.slice(0, 11)}${String(200 + i * 10 + j).padStart(6, "0")}`,
          year: 2020,
          make: c.make,
          model: c.model,
          miles: 40_000,
          priceUsd: 14_000,
          bodyStyle: "sedan",
        }),
      ),
    );
    const base = resaleAgentOk(rows, []);
    const agent = {
      ...base,
      listingsByVin: new Map([...base.listingsByVin, ...comps.map((l) => [l.vin.toUpperCase(), l] as const)]),
      journal: searchJournal(8),
      reviewVins: vins,
      verdict: { summary: "Search finished; the picking graph chose cars to review.", confidence: "medium" as const, picks: [], relaxedConditions: [] },
    };
    let decideCalled = 0;
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble(agent.listingsByVin.values()),
      searchInput,
      brief,
      graphId: GRAPH,
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      candidateVins: new Set(vins),
      reviewAll: true,
      runScreen: async () =>
        ({
          ok: true,
          text: JSON.stringify({
            shortlist: vins.map((key) => ({ key, reason: "Included." })),
            others: "No cars were left out.",
          }),
          model: "test",
          shadowOutcome: "",
          rawStatus: 200,
          proof: { openserv: { id: "chatcmpl-screen-target" } },
          httpAttempts: 1,
          transportPolicy: "production",
          responseShape: null,
        }) as never,
      runGraph: (async () => {
        decideCalled += 1;
        throw new Error("decide must not run when nothing meets the target");
      }) as never,
    });
    expect(decideCalled).toBe(0);
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.pickVin).toBeNull();
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.why).toMatch(/Nothing meets your \$1,500 profit target/);
    expect(out.decision.review?.screen && !out.decision.review.screen.ok && out.decision.review.screen.limit).toBe("profit_target");
    const screen = out.decision.review?.screen;
    expect(screen && !screen.ok && screen.limit === "profit_target").toBe(true);
    expect(screen && "droppedForTarget" in screen ? screen.droppedForTarget : []).toHaveLength(8);
    expect(out.decision.review?.setAside ?? []).toHaveLength(8);
    const steps = out.delivery.agentVerdict?.serv_steps ?? [];
    expect(steps.some((s) => /Nothing meets your|dropped_for_target|high-end profit|Code limit|profit target/i.test(`${s.decided} ${s.why ?? ""} ${s.changed ?? ""}`))).toBe(true);
  });
});

describe("resaleAfterSearchDecideNote", () => {
  it("does not promise a screening model when at most one decide call of cars remains", () => {
    expect(resaleAfterSearchDecideNote(3)).toMatch(/review graph will compare 3 cars/i);
    expect(resaleAfterSearchDecideNote(3)).not.toMatch(/screening model/i);
    expect(resaleAfterSearchDecideNote(RESALE_GRAPH_MAX_CARS)).not.toMatch(/screening model/i);
    expect(resaleAfterSearchDecideNote(RESALE_GRAPH_MAX_CARS + 1)).toMatch(/screening model/i);
  });
});
