/**
 * Live Flip 15 (run_013ae374a2644e9e8ab2, Atlanta compact SUV) ended in under a minute with "no car met the hard
 * limits". Root cause: the listing provider refused every search (HTTP 429, monthly quota), and the pipeline told
 * that as an empty market, marked the search "ok" and showed "We compared the cars…" / "We chose a car…" for cars
 * that never existed. The brief's limits were not the cause; these tests pin both: the run's own limits pass the
 * right cars through code eligibility (body, size and profit are SERV's to judge), and a provider refusal is told
 * as one, with counts.
 */
import { describe, expect, it } from "vitest";
import {
  BRIEF_LIMIT_KIND,
  briefLimits,
  judgedLimitLines,
  objectiveLimits,
  parseBriefLimits,
  type ShopperBriefLimits,
} from "@/domain/brief-limits";
import { eligibilityFromConfirmedFacts, findHardConstraintRejection } from "@/domain/find-hard-eligibility";
import { applyObservation, createRun, toRunView } from "@/domain/run";
import { runReportModel } from "@/domain/run-view";
import { emptyPoolReason, providerErrorText, searchCountsFrom, searchCountsLine } from "@/domain/search-outcome";
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import { decoderDouble } from "@/io/vin-identity.test-support";
import { resaleAgentOk } from "@/server/resale-agent/fixtures/resale-decide-rows";
import { decideResaleFromAgentLoop } from "@/server/resale-graph-decide";
import type { ResaleSearchInput } from "@/domain/resale-search-input";

// confirmedBrief.limits exactly as live Flip 15 saved it (#278 shape, with the free-text bodyStyle).
const savedLimits = {
  excludeTitleBrands: true,
  excludeAccidents: false,
  makes: ["Honda", "Toyota", "Hyundai", "Kia"],
  bodyStyle: "compact SUV",
  milesMax: null,
  yearMin: null,
  yearMax: null,
  minProfitUsd: 1500,
  radiusWidened: false,
} as unknown as ShopperBriefLimits;

const flip15Brief = {
  summary: "Flip a Honda, Toyota, Hyundai or Kia compact SUV near Atlanta.",
  budget: { maxUsd: 18_000, userQuote: "budget up to $18,000" },
  zip: "30303",
  radiusMi: 40,
  notes: null,
  hardConstraints: [
    { key: "makes", value: "Honda, Toyota, Hyundai or Kia" },
    { key: "bodyStyle", value: "compact SUV" },
    { key: "location", value: "within 40 miles of 30303" },
    { key: "minProfitUsd", value: "1500" },
    { key: "title", value: "No title problems" },
  ],
  limits: savedLimits,
} as unknown as ShopperBrief;

const car = (over: Record<string, unknown>) => ({
  vin: "KNDPM3AC3L7681117",
  year: 2020,
  make: "Kia",
  model: "Sportage",
  bodyStyle: "SUV",
  style: "SUV",
  priceUsd: 9_999,
  miles: 87_671,
  distanceMiles: 12,
  accidentCount: 0,
  titleBrand: null,
  ...over,
});

