import { describe, expect, it } from "vitest";
import {
  buyerFacingFailure,
  buyerFacingSearchFailure,
  isGraphDirectedCapacityText,
  SEARCH_FIELD_TOO_BROAD_MESSAGE,
  SEARCH_TRIAGE_FAILED_MESSAGE,
} from "./buyer-facing-error";

describe("buyerFacingFailure", () => {
  it("hides storage and auth internals", () => {
    expect(buyerFacingFailure("money_store_unconfigured", "Persistent Upstash KV is required.", "fallback")).toBe(
      "Sign-in is not available yet.",
    );
    expect(buyerFacingFailure("auth_unconfigured", "AUTH_SECRET missing", "fallback")).toBe(
      "Sign-in is not available yet.",
    );
    expect(buyerFacingFailure(undefined, "Browser claims use the af_uid cookie only.", "Claim failed.")).toBe(
      "Claim failed.",
    );
    expect(buyerFacingFailure(undefined, "Checkout was canceled.", "fallback")).toBe("Checkout was canceled.");
  });
});

describe("buyerFacingSearchFailure", () => {
  it("maps graph-facing review-capacity text to honest shopper copy", () => {
    const leaked =
      "612 cars meet the brief's hard limits, but the review can only finish 20 in time (2 batches of 10). Code does not rank or drop cars to fit. Refine your own search filters (you choose: sort, narrower radius, years, price band, or specific models) and search again until the eligible set is at most 20, or say that you cannot narrow further.";
    expect(isGraphDirectedCapacityText(leaked)).toBe(true);
    expect(buyerFacingSearchFailure(leaked)).toBe(SEARCH_FIELD_TOO_BROAD_MESSAGE);
    expect(buyerFacingSearchFailure("anything", "review_capacity_exceeded")).toBe(SEARCH_FIELD_TOO_BROAD_MESSAGE);
    expect(SEARCH_FIELD_TOO_BROAD_MESSAGE).toMatch(/more matching cars than we can review in time/);
    expect(SEARCH_FIELD_TOO_BROAD_MESSAGE).not.toMatch(/review can only finish|Refine your own search filters|review_capacity/);
    expect(buyerFacingSearchFailure("Nothing in live inventory fit this request.")).toBe(
      "Nothing in live inventory fit this request.",
    );
    expect(
      isGraphDirectedCapacityText(
        "A later triage desk, not this one, chooses which cars get that review when the field is larger.",
      ),
    ).toBe(true);
    expect(buyerFacingSearchFailure("internal", "search_triage_failed")).toBe(SEARCH_TRIAGE_FAILED_MESSAGE);
  });

  it("never shows raw SERV graph or server_error strings to shoppers", () => {
    const leaked = "SERV graph R_SEARCH: server_error: Graph run failed. Please retry.";
    const fallback = "We couldn't finish this flip search. Nothing was charged; please try again.";
    expect(buyerFacingSearchFailure(leaked, "could_not_finish", fallback)).toBe(fallback);
    expect(buyerFacingFailure("check_failed", leaked, "The price check did not finish.")).toBe(
      "The price check did not finish.",
    );
    expect(buyerFacingSearchFailure("Nothing in live inventory fit this request.")).toBe(
      "Nothing in live inventory fit this request.",
    );
  });
});
