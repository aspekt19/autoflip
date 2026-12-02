import { describe, expect, it } from "vitest";
import { emptyAgentVerdict } from "./agent-verdict-schema";
import type { DecisionProofRecord } from "./decision-proof-view";
import { DECISION_PROOF_SCHEMA, VERDICT_RUBRIC_ID } from "./decision-proof-view";
import {
  clampMissingOriginLabel,
  formatJournalOriginMarker,
  formatJournalSecondCheckSentences,
  collapseRepeatedStepViews,
  formatJournalStepSentences,
  journalStepViews,
  journalIntroFor,
  journalServUsedLabel,
  JOURNAL_BANNED_JARGON,
  journalMainText,
  journalMainTextViolations,
} from "./serv-decision-journal-copy";
import {
  buildServDecisionJournal,
  emptyServDecisionStep,
  stepFromDecisionProof,
  summarizeSecondCheck,
} from "./serv-decision-step";

const digest = "a".repeat(64);

function proof(
  partial: Partial<DecisionProofRecord> & Pick<DecisionProofRecord, "purpose" | "status">,
): DecisionProofRecord {
  return {
    schemaVersion: DECISION_PROOF_SCHEMA,
    rubricId: VERDICT_RUBRIC_ID,
    servResponseId: partial.status === "ok" ? "chatcmpl-synthetic-test-ok" : null,
    model: partial.status === "ok" ? "synthetic-test-model" : null,
    timestamp: "2026-11-11T00:00:00.000Z",
    inputsDigest: digest,
    verdict: partial.status === "ok" ? "negotiate" : null,
    clampResult: null,
    reason: partial.status === "ok" ? null : "gates withheld decide",
    ...partial,
  };
}

