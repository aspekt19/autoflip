import { describe, expect, it } from "vitest";
import { BASE_MODEL } from "@/server/serv";
import {
  assertServStepProof,
  buildDecisionProofRecord,
  DECISION_PROOF_SCHEMA,
  digestDecisionInputs,
  formatDecisionRecordLine,
  isDecisionProofRecord,
  NEED_PARSE_RUBRIC_ID,
  VERDICT_RUBRIC_ID,
} from "./decision-proof-record";
import { formatDecisionRecordConsumerLine } from "./decision-proof-view";

describe("decision proof record", () => {
  // Provenance: recorded id from eval/results/latest.json.
  it("builds an ok record with digest, rubric, and SERV response id", () => {
    const record = buildDecisionProofRecord({
      purpose: "verdict_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "ok",
      responseId: "chatcmpl-EhAbWoRGDxTDAPz8Lvx93kv1cfycl",
      model: BASE_MODEL,
      inputs: { fairValueUsd: 17_000, priceUsd: 14_900 },
      verdict: "negotiate",
      clamp: {
        servChoice: "negotiate",
        finalAction: "negotiate",
        overridden: false,
        overrideReasons: [],
      },
    });
    expect(record.schemaVersion).toBe(DECISION_PROOF_SCHEMA);
    expect(record.rubricId).toBe(VERDICT_RUBRIC_ID);
    expect(record.servResponseId).toBe("chatcmpl-EhAbWoRGDxTDAPz8Lvx93kv1cfycl");
    expect(record.inputsDigest).toBe(digestDecisionInputs({ fairValueUsd: 17_000, priceUsd: 14_900 }));
    expect(record.clampResult?.finalAction).toBe("negotiate");
    expect(isDecisionProofRecord(record)).toBe(true);
    expect(assertServStepProof([record], "verdict_decide").verdict).toBe("negotiate");
    expect(formatDecisionRecordLine(record)).toMatch(/response chatcmpl-EhAbWoRGDxTDAPz8Lvx93kv1cfycl/);
    expect(formatDecisionRecordConsumerLine(record)).toMatch(/first review/i);
    expect(formatDecisionRecordConsumerLine(record)).not.toMatch(/chatcmpl|gpt-5|need_guard|verdict_decide/);
  });

  it("maps error/skip aliases and never keeps an invented verdict", () => {
    const errored = buildDecisionProofRecord({
      purpose: "verdict_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "error",
      responseId: "chatcmpl-EhAbWoRGDxTDAPz8Lvx93kv1cfycl",
      inputs: { vin: "x" },
      verdict: "buy",
      detail: "SERV HTTP 503",
    });
    expect(errored.status).toBe("failed");
    expect(errored.verdict).toBeNull();
    // Keep the real provider id on failed proofs for audit — never invent a pass verdict.
    expect(errored.servResponseId).toBe("chatcmpl-EhAbWoRGDxTDAPz8Lvx93kv1cfycl");
    expect(errored.reason).toMatch(/503/);
    expect(formatDecisionRecordLine(errored)).toMatch(/failed · SERV HTTP 503/);

    const skipped = buildDecisionProofRecord({
      purpose: "need_extract",
      rubricId: NEED_PARSE_RUBRIC_ID,
      status: "skipped_no_evidence",
      inputs: { reason: "empty note" },
      verdict: "pass",
      detail: "No verified free-text need to parse.",
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.verdict).toBeNull();
    expect(() => assertServStepProof([skipped], "need_extract")).not.toThrow();
  });

  it("rejects a tidy ok record that lacks a SERV response id", () => {
    const record = buildDecisionProofRecord({
      purpose: "verdict_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "ok",
      responseId: null,
      inputs: { a: 1 },
      verdict: "negotiate",
    });
    expect(() => assertServStepProof([record], "verdict_decide")).toThrow(/response id/);
  });
});

describe("formatDecisionRecordLine graph ids", () => {
  it("labels the graph id and the run id, and does not repeat the run as a response", () => {
    const runId = "a5c7d2ef-867b-418e-b8d1-e854e90f04be";
    const record = buildDecisionProofRecord({
      purpose: "find_graph_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "ok",
      responseId: runId,
      model: "graph:gr_28beee6b8bffe5a9",
      inputs: { vin: "x" },
      verdict: "needs_inspection",
      graph: { graphId: "gr_28beee6b8bffe5a9", runId, steps: null },
    });
    const line = formatDecisionRecordLine(record);
    expect(line).toContain(`graph id gr_28beee6b8bffe5a9 · run id ${runId}`);
    expect(line).not.toMatch(/\bresponse\b/);
    expect(line).not.toMatch(/graph run id gr_/i);
  });

  it("labels a bare graph id reported as the model as the graph, and the response id as the run", () => {
    const record = buildDecisionProofRecord({
      purpose: "verdict_decide",
      rubricId: VERDICT_RUBRIC_ID,
      status: "ok",
      responseId: "resp_241bb5b7-f8c8-427e-9156-1f221c05dee4",
      model: "gr_04fd5449b5e84951",
      inputs: { vin: "x" },
      verdict: "pass",
    });
    const line = formatDecisionRecordLine(record);
    expect(line).toContain("graph id gr_04fd5449b5e84951");
    expect(line).toContain("run id resp_241bb5b7-f8c8-427e-9156-1f221c05dee4");
    expect(line).not.toMatch(/run id gr_/);
  });

  it("does not call an intentional skipped radar_guard row a failed step", () => {
    const record = buildDecisionProofRecord({
      purpose: "radar_guard",
      rubricId: VERDICT_RUBRIC_ID,
      status: "skipped",
      inputs: { searchCount: 1 },
      detail: "No separate radar_guard call.",
    });
    expect(formatDecisionRecordConsumerLine(record)).toMatch(/No separate watch safety-check graph ran/i);
    expect(formatDecisionRecordConsumerLine(record)).not.toMatch(/did not finish/i);
  });
});
