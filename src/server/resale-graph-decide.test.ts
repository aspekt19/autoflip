import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";
import {
  dallasSedanFlipRows,
  resaleAgentOk,
  resaleListing,
  resaleRow,
} from "@/server/resale-agent/fixtures/resale-decide-rows";
import {
  buildResaleDecideGraphInput,
  decideResaleFromAgentLoop,
  parkAgentForDecide,
  resaleDecideGraphId,
  resaleEligibilityContext,
  resaleReasonWording,
  restoreAgentForDecide,
  shouldDeferResaleGraph,
} from "@/server/resale-graph-decide";
import type { GraphRunResult } from "@/server/serv/graph";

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
  return decideResaleFromAgentLoop({
    agent: resaleAgentOk(rows, [{ vin: opts.loopVin ?? ACCORD, action: "buy", offerUsd: null, why: "Loop pick.", riskNotes: null }]),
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
  it("pickup/SUV leak: a sedan brief never sends, publishes or lists a pickup or SUV", async () => {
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

  it("bait price: a near-new car at an implausibly low ask is capped to inspect first with low confidence", async () => {
    const rows = [...dallasSedanFlipRows(), baitRow()];
    const out = await decide({ rows, loopVin: BAIT, text: reply(BAIT, "buy", "Cheapest car with the biggest margin.") });
    expect(out.decision.pickVin).toBe(BAIT);
    expect(out.decision.action).toBe("needs_inspection");
    expect(out.decision.confidence).toBe("low");
    expect(out.decision.priceRisk?.kind).toBe("too_good_for_year");
    expect(out.decision.caps.join(" ")).toMatch(/unusually low for a 2026 car/);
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

  it("no positive profit after costs is never published as a flip", async () => {
    const loss = resaleRow({
      listing: resaleListing({ vin: "1N4BL4BV5LC000010", year: 2020, make: "Nissan", model: "Altima", miles: 60_000, priceUsd: 14_000 }),
      resaleMidUsd: 13_500,
      profitMidUsd: -1_200,
      targetProfitUsd: 1_500,
      distanceMiles: 10,
    });
    const lost = await decide({ rows: [loss], loopVin: loss.vin, text: reply(loss.vin) });
    expect(lost.decision.pickVin).toBeNull();
    expect(lost.delivery.best).toBeNull();
    expect(lost.summary).toMatch(/expected profit after costs is -?\$/);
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
    expect(out.decision.fallbackReason).toBe("the graph timed out");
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
    expect(camry.fair_value).toBe(Math.round(row.askingUsd + (row.rankingProfitMidUsd ?? 0) - 1_500));
    expect(camry.listing_text).toMatch(/expected profit after costs \$[\d,]+/);
    expect(camry.listing_text).toMatch(/sales tax/);
    expect(built.input.shopper_requirements).toMatch(/reseller/);
    expect(built.input.shopper_requirements).toMatch(/body sedan/);
  });

  it("job form limits are enforced too (API / MCP path)", () => {
    const ctx = resaleEligibilityContext({ brief: null, searchInput: { ...searchInput, bodyStyle: "Sedan", milesMax: 65_000 } });
    expect(ctx.bodyStyle).toBe("Sedan");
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
      "its $13,500 ask is at or below the most you can pay and still hit the profit target",
    );
  });
});

describe("Resale entry points share the chokepoint", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
  it("chat and job publish only through decideResaleFromAgentLoop", () => {
    for (const file of ["src/server/resale-chat.ts", "src/server/resale-job.ts"]) {
      const src = read(file);
      expect(src).toContain("decideResaleFromAgentLoop(");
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
