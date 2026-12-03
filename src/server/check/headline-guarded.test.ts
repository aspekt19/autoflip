import { describe, expect, it } from "vitest";
import { emptyAgentVerdict } from "@/domain/agent-verdict-schema";
import { headlineFromGuardedDecision } from "./run-check";

/**
 * Prod tip VIN 2HGFC3B33KH356212: price rating said Buy/High while SERV
 * decide+challenge settled on needs_inspection. Headline must follow the
 * final guarded decision.
 */
describe("headlineFromGuardedDecision", () => {
  it("uses needs_inspection from the final agent verdict, not Buy from price rating", () => {
    const agentVerdict = emptyAgentVerdict({
      verdict: "needs_inspection",
      confidence: "medium",
      no_serv_step: false,
      unknowns: ["Accident history is missing, so buy is forbidden until it is verified"],
      second_pass: {
        status: "agreed",
        action: "needs_inspection",
        objection: null,
        evidenceIds: ["check:history"],
        confidenceBefore: "medium",
        confidenceAfter: "medium",
      },
      serv_steps: [
        {
          decided: "Decide → needs_inspection",
          why: "Accident history is missing, so buy is forbidden until it is verified",
          changed: null,
          recordedAt: "2026-11-10T01:58:00.000Z",
        },
        {
          decided: "Challenge agreed",
          why: "agrees:true",
          changed: null,
          recordedAt: "2026-11-10T01:58:20.000Z",
        },
      ],
    });

    const headline = headlineFromGuardedDecision({
      screeningConfidenceWhy: "Verdict confidence from 8 similar listings plus listing evidence.",
      agentVerdict,
    });

    expect(headline.delivered).toBe(true);
    if (!headline.delivered) return;
    expect(headline.verdictLabel).toBe("Needs inspection");
    expect(headline.verdictLabel).not.toBe("Buy");
    expect(headline.verdict).toBe("insufficient_data");
    expect(headline.confidence).toBe("Medium");
    expect(headline.confidence).not.toBe("High");
    expect(headline.confidenceWhy).toMatch(/guarded agent decision|Needs inspection/i);
  });

  it("does not publish code screening when SERV did not run", () => {
    const headline = headlineFromGuardedDecision({
      screeningConfidenceWhy: "comps",
      agentVerdict: emptyAgentVerdict({
        verdict: null,
        confidence: "high",
        no_serv_step: true,
        serv_spend: { calls: 0, costNote: "No agent verdict — thin evidence." },
      }),
    });
    expect(headline.delivered).toBe(false);
    if (headline.delivered) return;
    expect(headline.reason).toMatch(/Nothing was charged/i);
    expect(headline.reason).not.toMatch(/^Buy$/);
  });

  it("caps High → Medium when SERV returns needs_inspection with high confidence", () => {
    const headline = headlineFromGuardedDecision({
      screeningConfidenceWhy: "comps",
      agentVerdict: emptyAgentVerdict({
        verdict: "needs_inspection",
        confidence: "high",
        no_serv_step: false,
      }),
    });
    expect(headline.delivered).toBe(true);
    if (!headline.delivered) return;
    expect(headline.confidence).toBe("Medium");
    expect(headline.confidenceWhy).toMatch(/Needs inspection/i);
  });

  it("labels why Medium when stop-flag cap lowered High (Check 3b)", () => {
    const agentVerdict = emptyAgentVerdict({
      verdict: "pass",
      confidence: "medium",
      no_serv_step: false,
      second_pass: {
        status: "agreed",
        action: "pass",
        objection: "Lowered from High: stop-level NHTSA park-it or park-outside guidance is open.",
        evidenceIds: [],
        confidenceBefore: "high",
        confidenceAfter: "medium",
      },
      serv_steps: [
        {
          decided: "Confidence capped high → medium",
          why: "Lowered from High: stop-level NHTSA park-it or park-outside guidance is open.",
          changed: "Published confidence high → medium",
          recordedAt: "2026-11-10T20:00:00.000Z",
        },
      ],
    });
    const headline = headlineFromGuardedDecision({
      screeningConfidenceWhy:
        "Verdict confidence from 8 similar listings. Lowered from High: stop-level NHTSA park-it or park-outside guidance is open.",
      agentVerdict,
    });
    expect(headline.delivered).toBe(true);
    if (!headline.delivered) return;
    expect(headline.confidence).toBe("Medium");
    expect(headline.confidenceWhy).toMatch(/Lowered from High/i);
    expect(headline.confidenceWhy).toMatch(/park-it or park-outside/i);
  });

  it("does not say an independent second review happened when it was ignored or did not run", () => {
    const base = { objection: null, evidenceIds: [] as string[], action: "buy", confidenceBefore: "medium", confidenceAfter: "medium" } as const;
    for (const [status, text] of [
      ["ignored_no_evidence", /second review ran but gave no usable answer/],
      ["not_run", /second review did not run/],
      ["agreed", /independent second review/],
    ] as const) {
      const agentVerdict = emptyAgentVerdict({ verdict: "buy", confidence: "medium", no_serv_step: false, second_pass: { ...base, status } });
      const out = headlineFromGuardedDecision({ screeningConfidenceWhy: "", agentVerdict });
      expect(out.delivered).toBe(true);
      if (out.delivered) {
        expect(out.confidenceWhy).toMatch(text);
        if (status !== "agreed") expect(out.confidenceWhy).not.toMatch(/independent second review/);
      }
    }
  });
});
