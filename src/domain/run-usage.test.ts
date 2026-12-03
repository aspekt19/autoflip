import { describe, expect, it } from "vitest";
import { EMPTY_AUTODEV, parseRunUsage, runUsageLines, summarizeRunUsage, type RunUsage, type ServCallUsage } from "./run-usage";
import { groupRoundWriting, resaleCarReviewNote } from "./resale-review-view";

const call = (over: Partial<ServCallUsage> = {}): ServCallUsage => ({
  responseId: "resp_a_1",
  graphRunId: null,
  graphId: "gr_x",
  callKind: "new",
  httpStatus: 200,
  durationMs: 10,
  usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
  tokens: { input: 100, output: 20, total: 120, reasoning: 0, cached: 0 },
  cost: null,
  costField: null,
  headers: null,
  ...over,
});
const usage = (serv: ServCallUsage[]): RunUsage => ({ runId: "run_aaaaaaaaaaaaaaaaaaaa", serv, autodev: { ...EMPTY_AUTODEV, listingsSearchLive: 2, listingsSearchCached: 1, zipLookups: 1 } });

describe("run usage summary", () => {
  it("sums tokens and says the cost is unknown when only tokens came back", () => {
    const view = summarizeRunUsage(usage([call(), call({ responseId: "resp_b_1" })]));
    expect(view.tokens.total).toBe(240);
    expect(view.cost).toBeNull();
    expect(view.costNote).toMatch(/token counts only/);
    expect(runUsageLines(view).join(" ")).toContain("Cost: unknown");
    expect(runUsageLines(view).join(" ")).toContain("Listing searches: 3 (2 live, 1 cached, 0 failed). ZIP lookups: 1.");
  });
  it("sums a cost only when every call that reported usage reported one", () => {
    const priced = (id: string, cost: number) => call({ responseId: id, cost, costField: "usage.cost" });
    expect(summarizeRunUsage(usage([priced("a", 0.01), priced("b", 0.02)])).cost).toBeCloseTo(0.03);
    const partial = summarizeRunUsage(usage([priced("a", 0.01), call({ responseId: "b" })]));
    expect(partial.cost).toBeNull();
    expect(partial.costNote).toMatch(/cost on 1 of 2/);
  });
  it("a call with no usage object does not hide a complete cost", () => {
    const view = summarizeRunUsage(usage([call({ cost: 1, costField: "cost" }), call({ responseId: "b", usage: null, tokens: null, httpStatus: 502 })]));
    expect(view.cost).toBe(1);
    expect(view.servCalls).toBe(2);
  });
  it("round-trips through parseRunUsage and rejects junk", () => {
    const u = usage([call()]);
    expect(parseRunUsage(JSON.parse(JSON.stringify(u)))).toEqual(u);
    expect(parseRunUsage({ runId: 1 })).toBeNull();
  });
});

describe("what the graph wrote for a car that lost its group", () => {
  const review = {
    reviewedKeys: ["A", "B", "C"],
    finalistKeys: ["B", "C"],
    rounds: [
      { kind: "group", level: 1, keys: ["A", "B"], status: "ok", written: { why: "B has fewer miles.", ranking: [{ key: "B", rank: 1, reason: null }, { key: "A", rank: 2, reason: "Higher miles and the same price" }] } },
      { kind: "group", level: 1, keys: ["C", "D"], status: "ok", written: { why: "C is cleaner.", ranking: null } },
      { kind: "final", level: 2, keys: ["B", "C"], status: "ok", written: null },
    ],
  };
  it("quotes the graph's own ranking line for the car", () => {
    expect(groupRoundWriting(review, "a")).toBe("The graph's own line for it in that round, ranked #2: Higher miles and the same price.");
    expect(resaleCarReviewNote({ vin: "A", isPick: false, review })).toContain("did not reach the final. The graph's own line");
  });
  it("falls back to the graph's reason for the round when it wrote no line for the car", () => {
    expect(groupRoundWriting(review, "D")).toBe("The graph's reason for that round's choice: C is cleaner.");
  });
  it("adds nothing when the run kept nothing written", () => {
    expect(groupRoundWriting({ rounds: [{ kind: "group", level: 1, keys: ["A"], status: "ok", written: null }] }, "A")).toBeNull();
    expect(groupRoundWriting(null, "A")).toBeNull();
  });
});
