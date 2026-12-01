import { describe, expect, it } from "vitest";
import { BASE_MODEL } from "./profiles";
import { modelSentForProvenance, servStepsFromJournalCalls } from "./graph-call-provenance";

describe("graph call provenance", () => {
  it("prefers the gr_ id over a stale plain-model journal label", () => {
    expect(
      modelSentForProvenance({ journalModel: BASE_MODEL, graphId: "gr_15476234cead6b0e" }),
    ).toBe("gr_15476234cead6b0e");
    expect(modelSentForProvenance({ journalModel: "graph:gr_62d48dce58f658cc" })).toBe("gr_62d48dce58f658cc");
  });

  it("records one serv_step per journaled call with run kind and retry", () => {
    const steps = servStepsFromJournalCalls([
      {
        kind: "serv",
        model: "graph:gr_2049dffb684a9d55",
        graphName: "F_INTAKE",
        graphId: "gr_2049dffb684a9d55",
        runId: "run_intake",
        responseId: "resp_1",
        callKind: "new",
        retried: false,
        step: "intake",
      },
      {
        kind: "serv",
        model: "graph:gr_62d48dce58f658cc",
        graphName: "F_SEARCH",
        graphId: "gr_62d48dce58f658cc",
        runId: "run_search",
        responseId: "resp_2",
        callKind: "resume",
        retried: true,
        step: "search",
      },
    ]);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.model).toBe("gr_2049dffb684a9d55");
    expect(steps[0]?.runId).toBe("run_intake");
    expect(steps[0]?.callKind).toBe("new");
    expect(steps[0]?.retried).toBe(false);
    expect(steps[1]?.model).toBe("gr_62d48dce58f658cc");
    expect(steps[1]?.callKind).toBe("resume");
    expect(steps[1]?.retried).toBe(true);
    expect(steps[1]?.why).toContain("retried once");
    expect(steps.every((step) => step.model !== BASE_MODEL)).toBe(true);
  });
});
