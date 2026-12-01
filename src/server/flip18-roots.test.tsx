// @vitest-environment jsdom
/**
 * Live Flip 18 (run_04472bb6578949cf91b2, 2022 Kia Sportage LX, Buy). Roots fixed:
 *  1. The trail's search-loop step said "did not settle on a car to flip" next to the graph's Buy: the loop's own
 *     first-pass suggestion was worded as the outcome. With a later final decision in the journal it is now named a
 *     suggestion, and the final decision is pointed to.
 *  2. The run page dropped the pick's profit line: the offer alignment for model prose also ran on our own profit
 *     line ("…at the review graph's offer of $11,995: …") and removed it.
 *  3. Not-shortlisted links: labels are derived for every host; the list is in a closed <details>, whose links have
 *     no rendered text until it is opened.
 *  4. "Screening done" and "Seller pages read" were written, then overwritten within milliseconds by the next start
 *     line; the last finished step now stays on the line next to the running one.
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { formatJournalStepSentences, journalStepViews, laterFinalDecisionAt } from "@/domain/serv-decision-journal-copy";
import type { ServDecisionStep } from "@/domain/serv-decision-step";
import { runReportModel, type RunView } from "@/domain/run-view";
import { carListingLink } from "@/domain/listing-link-label";
import { NotShortlistedList } from "@/components/NotShortlistedList";
import { decideResalePick, resaleEligibilityContext } from "@/server/resale-graph-decide";
import { dallasSedanFlipRows, resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import type { ShopperBrief } from "@/domain/shopper-brief";

const step = (output: string): ServDecisionStep => ({ step: "resale_pick", by: "SERV", output, status: "ok" }) as unknown as ServDecisionStep;

describe("Flip 18 root 1: the loop's first pass is a suggestion when the journal records a later decision", () => {
  const steps = [step("Agentic Resale loop (tools) · pass"), step("Screening: shortlisted 5 of 705 eligible cars · shortlist=a,b"), step("Decided by the review graph. · pick=KNDPM3AC5N7977565")];
  it("names the suggestion and points to the graph's final decision", () => {
    expect(laterFinalDecisionAt(steps, 0)).toBe("graph");
    const [loop] = journalStepViews(steps);
    expect(loop!.sentences).toBe("The search loop's first pass suggested no car to flip. That was only a suggestion: the review graph made the final decision below.");
    expect(loop!.sentences).not.toMatch(/did not settle on a car/);
  });
  it("a fallback decision is pointed to as such; without a later decision the old sentence stands", () => {
    const fb = [step("Agentic Resale loop (tools) · pick=X"), step("Decided by fallback: the graph timed out · pick=X")];
    expect(journalStepViews(fb)[0]!.sentences).toMatch(/^The search loop's first pass suggested a car\. That was only a suggestion: the final decision below says what was published\.$/);
    expect(formatJournalStepSentences(step("Agentic Resale loop (tools) · pass"))).toBe("The search looked through the listings and did not settle on a car to flip.");
  });
});

describe("Flip 18 root 2: the run page keeps the pick's profit line", () => {
  it("our profit line at the graph's offer is not removed by the prose offer alignment", () => {
    const line = "Profit after costs at the review graph's offer of $11,995: $1,048 to $2,281 (mid $1,702). At the review graph's offer of $11,995: Clears your $1,500 profit target at the middle estimate ($1,702) but not at the low estimate ($1,048).";
    const car = { vin: "KNDPM3AC5N7977565", year: 2022, make: "Kia", model: "Sportage", trim: "LX", priceUsd: 11_995, miles: 50_000, picked: true, summary: line, reason: "", reviewRole: "pick" };
    const view = {
      id: "run_04472bb6578949cf91b2", kind: "resale", phase: "finished", viewerIsOwner: false, permalink: "/run/run_04472bb6578949cf91b2", note: "",
      clarifications: [], limits: [], verdict: "buy", confidence: "Low", confidenceReason: null, buyerMessage: null, creditsCharged: 1,
      failureReasons: [], steps: [], sources: ["cars_for_sale"], listings: [car], picks: [car.vin],
    } as unknown as RunView;
    expect(runReportModel(view).listings[0]!.summary).toContain("Profit after costs at the review graph's offer of $11,995: $1,048 to $2,281 (mid $1,702)");
  });
});

describe("Flip 18 root 3: every not-shortlisted link has text", () => {
  it("the five live hosts get a label and render as named links", () => {
    const urls = [
      "https://www.autonation.com/cars/km8hb3ab6su307520/hyundai-kona-2025",
      "https://www.atlantabestusedcars.com/inventory/used-2020-honda-pilot-ex-l-5fnyf6h52lb035455-in-peachtree-corners-ga",
      "https://www.cobbluxurycars.com/inventory/KIA/SORENTO/624109SC/",
      "https://vipkars.com/vdp/24442626/Used-2018-Honda-Pilot-LX-2WD-for-sale-in-Marietta-GA-30060",
    ];
    const items = urls.map((u, i) => {
      const l = carListingLink(u)!;
      return { key: `K${i}`, title: `car ${i}`, facts: "$1", href: l.href, linkLabel: l.label };
    });
    const { container } = render(<NotShortlistedList items={items} read={705} />);
    const anchors = [...container.querySelectorAll("a")];
    expect(anchors).toHaveLength(4);
    for (const a of anchors) expect(a.textContent).toMatch(/^View listing on [a-z0-9.-]+\.[a-z]+$/);
  });
});

describe("Flip 18 root 4: a finished step stays visible next to the running one", () => {
  it("the round-start line carries the last finished step", async () => {
    const searchInput: ResaleSearchInput = {
      budgetUsd: 15_000, zip: "75201", distanceMiles: 50, bodyStyle: null, preferredMakes: [], preferredModels: [], yearMin: null, yearMax: null,
      milesMax: null, repairAbility: "unknown", targetProfitUsd: 1_500, asIs: false, sellWithinDays: null, timeToSell: "any", resaleChannel: "private_party", freeText: "",
    };
    const brief = { goal: "flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 15_000 }, hardConstraints: [{ key: "body_style", value: "sedan" }] } as unknown as ShopperBrief;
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
      reviewAll: false,
      sellerText: async (cars: Array<{ key: string }>) => ({ byKey: new Map(cars.map((c) => [c.key, { claims: [] }])), stats: null }),
      onProgress: (l: string) => lines.push(l),
      runGraph: (async () => ({ ok: true, text, payload: {}, meta: { graphId: "g", runId: "r", responseId: null, steps: null } })) as never,
    } as never);
    const read = lines.findIndex((l) => /^Seller pages read: \d+ of \d+\.$/.test(l));
    expect(read).toBeGreaterThanOrEqual(0);
    expect(lines.slice(read + 1).some((l) => /^Seller pages read: \d+ of \d+\. Review graph round 1 started/.test(l))).toBe(true);
  });
});
