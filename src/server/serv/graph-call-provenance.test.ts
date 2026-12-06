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
    expect(steps[1]?.why).not.toMatch(/retried|502|new run|resume/i);
    expect(steps[1]?.notes).toContainEqual({ label: "retry", text: "yes" });
    expect(steps.every((step) => step.model !== BASE_MODEL)).toBe(true);
    expect(steps[0]?.decided).toBe("SERV graph F_INTAKE");
    expect(steps.every((step) => !/step=/.test(step.why ?? ""))).toBe(true);
  });

  it("groups a new run and its resumes into one trail row with the graph name and response id", () => {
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
        model: "graph:gr_2049dffb684a9d55",
        graphName: "F_INTAKE",
        graphId: "gr_2049dffb684a9d55",
        runId: "run_intake",
        responseId: "resp_2",
        callKind: "resume",
        retried: false,
        step: "intake",
      },
      {
        kind: "serv",
        model: "graph:gr_9c24e932adcc4789",
        graphName: "F_SHORTLIST",
        graphId: "gr_9c24e932adcc4789",
        runId: "run_screen",
        responseId: "resp_3",
        callKind: "new",
        retried: false,
        step: "select",
      },
    ]);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.decided).toBe("SERV graph F_INTAKE");
    expect(steps[0]?.why).toMatch(/took in the brief/i);
    expect(steps[0]?.why).not.toMatch(/calls|;/);
    expect(steps[0]?.notes).toContainEqual({ label: "calls", text: "2" });
    expect(steps[0]?.why).not.toMatch(/step=/);
    expect(steps[0]?.responseId).toBe("resp_2");
    expect(steps[0]?.runId).toBe("run_intake");
    expect(steps[1]?.decided).toBe("SERV graph F_SHORTLIST");
    expect(steps[1]?.why).toMatch(/screened the eligible cars/i);
    expect(steps[1]?.why).not.toMatch(/step=select/);
    expect(steps[1]?.responseId).toBe("resp_3");
  });
});
