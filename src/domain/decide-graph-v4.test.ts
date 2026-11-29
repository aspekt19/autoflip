import { describe, expect, it } from "vitest";
import { parseFindDecideGraphOutput } from "./find-decide-graph-output";
import { readGraphOffer, readGraphRanking, validateGraphOffer } from "./decide-graph-v4";

const slots = new Map([
  ["car_1", "VIN1AAAAAAAAAAAAA"],
  ["car_2", "VIN2BBBBBBBBBBBBB"],
  ["car_3", "VIN3CCCCCCCCCCCCC"],
]);
const permitted = [...slots.values()];
const labels = new Map([
  ["VIN1AAAAAAAAAAAAA", "2020 Honda Accord ($14,200, 61,000 mi)"],
  ["VIN2BBBBBBBBBBBBB", "2019 Toyota Camry ($13,500, 72,000 mi)"],
  ["VIN3CCCCCCCCCCCCC", "2021 Nissan Sentra ($12,900, 48,000 mi)"],
]);

const V4_REPLY = [
  "Pick: car_2",
  "Action: negotiate",
  "Confidence: medium",
  "Review: kept",
  "Rank 1: car_2 — most dependable profit; the low end still clears the target.",
  "Rank 2: car_1 — smaller profit, fewer similar listings than car_2.",
  "Rank 3: car_3 — the middle estimate misses the target.",
  "Offer: $12,900 — the ask is above the highest ask that still reaches the target.",
  "The Camry clears the target with room to spare.",
  "Evidence: car:VIN2BBBBBBBBBBBBB, pnl:VIN2BBBBBBBBBBBBB",
].join("\n");

describe("decide graph v4 reply", () => {
  it("reads the ranking with slots mapped to keys and car names in the reasons", () => {
    const r = readGraphRanking({ text: V4_REPLY, slotToKey: slots, permittedKeys: permitted, labelByKey: labels });
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    expect(r.entries.map((e) => e.key)).toEqual(["VIN2BBBBBBBBBBBBB", "VIN1AAAAAAAAAAAAA", "VIN3CCCCCCCCCCCCC"]);
    expect(r.entries[1]!.reason).toMatch(/2019 Toyota Camry/);
    expect(r.entries[1]!.reason).not.toMatch(/car_2/);
  });

  it("rejects the whole ranking when it names a car that was not in the input", () => {
    const r = readGraphRanking({ text: V4_REPLY.replace("Rank 3: car_3", "Rank 3: car_9"), slotToKey: slots, permittedKeys: permitted });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/car_9.*not one of the cars/) });
  });

  it("v3 replies carry no ranking and no offer", () => {
    const v3 = "Pick: car_2\nAction: negotiate\nConfidence: medium\nReview: kept\nThe Camry is best.\nEvidence: car:VIN2BBBBBBBBBBBBB";
    expect(readGraphRanking({ text: v3, slotToKey: slots, permittedKeys: permitted })).toBeNull();
    expect(readGraphOffer(v3)).toBeNull();
  });

  it("the pick's reason paragraph does not swallow the ranking or offer lines", () => {
    const parsed = parseFindDecideGraphOutput(V4_REPLY) as { decide: { confidenceWhy: string; pickKey: string } };
    expect(parsed.decide.pickKey).toBe("car_2");
    expect(parsed.decide.confidenceWhy).toBe("The Camry clears the target with room to spare.");
  });

  it("reads JSON replies with ranking and offer fields without mistaking them for the pick", () => {
    const json = JSON.stringify({
      ranking: [
        { key: "car_2", reason: "best" },
        { key: "car_1", reason: "second" },
      ],
      final_pick: "car_2",
      action: "negotiate",
      confidence: "medium",
      reason: "Camry wins.",
      offer_usd: 12900,
      offer_reason: "room under the max ask",
    });
    const parsed = parseFindDecideGraphOutput(json) as { decide: { pickKey: string; confidenceWhy: string } };
    expect(parsed.decide.pickKey).toBe("car_2");
    expect(parsed.decide.confidenceWhy).toBe("Camry wins.");
    const r = readGraphRanking({ text: json, slotToKey: slots, permittedKeys: permitted });
    expect(r?.ok && r.entries.map((e) => e.key)).toEqual(["VIN2BBBBBBBBBBBBB", "VIN1AAAAAAAAAAAAA"]);
    expect(readGraphOffer(json)).toEqual({ usd: 12_900, reason: "room under the max ask", declined: false });
  });

  it("checks the offer against the ask, the buyer's maximum and a plausibility floor; never clamps", () => {
    const raw = readGraphOffer(V4_REPLY);
    expect(raw).toEqual({ usd: 12_900, reason: "the ask is above the highest ask that still reaches the target.", declined: false });
    expect(validateGraphOffer(raw, { askUsd: 13_500, maxBuyUsd: 15_000 })).toEqual({ ok: true, usd: 12_900, reason: raw!.reason });
    expect(validateGraphOffer(raw, { askUsd: 12_000, maxBuyUsd: 15_000 })).toMatchObject({ ok: false, reason: expect.stringMatching(/above the asking price/) });
    expect(validateGraphOffer(raw, { askUsd: 13_500, maxBuyUsd: 12_000 })).toMatchObject({ ok: false, reason: expect.stringMatching(/maximum price/) });
    expect(validateGraphOffer({ usd: 5_000, reason: null, declined: false }, { askUsd: 13_500, maxBuyUsd: null })).toMatchObject({ ok: false });
    expect(validateGraphOffer(readGraphOffer("Offer: none — inspect first"), { askUsd: 13_500, maxBuyUsd: null })).toMatchObject({ ok: false, reason: expect.stringMatching(/declined/) });
  });
});
