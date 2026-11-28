import { describe, expect, it } from "vitest";
import { coherentConfidence } from "@/domain/resale-chat-card";
import { CHAT_CONTINUE_PROGRESS, chatProgressForDisplay } from "@/domain/serv-chat";

describe("Resale chat card: one confidence", () => {
  it("shows the lower of the estimate's and the decision's confidence", () => {
    expect(coherentConfidence("High", "low")).toBe("Low");
    expect(coherentConfidence("Low", "high")).toBe("Low");
    expect(coherentConfidence("Medium", "high")).toBe("Medium");
    expect(coherentConfidence("High", null)).toBe("High");
    expect(coherentConfidence(null, null)).toBe("Low");
  });
});

describe("chat progress copy", () => {
  it("never shows the loop's internal time-budget text", () => {
    expect(chatProgressForDisplay("Agentic Resale loop paused under the request time budget; continue with the checkpoint.")).toBe(
      CHAT_CONTINUE_PROGRESS,
    );
    expect(chatProgressForDisplay("Search finished. Checking the pick with the review graph…")).toBe(
      "Search finished. Checking the pick with the review graph…",
    );
    expect(CHAT_CONTINUE_PROGRESS).not.toMatch(/budget|agentic|loop/i);
  });
});
