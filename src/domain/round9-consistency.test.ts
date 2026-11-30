import { describe, expect, it } from "vitest";
import { resalePickHeading } from "./resale-presentation";
import { formatShopperBriefForPeople } from "./shopper-brief";
import { renderRunPermalinkHtml } from "./run-view";
import type { RunView } from "./run-view";

describe("round 9: run page and brief match the chat card", () => {
  it("labels an inspect-first graph pick as a pick, never 'no flip'", () => {
    expect(resalePickHeading("needs_inspection", true)).toBe("Pick · Inspect first");
    expect(resalePickHeading("buy", true)).toBe("Best flip");
    expect(resalePickHeading("pass", true)).toBe("No flip worth it here");
    expect(resalePickHeading("needs_inspection", false)).toBeNull();
  });

  it("the run page shows the pick heading and the review coverage note", () => {
    const view: RunView = {
      id: "run_abcdef0123456789abcd",
      kind: "resale",
      phase: "finished",
      viewerIsOwner: false,
      permalink: "/run/run_abcdef0123456789abcd",
      note: "",
      clarifications: [],
      limits: ["Budget up to $18,000."],
      verdict: "needs_inspection",
      confidence: "Medium",
      confidenceReason: null,
      buyerMessage: "The $15,569 2025 Hyundai Kona is the stronger choice.",
      creditsCharged: 1,
      failureReasons: [],
      steps: [],
      sources: ["cars_for_sale"],
      reviewNote: "The review graph compared all 8 cars in 2 groups.",
      listings: [
        {
          vin: "KM8HB3AB0SU000001",
          year: 2025,
          make: "Hyundai",
          model: "Kona",
          trim: "SE",
          priceUsd: 15569,
          miles: 9000,
          dealer: "Dallas Hyundai",
          vdp: "https://www.dallashyundai.example/used/KM8HB3AB0SU000001",
          city: "Dallas",
          state: "TX",
          picked: true,
          summary: "Priced below similar listings by $1,200 (after costs).",
        },
      ],
      picks: ["KM8HB3AB0SU000001"],
    };
    const html = renderRunPermalinkHtml(view);
    expect(html).toMatch(/Pick · Inspect first/);
    expect(html).not.toMatch(/No flip worth it here/);
    expect(html).toMatch(/compared all 8 cars in 2 groups/);
  });

  it("shows the brief as plain sentences, not raw key=value rows", () => {
    const text = formatShopperBriefForPeople(
      {
        summary: "Flip a small SUV.",
        budget: { maxUsd: 18000, userQuote: "18k" },
        zip: "75201",
        radiusMi: 100,
        notes: null,
        hardConstraints: [{ key: "make", value: "Hyundai, Kia" }],
        softConstraints: [{ key: "max_miles", value: "60000" }],
      },
      { confirmed: true },
    );
    expect(text).toMatch(/Budget: up to \$18,000\./);
    expect(text).toMatch(/Where: within 100 miles of 75201\./);
    expect(text).toMatch(/You asked for: .*Hyundai, Kia/);
    expect(text).not.toMatch(/Hard:|make=/);
  });
});
