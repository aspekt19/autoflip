import { describe, expect, it } from "vitest";
import { normalizeCheckGraphRequest } from "./graph-profile-route";

describe("normalizeCheckGraphRequest", () => {
  it("copies existing facts onto check_evidence without inventing fields", () => {
    const user = JSON.stringify({
      facts: { vin: "3VWBM7BU0RM059367", recallsAvailable: false, recallCount: 0 },
      userLookup: { zip: "85040" },
    });
    const out = JSON.parse(normalizeCheckGraphRequest(user)) as {
      facts: { vin: string };
      userLookup: { zip: string };
      check_evidence: Array<{ id: string; content: string }>;
    };
    expect(out.facts.vin).toBe("3VWBM7BU0RM059367");
    expect(out.userLookup.zip).toBe("85040");
    expect(out.check_evidence).toHaveLength(1);
    expect(out.check_evidence[0]?.id).toBe("facts");
    expect(JSON.parse(out.check_evidence[0]!.content)).toEqual({
      vin: "3VWBM7BU0RM059367",
      recallsAvailable: false,
      recallCount: 0,
    });
  });

  it("leaves a payload that already has check_evidence unchanged", () => {
    const user = JSON.stringify({ check_evidence: [{ id: "kept", content: "x" }] });
    expect(normalizeCheckGraphRequest(user)).toBe(user);
  });

  it("gives the verdict challenge its proposed action under the name the graph reads", () => {
    const user = JSON.stringify({ primaryAction: "negotiate", allowedActions: ["buy", "negotiate"], evidence: [], allowedEvidenceIds: [] });
    const out = JSON.parse(normalizeCheckGraphRequest(user)) as { proposed_action: string; primaryAction: string };
    expect(out.proposed_action).toBe("negotiate");
    expect(out.primaryAction).toBe("negotiate");
  });
});
