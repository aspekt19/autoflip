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

  it("every search refused by the listing provider is a failed search, not a triage judgment (live Find run_d223b78903b94302bde9)", async () => {
    const refused = Array.from({ length: 3 }, () => ({ kind: "tool", name: "search_listings", ok: false, providerStatus: 429, resultCount: 0 }));
    const ready = {
      ok: false,
      reviewReady: true,
      verdictReached: false,
      agentMode: "tools",
      requestedMode: "tools",
      toolRounds: 3,
      journal: refused,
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
    expect(out.ok).toBe(false);
    if (!out.ok && "error" in out) {
      expect(out.error).toBe("search_provider_failed");
      expect(out.message).toBe("No cars could be searched: the listing source is unavailable right now (it refused all 3 searches). This is not an empty market; nothing was compared or chosen.");
    }
  });
});
