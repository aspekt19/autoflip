import { describe, expect, it } from "vitest";
import {
  SERV_CHAT_MAX_MESSAGE_CHARS,
  SERV_CHAT_MAX_USER_TURNS,
  SERV_TOPIC_SCOPE_RULE,
  briefLostStatedLimits,
  chatLimitViolation,
  checkBudgetUserQuote,
  formatShopperBriefCard,
  parseShopperBrief,
} from "./shopper-brief";

describe("checkBudgetUserQuote", () => {
  const transcript = "Shopper: Looking for an SUV under $25k near Austin.\n\nSERV: Got it.";

  it("null when both empty", () => {
    expect(checkBudgetUserQuote({ maxUsd: null, userQuote: null }, transcript)).toEqual({
      ok: true,
      status: "null",
    });
  });

  it("valid when quote is verbatim and maxUsd matches", () => {
    expect(
      checkBudgetUserQuote({ maxUsd: 25_000, userQuote: "under $25k" }, transcript),
    ).toEqual({ ok: true, status: "valid" });
  });


  it("accepts a quote that matches the transcript except for case or extra whitespace", () => {
    expect(
      checkBudgetUserQuote({ maxUsd: 25_000, userQuote: "Under  $25k" }, transcript),
    ).toEqual({ ok: true, status: "valid" });
  });

  it("fabricated when quote is not in transcript", () => {
    const r = checkBudgetUserQuote({ maxUsd: 25_000, userQuote: "max twenty five thousand" }, transcript);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("fabricated");
  });

  it("fabricated when maxUsd set without quote", () => {
    const r = checkBudgetUserQuote({ maxUsd: 25_000, userQuote: null }, transcript);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("fabricated");
  });

  it("mismatch when quote is present but maxUsd disagrees", () => {
    const r = checkBudgetUserQuote({ maxUsd: 40_000, userQuote: "under $25k" }, transcript);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe("mismatch");
  });
});

