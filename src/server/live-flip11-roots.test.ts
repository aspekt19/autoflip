/**
 * Live Flip 11 (run_6a2fed562720486c94d3): the screening model read all 527 eligible cars in one call and chose 5,
 * the review graph ranked the Sportage first and offered the $11,995 ask (Buy, Low). Three roots, fixed here:
 * the screening's reasons were not shown; cars it left out were labelled "not reviewed by the graph (past the review
 * cap…)"; the headline profit and target check were at an assumed 5% discount, not at the graph's offer.
 */
import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { readRun } from "@/io/run-store";
import { resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { profitAtOffer, resaleChatCardView, resaleMaxAskUsd, resaleProfitBasis } from "@/domain/resale-chat-card";
import { resaleCarReviewNote, resaleScreeningView, screeningReasonFor, type ResaleReviewForView } from "@/domain/resale-review-view";
import { NOT_REVIEWED_CAR_NOTE } from "@/domain/graph-review-plan";
import { renderRunPermalinkHtml, runReportModel } from "@/domain/run-view";
import { toRunView } from "@/domain/run";
import { syncResaleRun } from "@/server/run-sync";

const OWNER = "11111111-1111-1111-1111-111111111111";
const SPORTAGE = "KNDPM3AC5N7000001";
const CRV = "7FARW2H50NE000002";
const HRV = "3CZRU6H14NM731167";
const SORENTO = "5XYRL4LC8NG000004";

const sportage = resaleRow({
  listing: resaleListing({ vin: SPORTAGE, year: 2022, make: "Kia", model: "Sportage", miles: 60_000, priceUsd: 11_995 }),
  resaleMidUsd: 16_200,
  profitMidUsd: 0,
  targetProfitUsd: 1_500,
});
const sorento = resaleRow({
  listing: resaleListing({ vin: SORENTO, year: 2022, make: "Kia", model: "Sorento", miles: 70_000, priceUsd: 14_500 }),
  resaleMidUsd: 18_000,
  profitMidUsd: 0,
  targetProfitUsd: 1_500,
});

const review: ResaleReviewForView & { note: string; reviewed: number; eligible: number } = {
  reviewed: 4,
  eligible: 527,
  note: "The screening model read all 527 eligible cars in one call and chose 5 for the final decision, each with its own reason, in 24.2 s. The review graph reviewed 4 of the 4 shortlisted cars in one round.",
  reviewedKeys: [SPORTAGE, CRV, "1HGCV1F30LA000003", "JM1GL1VM0LA000005"],
  finalistKeys: [],
  screen: {
    ok: true,
    read: 527,
    eligible: 527,
    shortlist: [
      { key: SPORTAGE, reason: "Lowest ask with a clean history and a strong mid profit", car: "2022 Kia Sportage (11,995)" },
      { key: CRV, reason: "Popular model with steady resale", car: "2022 Honda CR-V ($16,500)" },
      { key: HRV, reason: "Good profit at a low ask", car: "2022 Honda HR-V Sport ($13,200)" },
    ],
    others: "The rest ask more for the same profit or have too few similar listings",
    ignoredKeys: [],
    responseId: "chatcmpl-EprDZCt5OcGUEyIMgvxQfxpwg5cAn",
    durationMs: 24_200,
  },
};
const ranking = [
  { key: SPORTAGE, rank: 1, reason: "Best profit at the ask." },
  { key: CRV, rank: 2, reason: "Its low-end profit estimate misses the target." },
];

describe("Live Flip 11: headline profit is at the graph's offer", () => {
  it("the assumed-discount math cleared the low estimate; at the graph's $11,995 offer the low misses", () => {
    expect(sportage.negotiatedOfferUsd).toBeLessThan(11_995);
    expect(profitAtOffer(sportage, sportage.negotiatedOfferUsd).profitLowUsd!).toBeGreaterThanOrEqual(1_500);
    const at = resaleProfitBasis(sportage, 11_995);
    expect(at.source).toBe("graph_offer");
    expect(at.profitLowUsd!).toBeLessThan(1_500);
    // Since Flip 12 the row's own figures are at the ask, so at an offer equal to the ask nothing moves.
    expect(at.profitLowUsd).toBe(sportage.profitLowUsd);
    expect(at).toMatchObject(profitAtOffer(sportage, 11_995));
  });

  it("the card's profit, target and purchase lines are at the offer; the assumed discount is a labelled second line", () => {
    const view = resaleChatCardView({ car: sportage, pick: { action: "buy", confidence: "low" }, graphOfferUsd: 11_995 });
    const at = profitAtOffer(sportage, 11_995);
    expect(view.profitLine).toMatch(/^Profit after costs at the review graph's offer of \$11,995: /);
    expect(view.profitLine).toContain(`$${at.profitLowUsd!.toLocaleString("en-US")}`);
    expect(view.targetLine).toBe(at.target.sentence);
    expect(view.targetLine).not.toMatch(/even at the low estimate/);
    expect(view.purchaseLine).toMatch(/^Profit math: buy price \$11,995 \(the review graph's offer/);
    expect(view.assumedLine).toMatch(/^Assumed discount \(secondary, not an offer\): if bought 5% under the ask, at \$11,395/);
    // Buy / Low is passed through as the graph said.
    expect(view.badge).toMatch(/Buy/);
    expect(view.confidenceLine).toMatch(/^Confidence: Low/);
  });

  it("with no graph offer the headline is at the ask, never at the assumed discount", () => {
    const view = resaleChatCardView({ car: sorento });
    expect(view.profitLine).toMatch(/^Profit after costs at the \$14,500 asking price/);
    expect(view.targetLine).toBe(profitAtOffer(sorento, 14_500).target.sentence);
  });

  it("max buy price: buying at it leaves the middle estimate at the target", () => {
    const max = resaleMaxAskUsd(sportage)!;
    expect(profitAtOffer(sportage, max).profitMidUsd!).toBeGreaterThanOrEqual(1_500);
    expect(profitAtOffer(sportage, max + 2).profitMidUsd!).toBeLessThan(1_500);
  });
});

describe("Live Flip 11: each car says how the review treated it, from the review's structure", () => {
  it("a car the screening left out says so, not 'past the review cap'", () => {
    const line = resaleCarReviewNote({ vin: SORENTO, isPick: false, review, ranking });
    expect(line).toMatch(/^Not shortlisted by the screening model, which read all 527 eligible cars in one call and chose 3/);
    expect(line).not.toBe(NOT_REVIEWED_CAR_NOTE);
  });
  it("a shortlisted car set aside before the graph, a ranked car, and the pick", () => {
    expect(resaleCarReviewNote({ vin: HRV, isPick: false, review, ranking })).toMatch(/^Shortlisted by the screening model, then set aside before the review graph/);
    expect(resaleCarReviewNote({ vin: CRV, isPick: false, review, ranking })).toBe("Ranked #2 by the review graph: Its low-end profit estimate misses the target.");
    expect(resaleCarReviewNote({ vin: SPORTAGE, isPick: true, review, ranking })).toBeNull();
    expect(screeningReasonFor(review, SPORTAGE)).toBe("Shortlisted by the screening model: Lowest ask with a clean history and a strong mid profit.");
    expect(screeningReasonFor(review, SORENTO)).toBeNull();
  });
  it("without a screening, the old graph-coverage lines stay", () => {
    const noScreen = { ...review, screen: null };
    expect(resaleCarReviewNote({ vin: SORENTO, isPick: false, review: noScreen, ranking })).toBe(NOT_REVIEWED_CAR_NOTE);
  });
  it("the screening block lists every shortlisted car with its reason and the note on the rest", () => {
    const view = resaleScreeningView(review)!;
    expect(view.picks.map((p) => p.key)).toEqual([SPORTAGE, CRV, HRV]);
    expect(view.picks[2]!.car).toBe("2022 Honda HR-V Sport ($13,200)");
    expect(view.others).toBe("Why the others were left out (the screening model's note): The rest ask more for the same profit or have too few similar listings.");
    expect(view.ignored).toBeNull();
  });
});

describe("Live Flip 11: the run page says what the chat says", () => {
  it("stores the screening, per-car review lines and the target at the graph's offer; renders them in the main body", async () => {
    const kv = new MemoryKv();
    const id = await syncResaleRun(kv, {
      ownerId: OWNER,
      note: "Flip a compact SUV.",
      client: {
        best: sportage as never,
        alternatives: [sorento as never],
        agentVerdict: { serv_steps: [], review, ranking, offer: { usd: 11_995, source: "graph" } },
        verdictAction: "buy",
        confidence: "Low",
        done: true,
        message: "Buy the Sportage.",
      },
    });
    const run = (await readRun(kv, id!))!;
    expect(run.screening?.picks).toHaveLength(3);
    const pick = run.listings.find((l) => l.vin === SPORTAGE)!;
    expect(pick.summary).toContain(`At the review graph's offer of $11,995: ${profitAtOffer(sportage, 11_995).target.sentence}`);
    expect(pick.summary).not.toMatch(/even at the low estimate/);
    expect(pick.reviewLine).toMatch(/^Shortlisted by the screening model: Lowest ask/);
    const alt = run.listings.find((l) => l.vin === SORENTO)!;
    // Since Flip 13 a car the screening left out carries no profit headline and is listed apart.
    expect(alt.summary).toBeNull();
    expect(alt.reviewRole).toBe("not_shortlisted");
    expect(alt.reviewLine).toMatch(/^Not shortlisted by the screening model/);
    const view = toRunView(run, OWNER);
    const model = runReportModel(view);
    expect(model.reviewNote).toMatch(/^The screening model read all 527/);
    expect(model.screening?.others).toMatch(/^Why the others were left out/);
    const html = renderRunPermalinkHtml(view);
    expect(html).toContain("How the cars were chosen");
    expect(html.indexOf("How the cars were chosen")).toBeLessThan(html.indexOf(`data-vin="${SPORTAGE}"`));
    expect(html).toContain("2022 Honda HR-V Sport ($13,200)");
    expect(html).toContain("Not shortlisted by the screening model");
  });
});
