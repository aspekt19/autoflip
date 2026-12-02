// Live Find 23 (#286 prod, Dec 1 2026, session e0ae288b): the search loop's final selection call got no answer within
// the 210 s HTTP deadline, the run failed with the raw "The operation was aborted due to timeout", the review graph never
// ran although 372 cars were found, and no run page was saved.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Listing } from "@/domain/types";
import {
  FIND_SERV_TIMEOUT,
  findTimeoutFallback,
  type FindAgentLoopResult,
} from "@/server/find-agent/loop";
import { createFindAgentToolState } from "@/server/find-agent/tools";
import { FIND_AFTER_SEARCH_MIN_MS, plainSearchFailure } from "@/server/find-chat";
import { postServResponsesTurn, SERV_AGENT_HTTP_DEADLINE_MS } from "@/server/serv/agent-chat-turn";

const listing = (vin: string): Listing =>
  ({ vin, year: 2020, make: "Honda", model: "Civic", trim: "Sport", priceUsd: 14_999, miles: 37_000, used: true }) as Listing;

function timedOutFail(): Extract<FindAgentLoopResult, { ok: false; continue?: false; awaitUser?: false }> {
  return {
    ok: false,
    agentMode: "tools",
    requestedMode: "tools",
    toolRounds: 16,
    verdictReached: false,
    error: FIND_SERV_TIMEOUT,
    message: "SERV did not answer within 210 seconds.",
    journal: [{ kind: "tool", name: "search_listings", args: {}, summary: "search → 20 hits", ok: true }],
    knownVins: ["19XFC2F87LE212917"],
    featureRejections: [],
    featureFlags: [],
    servFeatures: null,
  } as never;
}

describe("a SERV call that does not answer no longer kills the run", () => {
  it("names a timed-out call plainly and flags it", async () => {
    const fetchStub = (async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as unknown as typeof fetch;
    const turn = await postServResponsesTurn({ apiKey: "k", baseUrl: "https://serv.example/v1", fetch: fetchStub, body: {} });
    expect(turn.ok).toBe(false);
    expect(turn.timedOut).toBe(true);
    expect(turn.error).toBe(`SERV did not answer within ${SERV_AGENT_HTTP_DEADLINE_MS / 1000} seconds.`);
    expect(turn.error).not.toMatch(/aborted/i);
  });

  it("after a confirmed brief with cars found, a timeout stays a failure and does not hand cars to the review graph", () => {
    const state = createFindAgentToolState([listing("19XFC2F87LE212917"), listing("19XFC2F80LE000002")]);
    state.briefConfirmed = true;
    const out = findTimeoutFallback(timedOutFail(), { state, requestedMode: "tools" });
    expect(out.ok).toBe(false);
    if (out.ok || !("error" in out)) return;
    expect(out.error).toBe("serv_timeout");
  });

  it("leaves an unconfirmed brief and an empty search as they were (other SERV failures: find25-roots)", () => {
    const empty = createFindAgentToolState([]);
    empty.briefConfirmed = true;
    expect(findTimeoutFallback(timedOutFail(), { state: empty, requestedMode: "tools" }).ok).toBe(false);
    const unconfirmed = createFindAgentToolState([listing("19XFC2F87LE212917")]);
    expect(findTimeoutFallback(timedOutFail(), { state: unconfirmed, requestedMode: "tools" }).ok).toBe(false);
  });
});

describe("the review graph always gets its turn", () => {
  it("a timed-out search is not parked as a finished result for the review graph", () => {
    const state = createFindAgentToolState([listing("19XFC2F87LE212917")]);
    state.briefConfirmed = true;
    const out = findTimeoutFallback(timedOutFail(), { state, requestedMode: "tools" });
    expect(out.ok).toBe(false);
  });

  it("reserves the decode budget, the free checks and the graph's reserve after the search", () => {
    expect(FIND_AFTER_SEARCH_MIN_MS).toBe(30_000 + 20_000 + 125_000);
    const src = readFileSync("src/server/find-chat.ts", "utf8");
    expect(src).toMatch(/< FIND_AFTER_SEARCH_MIN_MS\) \{\s*session\.checkpoint = findDecideCheckpoint\(agent\);/);
  });
});

describe("what the shopper reads", () => {
  it("never shows a runtime's raw error text", () => {
    for (const raw of ["The operation was aborted due to timeout", "fetch failed", "SERV tools call failed (HTTP 504).", ""]) {
      const text = plainSearchFailure(raw);
      expect(text).not.toMatch(/aborted|fetch failed|HTTP 504/);
      expect(text).toMatch(/Nothing was charged/);
    }
    expect(plainSearchFailure("SERV did not answer within 210 seconds.")).toBe(
      "We couldn't finish this search: SERV did not answer within 210 seconds. Nothing was charged; please try again.",
    );
    expect(plainSearchFailure("Nothing in live inventory fit this request.")).toBe("Nothing in live inventory fit this request.");
  });
});
