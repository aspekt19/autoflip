import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import { readRun } from "@/io/run-store";
import { currentRunUsage, recordAutodev, recordServCall, withRunUsage } from "@/io/run-usage-ledger";
import { toRunView } from "@/domain/run";
import { renderRunPermalinkHtml } from "@/domain/run-view";
import { serviceCallUsage } from "@/server/serv/serv-call-usage";
import { syncRun } from "@/server/run-sync";

const OWNER = "11111111-1111-1111-1111-111111111111";
const CAR = { vin: "1HGCM82633A004352", year: 2018, make: "Honda", model: "Civic", trim: null, priceUsd: 8000, miles: 60000, dealer: null, vdp: null, city: null, state: null };

describe("a run keeps its usage", () => {
  it("is stored under the id its calls were logged under, with tokens, cost unknown, and listing-search counts", async () => {
    const kv = new MemoryKv();
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
    const id = await withRunUsage(async () => {
      recordServCall(serviceCallUsage({ payload: { usage }, usage, responseId: "resp_1", graphRunId: null, graphId: "gr_x", callKind: "new", httpStatus: 200, durationMs: 3 }));
      recordAutodev("listingsSearchLive");
      recordAutodev("listingsSearchCached");
      const tag = currentRunUsage()!.runId;
      const saved = await syncRun(kv, { ownerId: OWNER, kind: "find", note: "a car", listings: [CAR], picks: [CAR.vin], verdict: "buy", confidence: "Medium", terminal: true });
      expect(saved).toBe(tag);
      return saved!;
    });
    const run = (await readRun(kv, id))!;
    expect(run.usage?.serv).toHaveLength(1);
    const view = toRunView(run, OWNER);
    expect(view.usage).toMatchObject({ servCalls: 1, cost: null, tokens: { total: 15 }, autodev: { listingsSearches: 2, listingsSearchLive: 1, listingsSearchCached: 1 } });
    const html = renderRunPermalinkHtml(view);
    expect(html).toContain("Tokens: 15 total");
    expect(html).toContain("Cost: unknown.");
    expect(html).toContain("Listing searches: 2 (1 live, 1 cached, 0 failed).");
  });

  it("a later update with no calls keeps the stored usage", async () => {
    const kv = new MemoryKv();
    const id = await withRunUsage(async () => {
      recordAutodev("zipLookups");
      return (await syncRun(kv, { ownerId: OWNER, kind: "find", note: "a car", listings: [CAR] }))!;
    });
    await syncRun(kv, { runId: id, ownerId: OWNER, kind: "find", note: "a car", listings: [CAR], picks: [CAR.vin], verdict: "buy", confidence: "Medium", terminal: true });
    expect((await readRun(kv, id))!.usage?.autodev.zipLookups).toBe(1);
  });
});