describe("Flip 15: the run's own limits, end to end through eligibility", () => {
  const ctx = eligibilityFromConfirmedFacts({ limits: savedLimits, budgetUsd: 18_000, maxRadiusMi: 40 });

  it("only objective limits reach code; body, size and the profit target are judged", () => {
    const o = objectiveLimits(savedLimits);
    expect(o.makes).toEqual(["Honda", "Toyota", "Hyundai", "Kia"]);
    expect(o.excludeTitleBrands).toBe(true);
    expect(o.excludeAccidents).toBe(false);
    expect(Object.keys(o)).not.toContain("minProfitUsd");
    expect(Object.keys(o)).not.toContain("judged");
    expect(Object.keys(o)).not.toContain("bodyStyle");
    expect(judgedLimitLines(savedLimits)).toEqual(["compact SUV", "profit of at least $1,500 after costs, judged after the profit math"]);
    expect(BRIEF_LIMIT_KIND.minProfitUsd).toBe("decision");
    expect(BRIEF_LIMIT_KIND.judged).toBe("judged");
    expect(Object.entries(BRIEF_LIMIT_KIND).filter(([, k]) => k === "objective").map(([f]) => f).sort()).toEqual(
      ["excludeAccidents", "excludeTitleBrands", "makes", "milesMax", "radiusWidened", "yearMax", "yearMin"],
    );
  });

  it("the cars a compact-SUV flip wants pass code; code rejects only what the data shows breaks a stated limit", () => {
    expect(findHardConstraintRejection(car({}), ctx)).toBeNull();
    expect(findHardConstraintRejection(car({ vin: "2HKRW2H85LH000001", make: "Honda", model: "CR-V" }), ctx)).toBeNull();
    expect(findHardConstraintRejection(car({ vin: "KM8J3CA46LU000002", make: "Hyundai", model: "Tucson", accidentCount: 1 }), ctx)).toBeNull();
    // Size and body are SERV's call: a sedan and a three-row SUV are not filtered by code.
    expect(findHardConstraintRejection(car({ vin: "4T1B11HK5KU000003", make: "Toyota", model: "Camry", bodyStyle: "Sedan", style: "Sedan" }), ctx)).toBeNull();
    expect(findHardConstraintRejection(car({ vin: "5XYP34HC0LG000004", make: "Kia", model: "Telluride" }), ctx)).toBeNull();
    // Objective limits: make, title brand, budget, radius.
    expect(findHardConstraintRejection(car({ vin: "1FMCU0F70LU000005", make: "Ford", model: "Escape" }), ctx)).toBe("make");
    expect(findHardConstraintRejection(car({ titleBrand: "Rebuilt" }), ctx)).toBe("title_brand");
    expect(findHardConstraintRejection(car({ priceUsd: 19_500 }), ctx)).toBe("price");
    expect(findHardConstraintRejection(car({ distanceMiles: 55 }), ctx)).toBe("radius");
    // No profit filter before the review.
    expect(findHardConstraintRejection(car({ priceUsd: 17_900 }), ctx)).toBeNull();
  });

  it("submit_brief puts size and body in judged; the filter fields are only the objective ones", () => {
    const ok = parseBriefLimits({ ...briefLimits({ makes: ["Kia"], judged: ["compact SUV"], minProfitUsd: 1500 }) });
    expect(ok.issues).toEqual([]);
    expect(ok.limits?.judged).toEqual(["compact SUV"]);
    expect(parseBriefLimits({ ...briefLimits(), judged: undefined }).limits?.judged).toEqual([]);
  });

  it("the brief the shopper reads has no field names and says who weighs what", () => {
    const text = formatShopperBriefForPeople(flip15Brief, { confirmed: true });
    expect(text).not.toMatch(/Min profit usd|minProfitUsd|bodyStyle|Hard:|makes=|=/);
    expect(text).toMatch(/You asked for: Honda, Toyota, Hyundai or Kia; compact SUV/);
    expect(text).toMatch(/Checked by code on every car: Makes: Honda, Toyota, Hyundai, Kia only/);
    expect(text).toMatch(/Weighed by the screening model and the review graph \(not a filter\): compact SUV; profit of at least \$1,500/);
  });
});

// The run's journal: every search refused by the provider (Vercel log 19:59:05Z: zip_lookup status=429).
const refused = Array.from({ length: 5 }, () => ({
  kind: "tool",
  name: "search_listings",
  args: { zip: "30303" },
  summary: "search_listings zip_lookup failed: The listing lookup rate-limited the request (HTTP 429).",
  ok: false,
  providerStatus: 429,
  providerCause: "http_error",
  providerError: "Monthly quota of 1000 requests exceeded (free tier: 1000)",
}));

