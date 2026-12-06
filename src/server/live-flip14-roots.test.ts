/**
 * Live Flip 14 (run_f711eb55129c44c99ebe). Roots fixed:
 *  A. The graph read the Resale comparison value as "Fair value from similar listings: $14,600" while fair_value meant
 *     the maximum buy price ($11,261), and wrote "below its $14,600 fair value". The Resale input now has one meaning
 *     per money label, and every quoted figure is checked against the computed figures (one retry, then a flag).
 *  B. Per-car joins are keyed by the car itself: no find-by-VIN with a first-row fallback, and a Carfax page is never
 *     shown or read as the car's listing.
 *  C. "Offer: asking_price — …" (the console's option id) was read as "not a number".
 *  D. The feed's "#-7373939429309324991" placeholder reached the seller-page reader as a listing link.
 */
import { describe, expect, it } from "vitest";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { ResaleSearchInput } from "@/domain/resale-search-input";
import { checkProseMoney, moneyMismatchLine } from "@/domain/prose-money-check";
import { resaleMoneyFacts } from "@/domain/resale-money-facts";
import { readGraphOffer, validateGraphOffer } from "@/domain/decide-graph-v4";
import { sellerPageLink } from "@/domain/listing-vdp-verifiability";
import { carListingLink } from "@/domain/listing-link-label";
import { numberCheckLines, resaleScreeningView } from "@/domain/resale-review-view";
import { httpUrl, normalizeAutoDevListing } from "@/io/parsers";
import { enrichSellerText, sellerPagesNote } from "@/server/car-dossier-enrich";
import { buildResaleDecideGraphInput, decideResalePick, resaleEligibilityContext } from "@/server/resale-graph-decide";
import { dallasSedanFlipRows, resaleAgentOk, resaleListing, resaleRow } from "@/server/resale-agent/fixtures/resale-decide-rows";
import type { GraphRunResult } from "@/server/serv/graph";

const GRAPH = "gr_28beee6b8bffe5a9";
const searchInput: ResaleSearchInput = {
  budgetUsd: 15_000, zip: "75201", distanceMiles: 50, bodyStyle: null, preferredMakes: [], preferredModels: [], yearMin: null, yearMax: null,
  milesMax: null, repairAbility: "unknown", targetProfitUsd: 1_500, asIs: false, sellWithinDays: null, timeToSell: "any", resaleChannel: "private_party", freeText: "",
};
const brief = { goal: "flip", zip: "75201", radiusMi: 50, budget: { maxUsd: 15_000 }, hardConstraints: [{ key: "body_style", value: "sedan" }] } as unknown as ShopperBrief;

// The live pick: 2020 Kia Sportage LX, ask $9,999, resale $13,804 / $14,600 / $14,845, 16 comps, target $1,500.
function sportage() {
  const row = resaleRow({
    listing: resaleListing({ vin: "KNDPM3AC3L7681117", year: 2020, make: "Kia", model: "Sportage", miles: 87_671, priceUsd: 9_999 }),
    resaleMidUsd: 14_600,
    compCount: 16,
    profitMidUsd: 2_813,
    targetProfitUsd: 1_500,
  });
  return { ...row, resaleLowUsd: 13_804, resaleHighUsd: 14_845, profitLowUsd: 2_041, profitMidUsd: 2_813, rankingProfitMidUsd: 2_813, profitHighUsd: 3_051 };
}

