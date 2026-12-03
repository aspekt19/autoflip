import { describe, expect, it } from "vitest";
import { TRIAL_SEARCH_LIMIT_PER_ACCOUNT, trialSearchLimitMessage, trialSearchNoticeText } from "@/domain/trial-search-limit";

describe("trial search limit copy", () => {
  it("the page notice and the API message take the default from the same constant", () => {
    expect(trialSearchNoticeText()).toContain(`starts with ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT} new`);
    expect(trialSearchLimitMessage(TRIAL_SEARCH_LIMIT_PER_ACCOUNT)).toContain(`limit of ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT} `);
  });
  it("an account with grants is told its own total and the default", () => {
    const m = trialSearchLimitMessage(12);
    expect(m).toContain("limit of 12");
    expect(m).toContain(`default is ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT}`);
    expect(m).toContain("10 more were granted");
  });
});
