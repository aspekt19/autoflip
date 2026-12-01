/**
 * Live Flip 17 (run_508a79ce886c4428a59d, 2020 Honda CR-V EX AWD, Negotiate). Roots fixed:
 *  1. The number check attached the nearest label ("target") to "$1725 high estimate" and flagged a correct figure.
 *     Label-by-word-distance is redesigned away: a figure is flagged only when it is none of the figures computed.
 *  2. The RAV4's "Lowered from High … misses the $1,500 flip target" came from code (resale-pnl's margin cap), not
 *     SERV. The cap is removed; the card names who set each confidence.
 *  3. "A fair-value figure was not provided" although fair_value had the max buy price: our wording told the graph
 *     never to call it a fair value while the fixed graph prompt decides by "fair value".
 *  4. The run page said "Fair price" for a Negotiate flip and "Priced below similar listings by $X" for profit.
 *  5. The HR-V set aside after the shortlist was counted "before the review" in the hard-limits line.
 *  6. Only a timer showed during decide: the decision now writes its real steps for a read-only status poll.
 */
import { describe, expect, it } from "vitest";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import { checkProseMoney, moneyMismatchLine } from "@/domain/prose-money-check";
import { resaleMoneyFacts } from "@/domain/resale-money-facts";
import { resaleActionWord, resaleChatCardView, resaleProfitLine } from "@/domain/resale-chat-card";
import { resaleActionLabel } from "@/domain/resale-outcome";
import { runReportModel, type RunView } from "@/domain/run-view";
import { graphReviewNote } from "@/domain/graph-review-plan";
import { setAsideLine } from "@/domain/resale-review-view";
import { MemoryKv } from "@/io/kv";
import { buildResaleDecideGraphInput, decideResalePick, resaleEligibilityContext, summarizeHardLimitDrops } from "@/server/resale-graph-decide";
import { decideProgressWriter, peekResaleChatProgress } from "@/server/resale-chat";
import { dallasSedanFlipRows, resaleAgentOk, resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import type { GraphRunResult } from "@/server/serv/graph";

const searchInput: ResaleSearchInput = {
  budgetUsd: 15_000, zip: "75201", distanceMiles: 50, bodyStyle: null, preferredMakes: [], preferredModels: [], yearMin: null, yearMax: null,
  milesMax: null, repairAbility: "unknown", targetProfitUsd: 1_500, asIs: false, sellWithinDays: null, timeToSell: "any", resaleChannel: "private_party", freeText: "",
};
const brief = { goal: "flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 15_000 }, hardConstraints: [{ key: "body_style", value: "sedan" }] } as unknown as ShopperBrief;

// The flagged screening car: 2020 Kia Sportage, profit low / mid / high $952 / $1,257 / $1,725, target $1,500.
function sportage() {
  const row = resaleRow({
    listing: resaleListing({ vin: "KNDPN3AC5L7750967", year: 2020, make: "Kia", model: "Sportage", miles: 80_000, priceUsd: 12_000 }),
    resaleMidUsd: 15_500,
    compCount: 20,
    profitMidUsd: 1_257,
    targetProfitUsd: 1_500,
  });
  return { ...row, profitLowUsd: 952, profitMidUsd: 1_257, rankingProfitMidUsd: 1_257, profitHighUsd: 1_725 };
}

describe("Flip 17 root 1: the number check flags only figures our software never computed", () => {
  const facts = [resaleMoneyFacts(sportage())];
  it("the live screening reason is not a mismatch: $1257 and $1725 are this car's mid and high profit", () => {
    const live = "Not shortlisted because its $1257 mid after-cost profit trails the target despite a $1725 high estimate.";
    expect(checkProseMoney(live, facts, "KNDPN3AC5L7750967")).toEqual([]);
    // Whatever word stands next to it: a computed figure is never "invented".
    expect(checkProseMoney("The target is $1725.", facts, "KNDPN3AC5L7750967")).toEqual([]);
  });
  it("an invented or calculated figure is still caught, with a plain line", () => {
    const [m, ...rest] = checkProseMoney("It would clear $2,340 after costs.", facts, "KNDPN3AC5L7750967");
    expect(rest).toEqual([]);
    expect(m).toMatchObject({ amountUsd: 2_340, car: "2020 Kia Sportage" });
    expect(moneyMismatchLine("the screening", m!)).toMatch(/the text quotes \$2,340 .*which is not any figure our software computed for the cars in this review\.$/);
  });
  it("rounding the text itself shows is honoured; a decimal k figure is read with its decimals", () => {
    expect(checkProseMoney("about $1.3k mid profit", facts, null)).toEqual([]); // 1,257 within $50 of $1.3k
    expect(checkProseMoney("about $1.7k high", facts, null)).toEqual([]); // 1,725 within $50 of $1.7k
    expect(checkProseMoney("about $1.5k target", facts, null)).toEqual([]);
    expect(checkProseMoney("about $4.2k", facts, null).map((m) => m.amountUsd)).toEqual([4_200]);
  });
  it("the budget and the offer options (asking price and 3/5/8/12% under) are known figures", () => {
    expect(checkProseMoney("within your $15,000 budget", facts, null, [15_000])).toEqual([]);
    expect(checkProseMoney("an offer of $11,040", facts, null)).toEqual([]); // 8% under $12,000
  });
});

describe("Flip 17 root 2: the profit target never lowers confidence in code; the card names who set it", () => {
  it("the estimate's label says it is our profit math's data check; the pick's says it is the review graph's", () => {
    const car = { ...sportage(), confidence: "High" as const, confidenceBasis: "Confidence High: 38 similar listings in this scan and listing age was available." };
    expect(resaleChatCardView({ car }).confidenceLine).toBe("Confidence: High (our profit math's data check) — 38 similar listings in this scan and listing age was available.");
    const pick = resaleChatCardView({ car, pick: { vin: car.vin, action: "negotiate", confidence: "medium" } as never });
    expect(pick.confidenceLine).toBe("Confidence: Medium (the review graph's rating for this pick)");
  });
});

describe("Flip 17 root 3: the graph is told that fair value is the fair_value field it has", () => {
  it("the requirements say fair value = fair_value = the max buy price, and never to call it missing", () => {
    const row = sportage();
    const built = buildResaleDecideGraphInput({ rows: [row], ctx: resaleEligibilityContext({ brief, searchInput }), targetProfitUsd: 1_500, v4: true });
    const req = String(built.input.shopper_requirements);
    expect(req).toMatch(/Wherever your instructions say fair value, they mean each car's fair_value field: the maximum buy price for the profit target/);
    expect(req).toMatch(/Never write that a fair value is missing or not provided when the car's fair_value has a number/);
    expect(req).not.toMatch(/Never call the maximum buy price a fair value/);
    expect((built.input.cars[0] as { fair_value: number | null }).fair_value).toBe(resaleMoneyFacts(row).values.max_buy![0]);
  });
});

describe("Flip 17 root 4: the run page uses Flip words, like the chat card", () => {
  it("Negotiate, not Fair price; the profit line, not a price gap", () => {
    expect(resaleActionWord("negotiate")).toBe("Negotiate");
    expect(resaleActionLabel("negotiate")).toBe("Negotiate");
    expect(resaleActionLabel("needs_inspection")).toBe("Inspect first");
    const view = {
      id: "run_508a79ce886c4428a59d", kind: "resale", phase: "finished", viewerIsOwner: true, permalink: "/run/run_508a79ce886c4428a59d",
      note: "", clarifications: [], limits: [], verdict: "negotiate", confidence: "Medium", confidenceReason: null, buyerMessage: null,
      creditsCharged: 1, failureReasons: [], steps: [], sources: ["cars_for_sale"], listings: [], picks: [],
    } as unknown as RunView;
    expect(runReportModel(view).verdictLine).toBe("Negotiate");
    expect(resaleProfitLine({ label: "at the $6,500 asking price", profitLowUsd: 364, profitMidUsd: 1_200, profitHighUsd: 2_000 })).toBe(
      "Profit after costs at the $6,500 asking price: $364 to $2,000 (mid $1,200)",
    );
    expect(resaleProfitLine(null)).toBe("Profit unknown: the resale value could not be estimated.");
  });
});

describe("Flip 17 root 5: one source for when a car was set aside", () => {
  const dropped = [
    { vin: "OVERBUDGET0000001", reason: "price" },
    { vin: "3CZRU6H10NM700001", reason: "title_brand" },
  ];
  const late = [{ key: "3CZRU6H10NM700001", stage: "after_shortlist" as const }];
  it("the hard-limits line counts only the early drop as before the review, and the late one as the journal says", () => {
    const line = summarizeHardLimitDrops(dropped, [], undefined, late)!;
    expect(line).toMatch(/^1 car was set aside before the review: 1 priced over the budget\./);
    expect(line).toMatch(/1 car was set aside after the shortlist, before the review graph's rounds because a fact learned late breaks a hard limit/);
    expect(line).not.toMatch(/with a branded title/);
  });
  it("the review note and the per-car line say the same stage", () => {
    const note = graphReviewNote({ rounds: [], timeLimited: false, eligible: 9, beyondCap: 0, setAside: [{ key: "3CZRU6H10NM700001", reason: "branded title", car: "2022 Honda HR-V Sport", stage: "after_shortlist" }] } as never);
    expect(note).toMatch(/set aside after the shortlist, before the review graph's rounds because a fact learned late breaks a hard limit: the 2022 Honda HR-V Sport/);
    expect(note).not.toMatch(/between rounds/);
    expect(setAsideLine({ key: "X", car: "2022 Honda HR-V Sport", reason: "branded title", stage: "after_shortlist" })).toMatch(/^Set aside after the shortlist, before the review graph's rounds: 2022 Honda HR-V Sport/);
    const knock = graphReviewNote({ rounds: [], timeLimited: false, eligible: 9, beyondCap: 0, setAside: [{ key: "Y", reason: "branded title", car: "2019 Mazda CX-5", stage: "between_rounds" }] } as never);
    expect(knock).toMatch(/set aside between rounds because/);
  });
});

describe("Flip 17 root 6: the decision's real steps reach a read-only status poll", () => {
  it("decideResalePick reports a graph round as it starts", async () => {
    const lines: string[] = [];
    const text = "Pick: car_1\nAction: buy\nConfidence: medium\nReview: kept\nIts ask is below its maximum buy price for your profit target.\nEvidence: car:x";
    await decideResalePick({
      agent: resaleAgentOk(dallasSedanFlipRows(), []),
      ctx: resaleEligibilityContext({ brief, searchInput }),
      searchInput,
      targetProfitUsd: 1_500,
      graphId: "gr_7eb13474261635a5",
      servKey: "test-key",
      nowYear: 2026,
      remainingMs: 200_000,
      onProgress: (l: string) => lines.push(l),
      runGraph: (async () => ({ ok: true, text, payload: {}, meta: { graphId: "g", runId: "r", responseId: null, steps: null } })) as never,
    } as never);
    expect(lines.some((l) => /^Review graph round 1 started \(\d+ cars?\)\.$/.test(l))).toBe(true);
  });
  it("the owner's peek reads the latest line; another account and a cleared status read nothing", async () => {
    const kv = new MemoryKv();
    await kv.set("resale:chat:v1:s1", JSON.stringify({ sessionId: "s1", userId: "u1", status: "searching", messages: [] }));
    const w = decideProgressWriter(kv, "s1");
    w.write("Screening done: 6 of 40 cars shortlisted for the review graph.");
    w.write("Seller pages read: 4 of 6.");
    await new Promise((r) => setTimeout(r, 0));
    expect((await peekResaleChatProgress(kv, "u1", "s1"))?.line).toBe("Seller pages read: 4 of 6.");
    expect(await peekResaleChatProgress(kv, "u2", "s1")).toBeNull();
    await w.clear();
    expect((await peekResaleChatProgress(kv, "u1", "s1"))?.line).toBeNull();
  });
});
