import { describe, expect, it } from "vitest";
import { completeFindReview } from "@/server/find-agent/complete-review";
import type { FindAgentLoopReviewReady } from "@/server/find-agent/loop";

describe("completeFindReview (shared by find-chat and /api/find/decide)", () => {
  it("turns a reviewReady result into a verdict; empty triage is nothing fits, no F_SCREEN call", async () => {
    const ready = {
      ok: false,
      reviewReady: true,
      verdictReached: false,
      agentMode: "tools",
      requestedMode: "tools",
      toolRounds: 2,
      journal: [],
      knownVins: [],
      listingsByVin: new Map(),
      reviewVins: [],
      triageChecks: {},
      featureRejections: [],
      featureFlags: [],
      servFeatures: {},
      shopperFacts: { budgetUsd: null, zip: null, radiusMi: null },
    } as unknown as FindAgentLoopReviewReady;
    const out = await completeFindReview(ready, {
      brief: null,
      transcript: null,
      toolDeps: { fetch: (() => Promise.reject(new Error("no network"))) as unknown as typeof fetch, autodevKey: "x", autodev: {} as never },
      remainingMs: 20_000,
      servKey: "k",
      fetchImpl: (() => Promise.reject(new Error("no network"))) as unknown as typeof fetch,
    });
    expect(out.ok).toBe(true);
    if (out.ok && out.verdictReached) {
      expect(out.verdict.picks).toEqual([]);
      expect(out.verdict.passReason).toMatch(/triage graph kept no cars/);
    }
  });
});
