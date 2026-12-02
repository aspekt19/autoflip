/**
 * Provenance for one SERV HTTP call on a graph (or a leftover plain call).
 * The response and logs must record the model that was actually sent, the graph run and
 * response ids, whether the call was a new run or a resume, and whether the unbilled-502 retry fired.
 */
import type { AgentTrailStep } from "@/domain/agent-verdict-schema";

export type GraphCallKind = "new" | "resume";

export type GraphCallProvenance = {
  graphName?: string | null;
  graphId?: string | null;
  runId?: string | null;
  responseId?: string | null;
  /** Model actually sent on the wire (`gr_…` when a graph ran). */
  model?: string | null;
  callKind?: GraphCallKind | null;
  retried?: boolean;
  httpStatus?: number | null;
  durationMs?: number | null;
};

/** The model id that was sent: a `gr_` id when a graph ran, otherwise the journaled model. */
export function modelSentForProvenance(input: {
  journalModel?: string | null;
  graphId?: string | null;
}): string | null {
  const graphId = input.graphId?.trim() || "";
  if (graphId.startsWith("gr_")) return graphId;
  const model = input.journalModel?.trim() || "";
  if (model.startsWith("graph:")) {
    const id = model.slice("graph:".length).trim();
    return id || null;
  }
  return model || null;
}

export type JournalServProvenance = {
  kind?: string;
  model?: string | null;
  responseId?: string | null;
  graphName?: string | null;
  graphId?: string | null;
  runId?: string | null;
  callKind?: GraphCallKind | null;
  retried?: boolean;
  step?: string | null;
};

/** One trail step per journaled SERV call, with the real model and run metadata. */
export function servStepsFromJournalCalls(
  journal: readonly JournalServProvenance[],
): AgentTrailStep[] {
  const steps: AgentTrailStep[] = [];
  for (const entry of journal) {
    if (entry.kind && entry.kind !== "serv") continue;
    const model = modelSentForProvenance({ journalModel: entry.model, graphId: entry.graphId });
    const callKind = entry.callKind ?? null;
    const retried = entry.retried === true;
    const graphName = entry.graphName?.trim() || null;
    const decided = graphName ? `SERV graph ${graphName}` : "SERV call";
    const whyParts = [
      callKind ? `${callKind} run` : null,
      retried ? "retried once after an unbilled 502" : null,
      entry.step ? `step=${entry.step}` : null,
    ].filter((part): part is string => Boolean(part));
    steps.push({
      decided,
      why: whyParts.join("; ") || "SERV call recorded.",
      changed: null,
      model,
      responseId: entry.responseId ?? null,
      runId: entry.runId ?? null,
      callKind,
      retried,
      notes: [
        ...(graphName ? [{ label: "graph", text: graphName }] : []),
        ...(entry.runId ? [{ label: "runId", text: entry.runId }] : []),
        ...(callKind ? [{ label: "call", text: callKind }] : []),
        { label: "retry", text: retried ? "yes" : "no" },
      ],
    });
  }
  return steps;
}

/** Safe one-line log: graph ids and run ids only, never a key or payload. */
export function logGraphCallProvenance(input: GraphCallProvenance & { product?: string | null }): void {
  const model = modelSentForProvenance({ journalModel: input.model, graphId: input.graphId });
  console.info(
    `[serv_graph] product=${input.product ?? ""} graph=${input.graphName ?? ""} model=${model ?? ""} runId=${input.runId ?? ""} responseId=${input.responseId ?? ""} call=${input.callKind ?? ""} retried=${input.retried === true} httpStatus=${input.httpStatus ?? ""} durationMs=${input.durationMs ?? ""}`,
  );
}