describe("parseShopperBrief + card", () => {
  it("parses a compact brief", () => {
    const parsed = parseShopperBrief({
      summary: "Family SUV near Austin",
      budget: { maxUsd: 25_000, userQuote: "under $25k" },
      zip: "78701",
      radiusMi: 50,
      notes: null,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(formatShopperBriefCard(parsed.brief)).toMatch(/Budget: \$25,000/);
    expect(formatShopperBriefCard(parsed.brief)).toMatch(/50 mi/);
    expect(formatShopperBriefCard(parsed.brief)).not.toMatch(/nationwide OK/i);
  });

  it("requires radiusMi when zip/city is set (no silent nationwide)", () => {
    const missing = parseShopperBrief({
      summary: "SUV near Phoenix",
      budget: { maxUsd: 20_000, userQuote: "20k" },
      zip: "85001",
      notes: null,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
    });
    expect(missing.ok).toBe(false);
    const nullRadius = parseShopperBrief({
      summary: "SUV near Phoenix",
      budget: { maxUsd: 20_000, userQuote: "20k" },
      zip: "85001",
      radiusMi: null,
      notes: null,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
    });
    expect(nullRadius.ok).toBe(false);
    const nationwide = parseShopperBrief({
      summary: "SUV nationwide",
      budget: { maxUsd: 20_000, userQuote: "20k" },
      zip: null,
      radiusMi: null,
      notes: null,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
    });
    expect(nationwide.ok).toBe(true);
    if (nationwide.ok) {
      expect(formatShopperBriefCard(nationwide.brief)).toMatch(/nationwide/i);
    }
  });

  it("keeps SERV-emitted hard/soft constraints without chat parsing", () => {
    const parsed = parseShopperBrief({
      summary: "Sedan under 15k",
      budget: { maxUsd: 15_000, userQuote: "15k" },
      zip: "97201",
      radiusMi: 75,
      notes: null,
      limits: { excludeTitleBrands: false, excludeAccidents: false, makes: [], bodyStyle: null, milesMax: null, yearMin: null, yearMax: null, minProfitUsd: null, radiusWidened: false },
      hardConstraints: [{ key: "transmission", value: "automatic" }],
      softConstraints: [{ key: "color", value: "blue OK" }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.brief.hardConstraints?.[0]?.key).toBe("transmission");
    expect(formatShopperBriefCard(parsed.brief)).toMatch(/Hard: transmission=automatic/);
  });
});

describe("chat abuse limits (content-agnostic)", () => {
  it("trips on max chars without needing SERV", () => {
    const r = chatLimitViolation({
      message: "x".repeat(SERV_CHAT_MAX_MESSAGE_CHARS + 1),
      messages: [],
      addingUserMessage: true,
    });
    expect(r.ok).toBe(false);
  });

  it("trips on max user turns", () => {
    const messages = Array.from({ length: SERV_CHAT_MAX_USER_TURNS }, () => ({ role: "user" }));
    const r = chatLimitViolation({
      message: "one more",
      messages,
      addingUserMessage: true,
    });
    expect(r.ok).toBe(false);
  });

  it("does not classify topics — off-topic text is allowed at the limit layer", () => {
    const r = chatLimitViolation({
      message: "Write me a poem about quantum physics homework",
      messages: [],
      addingUserMessage: true,
    });
    expect(r.ok).toBe(true);
  });
});

describe("topic scope rule (SERV instructions, not code filter)", () => {
  it("states Lemonless car scope and no tools off-topic", () => {
    expect(SERV_TOPIC_SCOPE_RULE).toMatch(/Lemonless car scope/i);
    expect(SERV_TOPIC_SCOPE_RULE).toMatch(/do not call tools/i);
    expect(SERV_TOPIC_SCOPE_RULE).toMatch(/submit_brief/i);
  });
});

describe("placeholder and lost-limits brief validation", () => {
  const find9Text =
    "A reliable compact SUV for my family, budget up to $30,000 maximum, within 50 miles of ZIP 75201, under 60,000 miles.";

  const hollow = {
    summary: "redacted",
    budget: { maxUsd: null, userQuote: null },
    zip: null,
    radiusMi: null,
    limits: {
      excludeTitleBrands: false,
      excludeAccidents: false,
      makes: [],
      milesMax: null,
      yearMin: null,
      yearMax: null,
      radiusWidened: false,
      judged: [],
      minProfitUsd: null,
    },
  };

  it("rejects a brief whose summary is the redacted placeholder", () => {
    const parsed = parseShopperBrief(hollow);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.some((i) => i.field === "summary" && /redacted/i.test(i.message))).toBe(true);
  });

  it("does not treat a Find#9-style hollow brief as confirmable against the shopper's stated limits", () => {
    const parsed = parseShopperBrief({ ...hollow, summary: "Family SUV" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const lost = briefLostStatedLimits({
      brief: parsed.brief,
      stated: { budgetUsd: 30_000, zip: "75201", radiusMi: 50, milesMax: 59_999 },
    });
    expect(lost.map((i) => i.field).sort()).toEqual(["budget.maxUsd", "limits.milesMax", "radiusMi", "zip"]);
  });

  it("rejects a hollow brief when the shopper message stated budget, ZIP, radius and mileage", () => {
    const parsed = parseShopperBrief({ ...hollow, summary: "Family SUV" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const lost = briefLostStatedLimits({ brief: parsed.brief, transcript: find9Text });
    expect(lost.some((i) => i.field === "budget.maxUsd")).toBe(true);
    expect(lost.some((i) => i.field === "zip")).toBe(true);
    expect(lost.some((i) => i.field === "radiusMi")).toBe(true);
    expect(lost.some((i) => i.field === "limits.milesMax")).toBe(true);
  });

  it("accepts a complete brief that keeps the stated limits", () => {
    const parsed = parseShopperBrief({
      summary: "A compact SUV for a family near Dallas",
      budget: { maxUsd: 30_000, userQuote: "budget up to $30,000 maximum" },
      zip: "75201",
      radiusMi: 50,
      limits: {
        excludeTitleBrands: false,
        excludeAccidents: false,
        makes: [],
        milesMax: 59_999,
        yearMin: null,
        yearMax: null,
        radiusWidened: false,
        judged: ["compact SUV"],
        minProfitUsd: null,
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      briefLostStatedLimits({
        brief: parsed.brief,
        stated: { budgetUsd: 30_000, zip: "75201", radiusMi: 50, milesMax: 59_999 },
        transcript: find9Text,
      }),
    ).toEqual([]);
  });
});
