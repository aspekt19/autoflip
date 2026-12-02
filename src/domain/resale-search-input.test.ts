import { describe, expect, it } from "vitest";
import { needFromResaleSearchInput, parseResaleSearchInput, resaleSearchInputFromBrief } from "./resale-search-input";

describe("parseResaleSearchInput", () => {
  it("requires budget only", () => {
    const parsed = parseResaleSearchInput({ budgetUsd: "12000" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.input.budgetUsd).toBe(12_000);
    expect(parsed.input.zip).toBeNull();
    expect(parsed.input.repairAbility).toBe("unknown");
  });

  it("rejects missing budget", () => {
    const parsed = parseResaleSearchInput({});
    expect(parsed.ok).toBe(false);
  });

  it("rejects radius without ZIP", () => {
    const parsed = parseResaleSearchInput({ budgetUsd: 10_000, distanceMiles: 50 });
    expect(parsed.ok).toBe(false);
  });

  it("maps optional filters into a flip StructuredNeed", () => {
    const parsed = parseResaleSearchInput({
      budgetUsd: 15_000,
      zip: "68114",
      distanceMiles: 100,
      preferredMakes: "Honda, Toyota",
      milesMax: 80_000,
      bodyStyle: "SUV",
      repairAbility: "minor",
      timeToSell: "faster",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const need = needFromResaleSearchInput(parsed.input);
    expect(need.mode).toBe("flip");
    expect(need.budgetKnown).toBe(true);
    expect(need.budgetUsd).toBe(15_000);
    expect(need.zip).toBe("68114");
    expect(need.distanceMiles).toBe(100);
    expect(need.preferredMakes).toEqual(["Honda", "Toyota"]);
    expect(need.milesMax).toBe(80_000);
    expect(need.bodyStyle).toBe("SUV");
    expect(need.repairAbility).toBe("minor");
  });

  it("takes asIs and sellWithinDays only from form/SERV fields, never freeText", () => {
    const ignored = parseResaleSearchInput({
      budgetUsd: 12_000,
      freeText: "as-is flip, sell within 14 days",
      note: "within 7 days as is",
    });
    expect(ignored.ok).toBe(true);
    if (!ignored.ok) return;
    expect(ignored.input.asIs).toBe(false);
    expect(ignored.input.sellWithinDays).toBeNull();
    expect(ignored.input.freeText).toBe("as-is flip, sell within 14 days");

    const form = parseResaleSearchInput({
      budgetUsd: 12_000,
      asIs: true,
      sellWithinDays: 14,
      freeText: "whatever text",
    });
    expect(form.ok).toBe(true);
    if (!form.ok) return;
    expect(form.input.asIs).toBe(true);
    expect(form.input.sellWithinDays).toBe(14);
  });

  it("resaleSearchInputFromBrief copies structured asIs, skill, years and profit — not free-text", () => {
    const input = resaleSearchInputFromBrief({
      summary: "Find a flip near Dallas, no repair work, clean cars only.",
      budget: { maxUsd: 20_000, userQuote: "$20,000" },
      zip: "75201",
      radiusMi: 150,
      notes: "no repair work; clean cars only",
      asIs: true,
      repairAbility: "unknown",
      sellWithinDays: 30,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], milesMax: null, yearMin: null, yearMax: null, radiusWidened: false, judged: ["No repair work"], minProfitUsd: null },
    });
    expect(input.asIs).toBe(true);
    expect(input.repairAbility).toBe("unknown");
    expect(input.sellWithinDays).toBe(30);
    expect(input.budgetUsd).toBe(20_000);
    expect(input.zip).toBe("75201");
    expect(input.distanceMiles).toBe(150);
    expect(input.targetProfitUsd).toBeNull();
    const ignored = resaleSearchInputFromBrief({
      summary: "as-is flip, sell within 14 days, I can do major repairs",
      budget: { maxUsd: 12_000, userQuote: "12k" },
      zip: "75201",
      radiusMi: 50,
      notes: "as-is flip, sell within 14 days",
    });
    expect(ignored.asIs).toBe(false);
    expect(ignored.repairAbility).toBe("unknown");
    expect(ignored.sellWithinDays).toBeNull();
  });
});
