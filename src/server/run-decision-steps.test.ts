import { describe, expect, it } from "vitest";
import fixture from "@/server/resale-agent/fixtures/live-flip-round7-kona.json";
import { applyObservation, createRun } from "@/domain/run";
import { proofsFromServSteps } from "@/server/run-sync";
import { sealDeliveredRunSafely } from "@/server/seal-decision-audit";
import { loadDecisionAuditTrail } from "@/io/decision-audit-store";
import { verifyDecisionAuditTrail } from "@/domain/decision-audit-chain";
import { MemoryKv } from "@/io/kv";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";

const verdict = fixture.agentVerdict as unknown as AgentVerdict;
const journal = fixture.journal as unknown as ResaleDecisionJournal;

describe("delivered run keeps its SERV decision steps (round 7 Flip)", () => {
  it("records the search loop as the comparison and the review graph as the choice, with response ids", () => {
    const proofs = proofsFromServSteps(verdict.serv_steps);
    const run = applyObservation(
      createRun({ ownerId: "u", kind: "resale", inputs: { note: "n", clarifications: [], mode: "flip", vin: null, formEdits: null } }),
      { proofs, queryCount: 1, verdict: verdict.verdict, confidence: verdict.confidence, terminal: true },
    );
    const byStep = new Map(run.steps.map((step) => [step.step, step]));
    expect(byStep.get("compare_cars")?.responseId).toBe(verdict.serv_steps[0]!.responseId);
    expect(byStep.get("choose_car")?.responseId).toBe("2f4cb26e-6b61-44c5-b9ce-5781aa6324c2");
    expect(byStep.get("choose_car")?.model).toBe("graph:gr_7eb13474261635a5");
  });

  it("without a graph step the search loop made the choice", () => {
    const proofs = proofsFromServSteps([verdict.serv_steps[0]!]);
    expect(proofs.map((p) => p.purpose)).toEqual(["verdict_decide"]);
  });

  it("seals the run so /verify?id=<runId> finds a saved decision", async () => {
    const kv = new MemoryKv();
    const ok = await sealDeliveredRunSafely({
      kv,
      runId: fixture.runId,
      runPayload: { runId: fixture.runId, pick: verdict.pick ?? null, verdict: verdict.verdict },
      agentVerdict: verdict,
      resaleJournal: journal,
    });
    expect(ok).toBe(true);
    const trail = await loadDecisionAuditTrail(fixture.runId, kv);
    expect(trail).not.toBeNull();
    expect(verifyDecisionAuditTrail(trail!).ok).toBe(true);
    expect(trail!.links.length).toBeGreaterThan(0);
  });

  it("a store error never fails the delivery", async () => {
    const broken = new MemoryKv();
    broken.set = async () => {
      throw new Error("kv down");
    };
    await expect(
      sealDeliveredRunSafely({ kv: broken, runId: "run_x", runPayload: {}, agentVerdict: verdict }),
    ).resolves.toBe(false);
  });
});