describe("A: one meaning per money label in the Resale graph input", () => {
  it("fair value means the maximum buy price everywhere the graph reads it; the resale estimate is never called a fair value", () => {
    const row = sportage();
    const built = buildResaleDecideGraphInput({ rows: [row], ctx: resaleEligibilityContext({ brief, searchInput }), targetProfitUsd: 1_500, v4: true });
    const car = built.input.cars[0] as { fair_value: number; listing_text: string };
    const maxBuy = resaleMoneyFacts(row).values.max_buy![0]!;
    expect(car.fair_value).toBe(maxBuy);
    expect(car.fair_value).not.toBe(14_600);
    expect(car.listing_text).toContain("this is what the car may sell for, not its fair value");
    expect(car.listing_text).toContain(`fair value for this flip (fair_value), which is the maximum buy price for the profit target: $${maxBuy.toLocaleString("en-US")}`);
    const evidence = built.input.evidence_records as Array<{ id: string; content: string }>;
    // Every "fair value" the graph reads is followed by the maximum buy price, never by another figure.
    for (const text of [car.listing_text, ...evidence.map((e) => e.content)]) {
      for (const m of text.matchAll(/fair[ _]value[^$;]{0,80}(\$\d{1,3}(?:,\d{3})*)/gi)) expect(m[1]).toBe(`$${maxBuy.toLocaleString("en-US")}`);
    }
    expect(evidence.find((e) => e.id === "max_buy:KNDPM3AC3L7681117")!.content).toContain(`$${maxBuy.toLocaleString("en-US")}`);
    expect(built.input.shopper_requirements).toMatch(/copy it exactly from the input and name it with its label/);
    expect(built.input.shopper_requirements).toMatch(/Never write that a fair value is missing or not provided when the car.s fair_value has a number/);
  });

  it("a copied figure under the wrong word is not flagged; a figure we never computed is; correct sentences pass", () => {
    const facts = [resaleMoneyFacts(sportage())];
    const live = "car_1 beats the strongest alternative because its profit clears the target even at the low estimate. Its $9,999 ask is below its $14,600 fair value; title and open-recall status remain unknown.";
    // Redesign (live Flip 17): $14,600 is a figure our software computed (the resale estimate), so it is not an
    // invented number; the wrong word is fixed in the input contract, not by guessing labels from word distance.
    expect(checkProseMoney(live, facts, "KNDPM3AC3L7681117")).toEqual([]);
    const [m, ...rest] = checkProseMoney(live.replace("$14,600", "$15,237"), facts, "KNDPM3AC3L7681117");
    expect(rest).toHaveLength(0);
    expect(m).toMatchObject({ amountUsd: 15_237, car: "2020 Kia Sportage" });
    expect(moneyMismatchLine("the review graph's verdict", m!)).toMatch(/^Number check \(the review graph's verdict\): the text quotes \$15,237 \(.*\), which is not any figure our software computed for the cars in this review\.$/);
    for (const ok of [
      "This Kia Sportage LX offers $2041 low-case and $2813 midpoint profit after costs supported by 16 comparisons.",
      "At the $9,999 asking price it clears your $1,500 profit target even at the low estimate ($2,041).",
      "Its resale value is $14,600, range $13,804 to $14,845.",
      "A backup at 61,315 miles with no stated price.",
    ]) expect(checkProseMoney(ok, facts, "KNDPM3AC3L7681117")).toEqual([]);
  });

  const sent: string[] = [];
  const replies = (texts: string[]) => async (args: { instructions: string }): Promise<GraphRunResult> => {
    sent.push(args.instructions);
    const text = texts[Math.min(sent.length - 1, texts.length - 1)]!;
    return { ok: true, text, payload: {}, meta: { graphId: GRAPH, runId: `run-${sent.length}`, responseId: null, steps: null } as GraphRunResult["meta"] };
  };
  const wrong = "Pick: car_1\nAction: buy\nConfidence: medium\nReview: kept\nIts ask is below its $99,999 fair value.\nEvidence: car:x";
  const right = "Pick: car_1\nAction: buy\nConfidence: medium\nReview: kept\nIts ask is below its maximum buy price for your profit target.\nEvidence: car:x";
  const base = () => ({
    agent: resaleAgentOk(dallasSedanFlipRows(), []),
    ctx: resaleEligibilityContext({ brief, searchInput }),
    searchInput,
    targetProfitUsd: 1_500,
    graphId: GRAPH,
    servKey: "test-key",
    nowYear: 2026,
  });

  it("a mismatch gets one more graph call with the mismatch pointed out; the second answer is used", async () => {
    sent.length = 0;
    const d = await decideResalePick({ ...base(), remainingMs: 200_000, runGraph: replies([wrong, right]) as never });
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!).shopper_requirements).toMatch(/A previous answer for these cars quoted figures that do not match the input\. Number check \(the review graph's verdict\): the text quotes \$99,999/);
    expect(d.decidedBy).toBe("graph");
    expect(d.why).not.toMatch(/\$99,999/);
    expect(d.review?.numberChecks).toEqual({ retry: "used", lines: [] });
  });

  it("without time for a second call the first answer stands, unchanged, with the mismatch shown beside it", async () => {
    sent.length = 0;
    const d = await decideResalePick({ ...base(), remainingMs: 50_000, runGraph: replies([wrong]) as never });
    expect(sent).toHaveLength(1);
    expect(d.why).toContain("$99,999");
    expect(d.review?.numberChecks?.retry).toBe("none");
    expect(d.review?.numberChecks?.lines[0]!.line).toMatch(/^Number check \(the review graph's verdict\): the text quotes \$99,999 .*which is not any figure our software computed/);
    expect(numberCheckLines(d.review as never)[0]).toMatch(/^Number check/);
    expect(resaleScreeningView(d.review as never)?.numberChecks?.[0]).toMatch(/^Number check/);
  });
});

describe("B: per-car links come from the car's own listing", () => {
  it("a Carfax page is no listing link; an aggregator search page is labelled as one; a direct page names its site", () => {
    expect(carListingLink("https://www.carfax.com/vehicle/KNDPMCAC9N7015334")).toBeNull();
    expect(carListingLink("https://www.autolist.com/kia-sorento#vin=5XYPG4A55LG615573")?.label).toBe("Search page on autolist.com (not this car's own listing)");
    expect(carListingLink("https://www.autodealsofgallc.com/details/used-2020-kia-sportage/127962854")?.label).toBe("View listing on autodealsofgallc.com");
    expect(carListingLink("#-7373939429309324991")).toBeNull();
  });
});

describe("C: the console's offer option ids are read as the step they name", () => {
  it("asking_price is the asking price, never 'not a number'", () => {
    const raw = readGraphOffer("Pick: car_1\nOffer: asking_price — car_1’s expected profit clears the target even at the low estimate.");
    expect(raw).toEqual({ usd: null, reason: "car_1’s expected profit clears the target even at the low estimate.", declined: false, percentUnder: 0 });
    expect(validateGraphOffer(raw, { askUsd: 9_999, maxBuyUsd: 18_000 })).toEqual({ ok: true, usd: 9_999, reason: raw!.reason });
    expect(readGraphOffer("Offer: 5_percent_under — aim lower")?.percentUnder).toBe(5);
    expect(readGraphOffer("Offer: 12% under: too high")?.percentUnder).toBe(12);
    // Only the closed option set is read; anything else is reported as written, never guessed into a step.
    const odd = readGraphOffer("Offer: twelve_percent_under: too high");
    expect(odd?.percentUnder ?? null).toBeNull();
    expect(validateGraphOffer(odd, { askUsd: 9_999, maxBuyUsd: 18_000 })).toEqual({ ok: false, reason: expect.stringContaining('"twelve_percent_under" is not one of the offer options'), retry: true });
    expect(readGraphOffer("Offer: none — inspect first")?.declined).toBe(true);
  });
});

describe("D: only a real listing page reaches the seller-page reader", () => {
  it("the feed's placeholder link is dropped at ingest", () => {
    expect(httpUrl("#-7373939429309324991", "https://dealer.example/vdp/1")).toBe("https://dealer.example/vdp/1");
    const l = normalizeAutoDevListing(
      { vin: "2HKRM3H72EH551569", vehicle: { year: 2014, make: "Honda", model: "CR-V" }, retailListing: { vdp: "#-7373939429309324991", price: 15_999, carfaxUrl: "javascript:void(0)" } },
      "autodev",
    );
    expect(l?.vdp).toBeNull();
    expect(l?.carfaxUrl).toBeNull();
  });

  it("a placeholder, a Carfax page and a search page are not read; each reason is counted", async () => {
    expect(sellerPageLink("https://www.carfax.com/vehicle/KNDPMCAC9N7015334").reason).toMatch(/Carfax vehicle-history page, not the seller's page/);
    const fetched: string[] = [];
    const out = await enrichSellerText(
      [
        { key: "A", vdp: "#-7373939429309324991", context: {} as never },
        { key: "B", vdp: "https://www.carfax.com/vehicle/KNDPMCAC9N7015334", context: {} as never },
        { key: "C", vdp: "https://autonomousjoy.com/used/Hyundai/2021-Hyundai-Kona--28d9.htm", context: {} as never },
        { key: "D", vdp: "https://www.autodealsofgallc.com/details/used-2020-kia-sportage/127962854", context: {} as never },
        { key: "E", vdp: "https://dealer-e.example/vdp/2", context: {} as never },
      ],
      {
        kv: null,
        servKey: null,
        fetchPage: (async (url: string) => {
          fetched.push(url);
          return url.includes("autonomousjoy")
            ? { ok: false, url, blocked: true, reason: "The site rate-limited this request.", status: 429, fetchedAt: "" }
            : { ok: false, url, blocked: false, reason: "The listing site did not respond in time.", status: null, fetchedAt: "" };
        }) as never,
      },
    );
    expect(fetched).toHaveLength(3);
    expect(fetched.some((u) => u.includes("carfax") || u.startsWith("#"))).toBe(false);
    expect(out.stats.unreadCounts).toEqual([
      { reason: "The listing feed's link is not a web address (no seller page link).", count: 1 },
      { reason: "The listing feed's link is a Carfax vehicle-history page, not the seller's page.", count: 1 },
      { reason: "The site rate-limited this request.", count: 1 },
      { reason: "The listing site did not respond in time.", count: 2 },
    ]);
    expect(sellerPagesNote(out.stats)).toBe(
      "5 asked, 0 read and interpreted, 5 not used (1 × The listing feed's link is not a web address (no seller page link); 1 × The listing feed's link is a Carfax vehicle-history page, not the seller's page; 1 × The site rate-limited this request; 2 × The listing site did not respond in time).",
    );
  });
});
