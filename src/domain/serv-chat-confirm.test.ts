import { describe, expect, it } from "vitest";
import { BRIEF_CONFIRMED_MESSAGE, BRIEF_CONFIRMED_NOTE, isBriefConfirmation } from "@/domain/serv-chat";

describe("brief confirmation turn", () => {
  it("the Confirm button's recorded turn is shown as a note, not as a typed message", () => {
    expect(isBriefConfirmation({ role: "user", content: BRIEF_CONFIRMED_MESSAGE })).toBe(true);
    expect(isBriefConfirmation({ role: "user", content: "Confirmed, but make it an SUV" })).toBe(false);
    expect(isBriefConfirmation({ role: "assistant", content: BRIEF_CONFIRMED_MESSAGE })).toBe(false);
    expect(BRIEF_CONFIRMED_NOTE).toBe("You confirmed the search brief. Searching now.");
  });
});