describe("serv-decision-journal-copy", () => {
  it("formats steps as plain sentences without snake_case, tags, or jargon", () => {
    const steps = [
      emptyServDecisionStep({
        step: "need_extract",
        by: "SERV",
        status: "ran",
        output: "SUV, all-wheel drive, under 70k miles, 2020 or newer, around $20k",
        runId: "chatcmpl-synthetic-test-need",
        modelId: "synthetic-test-model",
        inputSummary: `inputs digest ${digest.slice(0, 12)}…`,
      }),
      emptyServDecisionStep({
        step: "verdict_decide",
        by: "SERV",
        status: "ran",
        output: "Decided negotiate",
        runId: "chatcmpl-synthetic-test-decide",
      }),
      emptyServDecisionStep({
        step: "find_pick",
        by: "SERV",
        status: "ran",
        output: "Decided buy",
      }),
      emptyServDecisionStep({
        step: "verdict_challenge",
        by: "SERV",
        status: "ran",
        output: "agreed",
      }),
      emptyServDecisionStep({
        step: "comps_verify",
        by: "code",
        status: "ran",
        output: "fair value from comps",
      }),
      emptyServDecisionStep({
        step: "free_gov_recalls",
        by: "code",
        status: "ran",
        output: "NHTSA recall check",
      }),
      emptyServDecisionStep({
        step: "free_gov_vpic",
        by: "code",
        status: "ran",
        output: "vPIC VIN decode",
      }),
    ];

    for (const step of steps) {
      const text = formatJournalStepSentences(step);
      expect(journalMainTextViolations(text), text).toEqual([]);
      expect(text).not.toMatch(/need_extract|verdict_decide|find_pick|verdict_challenge/);
      expect(text).not.toMatch(/\[[^\]]+\]/);
      expect(text.split(/[.!?]/).filter((s) => s.trim()).length).toBeLessThanOrEqual(2);
    }
  });

  it("bans internal abbreviations in the main journal text", () => {
    expect(JOURNAL_BANNED_JARGON.length).toBeGreaterThan(10);
    const samples = [
      "NHTSA",
      "vPIC",
      "VIN decode",
      "comps",
      "TCO",
      "MSRP",
      "ZIP",
      "API",
      "LLM",
      "comparables",
    ];
    for (const sample of samples) {
      expect(journalMainTextViolations(sample), sample).not.toEqual([]);
    }

    const scrubbed = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "trail_1",
        by: "SERV",
        status: "ran",
        output: "Checked NHTSA recalls, vPIC VIN decode, comps near ZIP, TCO and MSRP via API LLM",
      }),
    );
    expect(journalMainTextViolations(scrubbed), scrubbed).toEqual([]);
    expect(scrubbed).toMatch(/government recall database|factory details|similar cars|postal code|total cost|sticker price/i);
  });

  it("formats second check as a plain sentence", () => {
    expect(formatJournalSecondCheckSentences(summarizeSecondCheck({
      status: "agreed",
      action: "negotiate",
      objection: null,
      evidenceIds: [],
      confidenceBefore: "medium",
      confidenceAfter: "medium",
      responseId: "chatcmpl-synthetic-test-challenge",
      profile: "verdict_challenge",
    }))).toBe("A second independent SERV check agreed.");

    const disagreed = formatJournalSecondCheckSentences(
      summarizeSecondCheck({
        status: "disagreed",
        action: "pass",
        objection: "Risk evidence was under-weighted.",
        evidenceIds: ["ev_1"],
        confidenceBefore: "medium",
        confidenceAfter: "low",
        responseId: "chatcmpl-synthetic-test-challenge",
      }),
    );
    expect(journalMainTextViolations(disagreed)).toEqual([]);
    expect(disagreed).toMatch(/disagreed/i);
    expect(disagreed).not.toMatch(/verdict_challenge|medium|\[/);
  });

  it("narrates the find decide path in plain English (facts, triage, decide, challenge)", () => {
    const journal = buildServDecisionJournal({
      proofRecords: [
        proof({ purpose: "find_triage", status: "ok", verdict: null }),
        proof({
          purpose: "find_decide",
          status: "ok",
          verdict: "negotiate",
          clampResult: {
            servChoice: "buy",
            finalAction: "negotiate",
            overridden: true,
            overrideReasons: ["asking price sat above the fair band"],
          },
        }),
        proof({ purpose: "find_challenge", status: "ok", verdict: "agree" }),
      ],
      agentVerdict: emptyAgentVerdict({
        no_serv_step: false,
        second_pass: {
          status: "agreed",
          action: "negotiate",
          objection: null,
          evidenceIds: [],
          confidenceBefore: "medium",
          confidenceAfter: "medium",
          responseId: "chatcmpl-synthetic-test-find-challenge",
          profile: "find_challenge",
        },
      }),
    });
    expect(journal.steps.map((s) => s.step)).toEqual([
      "facts_given",
      "find_triage",
      "find_decide",
      "find_challenge",
    ]);
    const main = journalMainText(journal);
    expect(journalMainTextViolations(main), main).toEqual([]);
    expect(main).toMatch(/public records/i);
    expect(main).toMatch(/shortlisted/i);
    expect(main).toMatch(/suggested Buy/i);
    expect(main).toMatch(/Limited by safety rule:/i);
    expect(main).toMatch(/second independent SERV check/i);
    expect(main).not.toMatch(/find_triage|find_decide|find_challenge|facts_given/);
    const decide = journal.steps.find((s) => s.step === "find_decide")!;
    expect(decide.modelId).toBe("synthetic-test-model");
    expect(decide.runId).toBe("chatcmpl-synthetic-test-ok");
    expect(decide.timestamp).toBe("2026-11-11T00:00:00.000Z");
  });

  it("keeps the full journal main text free of snake_case, tags, and jargon", () => {
    const journal = buildServDecisionJournal({
      proofRecords: [
        proof({ purpose: "need_guard", status: "ok", verdict: null }),
        proof({ purpose: "need_extract", status: "ok", verdict: null }),
        proof({ purpose: "verdict_decide", status: "ok" }),
        proof({ purpose: "verdict_challenge", status: "ok", verdict: "negotiate" }),
        proof({ purpose: "find_next_check", status: "skipped", reason: "paid call cap reached" }),
      ],
      agentVerdict: emptyAgentVerdict({
        no_serv_step: false,
        second_pass: {
          status: "agreed",
          action: "negotiate",
          objection: null,
          evidenceIds: [],
          confidenceBefore: "high",
          confidenceAfter: "high",
          responseId: "chatcmpl-synthetic-test-challenge",
          profile: "verdict_challenge",
        },
      }),
    });

    const main = journalMainText(journal);
    expect(journalMainTextViolations(main), main).toEqual([]);
    expect(main).toMatch(/How this decision was made/);
    expect(main).toMatch(/second independent SERV check agreed/i);
    expect(main).not.toMatch(/need_extract|find_pick|verdict_challenge|inputs digest|chatcmpl-/);
    expect(main).not.toMatch(/\bNHTSA\b|\bvPIC\b|\bcomps\b|\bTCO\b|\bMSRP\b|\bZIP\b|\bAPI\b|\bLLM\b/i);
  });

  it("explains code clamp without internal tags", () => {
    const text = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "verdict_decide",
        by: "SERV",
        status: "ran",
        output: "Decided buy · code clamped buy → pass",
        runId: "chatcmpl-synthetic-test-clamp",
        origin: "rule_clamped",
        originReason: "safety rules changed the choice from buy to pass",
      }),
    );
    expect(text).toMatch(/suggested Buy/i);
    expect(text).toMatch(/Skip|Pass|changed/i);
    expect(journalMainTextViolations(text)).toEqual([]);
  });

  it("labels clamped steps as Limited by safety rule (fails if unlabeled)", () => {
    const proofRow: DecisionProofRecord = {
      schemaVersion: DECISION_PROOF_SCHEMA,
      purpose: "verdict_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "ok",
      servResponseId: "chatcmpl-synthetic-test-clamp-2",
      model: "synthetic-test-model",
      timestamp: "2026-11-11T00:00:00.000Z",
      inputsDigest: digest,
      verdict: "pass",
      clampResult: {
        servChoice: "buy",
        finalAction: "pass",
        overridden: true,
        overrideReasons: ["do-not-drive recall matched this car"],
      },
      reason: null,
    };
    const clamped = stepFromDecisionProof(proofRow);
    expect(clamped.origin).toBe("rule_clamped");
    const marker = formatJournalOriginMarker(clamped);
    expect(marker).toMatch(/^Limited by safety rule:/i);
    expect(marker).toMatch(/do-not-drive recall/i);
    expect(clampMissingOriginLabel(clamped)).toBe(false);
    expect(journalMainTextViolations(marker)).toEqual([]);
    // Main journal text must include the safety label for every clamp.
    const journal = buildServDecisionJournal({ proofRecords: [proofRow] });
    expect(journalMainText(journal)).toMatch(/Limited by safety rule:/i);
  });

  it("marks free SERV decisions as Decided by SERV", () => {
    const free = emptyServDecisionStep({
      step: "verdict_decide",
      by: "SERV",
      status: "ran",
      output: "Decided negotiate",
      origin: "serv",
      runId: "chatcmpl-synthetic-test-free",
    });
    expect(formatJournalOriginMarker(free)).toBe("");
  });

  it("does not lowercase into SERV sERV when output already starts with SERV", () => {
    const text = formatJournalStepSentences({
      ...emptyServDecisionStep({
        step: "verdict_decide",
        by: "SERV",
        status: "ran",
        output: "SERV picked the confirmed AWD shortlist car after reading the public facts",
        origin: "serv",
        runId: "chatcmpl-synthetic-test-serv-prefix",
      }),
      // Unknown step → default branch that previously prepended who + lowercased SERV → "SERV sERV".
      step: "unknown_future_step" as never,
    });
    expect(text).toMatch(/^SERV picked the confirmed AWD/i);
    expect(text).not.toMatch(/SERV sERV/i);
  });

  it("labels find_challenge as a second independent SERV check (not free-gov recalls)", () => {
    const text = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "find_challenge",
        by: "SERV",
        status: "ran",
        output: "agree",
        origin: "serv",
        runId: "chatcmpl-synthetic-test-find-challenge-label",
      }),
    );
    expect(text).toMatch(/second independent SERV check/i);
    expect(text).not.toMatch(/recall|government recall database/i);
  });

  it("describes the search loop and the review graph without Fair price or Our review graph", () => {
    const loop = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "find_agent_loop",
        by: "SERV",
        status: "ran",
        output: "Agentic Find loop — mode=tools; toolRounds=6",
      }),
    );
    expect(loop).toBe("The search loop gathered the listings and facts (6 rounds).");
    expect(journalMainTextViolations(loop)).toEqual([]);

    const graph = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "find_graph_decide",
        by: "SERV",
        status: "ran",
        output: "Decided negotiate",
        modelId: "graph:gr_28beee6b8bffe5a9",
        runId: "d5e38f1b-fd4c-4401-aa06-e92c7b350f72",
      }),
    );
    expect(graph).toBe("The review graph made the final decision and chose Negotiate.");
    expect(graph).not.toMatch(/Fair price/i);
    expect(journalMainTextViolations(graph)).toEqual([]);

    const fallback = formatJournalStepSentences(
      emptyServDecisionStep({
        step: "find_graph_decide",
        by: "SERV",
        status: "ran",
        output: "The review graph could not finish, so no car was published.",
        modelId: "graph:gr_15476234cead6b0e",
      }),
    );
    expect(fallback).toMatch(/The review graph could not finish, so no car was published/);
    expect(fallback).not.toMatch(/tentative pick|pick was published/i);
    expect(fallback).not.toMatch(/The review graph made the final decision/);
    expect(journalMainTextViolations(fallback)).toEqual([]);

    const second = formatJournalSecondCheckSentences({
      status: "disagreed",
      answersAgree: false,
      detail: "Decided by the SERV graph. The search loop's tentative pick was the 2016 Ford Focus.",
      modelId: "graph:gr_28beee6b8bffe5a9",
      runId: "d5e38f1b-fd4c-4401-aa06-e92c7b350f72",
      role: "graph_decide",
    });
    expect(second).toMatch(/Decided by the SERV graph/);
    expect(second).not.toMatch(/Our review graph/);
  });

  it("uses the graph-decide intro and labels instead of second-check leftovers", () => {
    const intro = journalIntroFor({ secondCheck: { role: "graph_decide" } });
    expect(intro).toMatch(/The review graph chooses which cars we show from the shortlist/);
    expect(intro).toMatch(/If it cannot finish, we say so and nothing is charged/);
    expect(intro).not.toMatch(/tentative pick|publish the search loop/i);
    expect(intro).not.toMatch(/search loop gathered the listings and facts/i);
    expect(intro).not.toMatch(/second review has to agree/i);
    expect(journalServUsedLabel({ servUsed: true, secondCheck: { role: "graph_decide" } })).toBe(
      "the review graph decided",
    );
    expect(journalServUsedLabel({ servUsed: true, secondCheck: { role: "graph_fallback" } })).toBe(
      "no car was published",
    );
  });

  it("does not claim the search found none when triage failed or the chain stopped before a verdict", () => {
    const triageFailed = journalIntroFor({
      secondCheck: {
        noCar: true,
        stoppedBeforeReview: true,
        detail: "No verdict was made, so a second review did not run.",
      },
    });
    expect(triageFailed).toBe("No verdict was made, so no car was chosen.");
    expect(triageFailed).not.toMatch(/found none|found no cars/i);
    expect(
      journalServUsedLabel({
        servUsed: true,
        secondCheck: { noCar: true, stoppedBeforeReview: true, detail: "No verdict was made, so a second review did not run." },
      }),
    ).toBe("no verdict was made");
    expect(
      journalIntroFor({
        secondCheck: {
          noCar: true,
          role: "graph_fallback",
          detail: "The search found 120 cars that met the brief; the triage graph failed, and no verdict was made.",
        },
      }),
    ).not.toMatch(/found none/i);
    expect(
      journalIntroFor({
        secondCheck: {
          noCar: true,
          detail: "No car was chosen: the search found no cars that meet the brief.",
        },
      }),
    ).toMatch(/found none/i);
  });
});

