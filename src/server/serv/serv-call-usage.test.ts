import { describe, expect, it } from "vitest";
import { serviceCallUsage } from "./serv-call-usage";
import { adoptRunUsage, currentRunUsage, recordAutodev, recordServCall, withRunUsage } from "@/io/run-usage-ledger";

const base = { graphRunId: "rid", graphId: "gr_x", callKind: "new" as const, httpStatus: 200, durationMs: 5, responseId: "resp_1" };

describe("serviceCallUsage", () => {
  it("keeps the usage object as returned and reads tokens; no cost when none was sent", () => {
    const usage = { input_tokens: 3564, output_tokens: 381, total_tokens: 3945, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    const row = serviceCallUsage({ ...base, payload: { id: "resp_1", usage }, usage });
    expect(row.usage).toBe(usage);
    expect(row.tokens).toMatchObject({ input: 3564, output: 381, total: 3945 });
    expect(row.cost).toBeNull();
    expect(row.costField).toBeNull();
  });
  it("takes a numeric cost or credits field exactly as sent, and names it", () => {
    const usage = { total_tokens: 10, cost: 0.0123 };
    expect(serviceCallUsage({ ...base, payload: { usage }, usage })).toMatchObject({ cost: 0.0123, costField: "usage.cost" });
    expect(serviceCallUsage({ ...base, payload: { credits_used: 4 }, usage: null })).toMatchObject({ cost: 4, costField: "credits_used" });
  });
  it("keeps only headers that mention cost, credits, usage or billing", () => {
    const h = new Headers({ "x-request-id": "r", "x-credits-remaining": "9", "content-type": "application/json" });
    expect(serviceCallUsage({ ...base, payload: {}, usage: null, headers: h }).headers).toEqual({ "x-credits-remaining": "9" });
  });
});

describe("run usage ledger", () => {
  it("records calls once per response id, counts auto.dev calls, and continues a saved ledger", () => {
    withRunUsage(() => {
      const row = serviceCallUsage({ ...base, payload: {}, usage: null });
      recordServCall(row);
      recordServCall(row);
      recordAutodev("listingsSearchLive");
      recordAutodev("zipLookups");
      const first = currentRunUsage()!;
      expect(first.serv).toHaveLength(1);
      expect(first.autodev).toMatchObject({ listingsSearchLive: 1, zipLookups: 1 });
      const saved = JSON.parse(JSON.stringify(first));
      withRunUsage(() => {
        adoptRunUsage(saved);
        expect(currentRunUsage()!.runId).toBe(first.runId);
        recordServCall(serviceCallUsage({ ...base, responseId: "resp_2", payload: {}, usage: null }));
        expect(currentRunUsage()!.serv).toHaveLength(2);
      });
    });
  });
  it("records nothing outside a ledger", () => {
    recordAutodev("zipLookups");
    expect(currentRunUsage()).toBeNull();
  });
});
