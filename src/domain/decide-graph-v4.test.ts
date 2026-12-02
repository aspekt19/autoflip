import { describe, expect, it } from "vitest";
import { parseFindDecideGraphOutput } from "./find-decide-graph-output";
import { rankingNoteFor, readGraphOffer, readGraphRanking, shownRankingNote, validateGraphOffer } from "./decide-graph-v4";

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
    expect(readGraphOffer(json)).toEqual({ usd: 12_900, reason: "Room under the max ask", declined: false });
  });

  it("checks the offer against the ask, the buyer's maximum and a plausibility floor; never clamps", () => {
    const raw = readGraphOffer(V4_REPLY);
    expect(raw).toEqual({ usd: 12_900, reason: "The ask is above the highest ask that still reaches the target.", declined: false });
    expect(validateGraphOffer(raw, { askUsd: 13_500, maxBuyUsd: 15_000 })).toEqual({ ok: true, usd: 12_900, reason: raw!.reason });
    expect(validateGraphOffer(raw, { askUsd: 12_000, maxBuyUsd: 15_000 })).toMatchObject({ ok: false, reason: expect.stringMatching(/above the asking price/) });
    expect(validateGraphOffer(raw, { askUsd: 13_500, maxBuyUsd: 12_000 })).toMatchObject({ ok: false, reason: expect.stringMatching(/maximum price/) });
    expect(validateGraphOffer({ usd: 5_000, reason: null, declined: false }, { askUsd: 13_500, maxBuyUsd: null })).toMatchObject({ ok: false });
    expect(validateGraphOffer(readGraphOffer("Offer: none — inspect first"), { askUsd: 13_500, maxBuyUsd: null })).toMatchObject({ ok: false, reason: expect.stringMatching(/declined/) });
  });
});

const V4_CONSOLE_REPLY = [
  "Pick: car_2",
  "Action: negotiate",
  "Confidence: medium",
  "Review: kept",
  "Second: car_1 — smaller profit, fewer similar listings than car_2.",
  "Third: none",
  "Offer: 5% under — the ask sits above the highest ask that still reaches the target.",
  "The Camry clears the target with room to spare.",
  "Evidence: car:VIN2BBBBBBBBBBBBB",
].join("\n");

describe("decide graph v4 console shape (top three + offer step)", () => {
  it("puts the validated pick first, then Second/Third; 'none' is skipped", () => {
    const r = readGraphRanking({ text: V4_CONSOLE_REPLY, slotToKey: slots, permittedKeys: permitted, labelByKey: labels, pickKey: "VIN2BBBBBBBBBBBBB" });
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    expect(r.entries.map((e) => [e.key, e.rank])).toEqual([
      ["VIN2BBBBBBBBBBBBB", 1],
      ["VIN1AAAAAAAAAAAAA", 2],
    ]);
    expect(r.entries[1]!.reason).toMatch(/Toyota Camry/);
  });

  it("rejects a Second naming a car outside the input", () => {
    const r = readGraphRanking({ text: "Pick: car_2\nSecond: car_9 — x", slotToKey: slots, permittedKeys: permitted, pickKey: "VIN2BBBBBBBBBBBBB" });
    expect(r?.ok).toBe(false);
  });

  it("reads second/third from JSON", () => {
    const text = JSON.stringify({ pick: "car_2", second: { slot: "car_3", reason: "cheaper" }, third: "car_1", third_reason: "older" });
    const r = readGraphRanking({ text, slotToKey: slots, permittedKeys: permitted, pickKey: "VIN2BBBBBBBBBBBBB" });
    expect(r?.ok && r.entries.map((e) => [e.key, e.reason])).toEqual([
      ["VIN2BBBBBBBBBBBBB", null],
      ["VIN3CCCCCCCCCCCCC", "Cheaper"],
      ["VIN1AAAAAAAAAAAAA", "Older"],
    ]);
  });

  it("does not read the Second/Third lines as the pick's reason", () => {
    const out = parseFindDecideGraphOutput(V4_CONSOLE_REPLY);
    expect(JSON.stringify(out ?? {})).not.toMatch(/smaller profit/);
  });

  it("turns an allowed offer step into dollars in code and bounds it", () => {
    const raw = readGraphOffer(V4_CONSOLE_REPLY);
    expect(raw).toMatchObject({ percentUnder: 5, declined: false });
    const ok = validateGraphOffer(raw!, { askUsd: 13_500, maxBuyUsd: 20_000 });
    expect(ok).toMatchObject({ ok: true, usd: 12_825 });
    expect(validateGraphOffer(readGraphOffer("Offer: asking price — firm value")!, { askUsd: 13_500, maxBuyUsd: 20_000 })).toMatchObject({ ok: true, usd: 13_500 });
    // Over the buyer's max: dropped, never clamped.
    expect(validateGraphOffer(raw!, { askUsd: 13_500, maxBuyUsd: 12_000 }).ok).toBe(false);
    // A step outside the allowed set is rejected.
    expect(validateGraphOffer(readGraphOffer("Offer: 30% under — lowball")!, { askUsd: 13_500, maxBuyUsd: 20_000 }).ok).toBe(false);
    // Unknown ask: the step cannot be converted.
    expect(validateGraphOffer(raw!, { askUsd: null, maxBuyUsd: 20_000 }).ok).toBe(false);
    expect(readGraphOffer("Offer: none — inspect first")).toMatchObject({ declined: true });
  });

  it("says when the graph ranked only its top few", () => {
    expect(rankingNoteFor(3, 5)).toMatch(/top 3 of the 5 cars.*on the shortlist and were not ranked by the final review/);
    expect(rankingNoteFor(3, 3)).toMatch(/ranked all 3/);
    const ranking = [{ key: "A", rank: 1 }, { key: "B", rank: 2 }];
    expect(shownRankingNote(ranking, ["A", "B", "C", "D"])).toBe("The review graph ranked its top 2; the other cars are on the shortlist and were not ranked by the final review.");
    expect(shownRankingNote(ranking, ["A", "B"])).toMatch(/shown in its order/);
    expect(shownRankingNote(null, ["A"])).toBeNull();
  });
});