describe("v4 trail lines", () => {
  it("shows the Ranking and Offer lines", async () => {
    const { formatJournalProvenanceLines } = await import("./serv-decision-journal-copy");
    const lines = formatJournalProvenanceLines([
      { label: "Decided by", text: "review graph" },
      { label: "Ranking", text: "The review graph ranked its top 3 of the 5 cars it compared; the other 2 are on the shortlist and were not ranked by the final review." },
      { label: "Offer", text: "The review graph chose 5% under the ask, $14,250 (example, not a seller quote); the profit at that offer is our math." },
      { label: "Graph steps", text: "The graph ran 23 steps." },
    ]);
    expect(lines.map((l) => l.label)).toEqual(["Decided by", "Ranking", "Offer"]);
  });
});

describe("Resale graph trail sentences", () => {
  it("keeps R_INTAKE and R_SEARCH as two different steps, not 'this came up 2 times'", () => {
    const intake = emptyServDecisionStep({
      step: "R_INTAKE",
      by: "SERV",
      status: "ran",
      output: "SERV graph R_INTAKE · resume run",
      modelId: "graph:gr_b2ea70eb782af1bd",
      runId: "cbf8b8f0-7ea8-400f-a106-c80e49603f09",
      graphName: "R_INTAKE",
    });
    const search = emptyServDecisionStep({
      step: "R_SEARCH",
      by: "SERV",
      status: "ran",
      output: "SERV graph R_SEARCH · resume run",
      modelId: "graph:gr_556b2ef1f00627a4",
      runId: "b2cff07a-bd3b-42ab-b3ec-95ffb5ddbc7b",
      graphName: "R_SEARCH",
    });
    const views = collapseRepeatedStepViews(journalStepViews([intake, search]));
    expect(views).toHaveLength(2);
    expect(views[0]!.sentences).toMatch(/took in the brief/i);
    expect(views[1]!.sentences).toMatch(/inventory searches/i);
    expect(views.map((v) => v.sentences).join(" ")).not.toMatch(/this came up 2 times/i);
  });
});