describe("Flip 15: a provider refusal is told as one, with counts", () => {
  it("reads only the provider's error field, never account details", () => {
    const body = JSON.stringify({ status: 429, error: "Monthly quota of 1000 requests exceeded for someone@example.com", code: "RATE_LIMIT_EXCEEDED", user: { email: "someone@example.com", ip: "203.0.113.9" } });
    const text = providerErrorText(body)!;
    expect(text).toMatch(/^Monthly quota of 1000 requests exceeded/);
    expect(text).not.toMatch(/@|203\.0\.113/);
    expect(providerErrorText("not json")).toBeNull();
  });

  it("counts say the provider refused every search, which is not an empty market", () => {
    const counts = searchCountsFrom({ journal: refused, passedLimits: 0, dropped: [] });
    expect(counts).toMatchObject({ searches: 5, providerFailures: 5, found: 0, passedLimits: 0 });
    expect(counts.providerFailure).toBe("the listing source is unavailable right now (it refused all 5 searches)");
    // The provider's own text (quota, upgrade offers, links) never reaches consumer copy (live Resale run_4d2bd675809c45ecb960).
    expect(searchCountsLine(counts)).not.toMatch(/quota|upgrade|https?:|\$\d|HTTP/i);
    expect(emptyPoolReason(counts)).toMatch(/^no cars were searched: the listing source is unavailable right now/);
    expect(searchCountsLine(counts)).toMatch(/This is not an empty market/);
  });

  it("the other two empties keep their own sentences", () => {
    const none = searchCountsFrom({ journal: [{ kind: "tool", name: "search_listings", ok: true, resultCount: 0 }], passedLimits: 0, dropped: [] });
    expect(emptyPoolReason(none)).toBe("the searches returned no cars");
    expect(searchCountsLine(none)).toBe("1 search ran and returned no cars.");
    const allDropped = searchCountsFrom({
      journal: [{ kind: "tool", name: "search_listings", ok: true, resultCount: 3 }],
      passedLimits: 0,
      dropped: [{ reason: "make" }, { reason: "make" }, { reason: "title_brand" }],
    });
    expect(emptyPoolReason(allDropped)).toBe("no car met the hard limits");
    expect(searchCountsLine(allDropped)).toBe(
      "1 search ran and found 3 cars; 0 passed the hard limits; left out: 2 not one of the makes asked for, 1 with a branded title, which you ruled out.",
    );
    // Resale#6: a candidate filter can hide every hard-limit drop. The journal still recorded the cars found.
    const hidden = searchCountsFrom({
      journal: [{ kind: "tool", name: "search_listings", ok: true, resultCount: 38 }],
      passedLimits: 0,
      dropped: [],
    });
    expect(hidden.found).toBe(38);
    expect(emptyPoolReason(hidden)).toBe("no car met the hard limits");
    expect(searchCountsLine(hidden)).toBe("1 search ran and found 38 cars; 0 passed the hard limits.");
  });

  it("the decision names the refusal, not the hard limits, and carries the counts to the run", async () => {
    const agent = { ...resaleAgentOk([], [], "The search found no car to review, so no flip was published."), journal: refused } as ReturnType<typeof resaleAgentOk>;
    const searchInput = {
      budgetUsd: 18_000, zip: "30303", distanceMiles: 40, bodyStyle: null, preferredMakes: [], preferredModels: [], yearMin: null, yearMax: null, milesMax: null,
      repairAbility: "unknown", targetProfitUsd: 1_500, asIs: false, sellWithinDays: null, timeToSell: "any", resaleChannel: "private_party", freeText: "",
    } as unknown as ResaleSearchInput;
    const out = await decideResaleFromAgentLoop({
      agent,
      identity: decoderDouble([]),
      searchInput,
      brief: flip15Brief,
      graphId: "gr_test",
      servKey: "k",
      remainingMs: 200_000,
      nowYear: 2026,
      runGraph: (async () => {
        throw new Error("the graph must not run with no car");
      }) as never,
    });
    expect(out.decision.pickVin).toBeNull();
    expect(out.decision.decidedBy).toBe("fact");
    expect(out.decision.fallbackReason).toBeNull();
    expect(out.decision.why).toMatch(/^No cars could be searched: the listing source is unavailable right now \(it refused all 5 searches\)/);
    expect(out.decision.why).not.toMatch(/hard limits/);
    expect(out.summary).toMatch(/^No cars could be searched: .*This is not an empty market/);
    expect(out.delivery.searchCounts?.providerFailures).toBe(5);
  });

  it("the run page: search failed, no compare or choose step, the counts shown", () => {
    const counts = searchCountsFrom({ journal: refused, passedLimits: 0, dropped: [] });
    const run = applyObservation(
      createRun({ ownerId: "u", kind: "resale", inputs: { note: "n", clarifications: [], mode: "flip", vin: null, formEdits: null } }),
      {
        queryCount: 5,
        proofs: [
          { purpose: "verdict_decide", status: "ok", responseId: "resp_loop" },
          { purpose: "resale_graph_decide", status: "ok", note: "Decided by fallback: no cars were searched." },
        ],
        listings: [],
        searchCounts: counts,
        buyerMessage: "The search found no car to review, so no flip was published.",
        terminal: true,
      },
    );
    const search = run.steps.find((s) => s.step === "search_listings")!;
    expect(search.status).toBe("failed");
    expect(search.failureDetail).toMatch(/listing source is unavailable right now/);
    expect(run.failureReasons).toContain("search_failed");
    const view = toRunView(run, "u");
    expect(view.steps.map((s) => s.step)).not.toContain("compare_cars");
    expect(view.steps.map((s) => s.step)).not.toContain("choose_car");
    const model = runReportModel(view);
    expect(model.searchLine).toMatch(/^No cars could be searched: the listing source is unavailable right now/);
    const sentences = model.journal.map((j) => j.sentence).join(" ");
    expect(sentences).not.toMatch(/We compared the cars|We chose a car/);
  });
});
