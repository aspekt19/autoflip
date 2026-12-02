/**
 * Provenance for one SERV HTTP call on a graph (or a leftover plain call).
 * The response and logs must record the model that was actually sent, the graph run and
 * response ids, whether the call was a new run or a resume, and whether the unbilled-502 retry fired.
 */
import type { AgentTrailStep } from "@/domain/agent-verdict-schema";
import { graphTrailSentence } from "@/server/serv/mode-graph-chain";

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

/**
 * One trail row per graph run (a new call plus its resumes), with the graph name,
 * id and last response id. Does not expose raw "step=select" loop labels.
 */
export function servStepsFromJournalCalls(
  journal: readonly JournalServProvenance[],
): AgentTrailStep[] {
  type Group = {
    graphName: string | null;
    graphId: string | null;
    runId: string | null;
    entries: JournalServProvenance[];
  };
  const groups: Group[] = [];
  for (const entry of journal) {
    if (entry.kind && entry.kind !== "serv") continue;
    const graphName = entry.graphName?.trim() || null;
    const graphId = entry.graphId?.trim() || null;
    const runId = entry.runId ?? null;
    const last = groups[groups.length - 1];
    const sameRun =
      last != null &&
      last.graphName === graphName &&
      last.graphId === graphId &&
      (runId != null && last.runId != null ? last.runId === runId : last.entries[0] === entry);
    const same =
      last != null &&
      last.graphName != null &&
      last.graphName === graphName &&
      last.graphId === graphId &&
      (runId == null || last.runId == null || last.runId === runId);
    if (same) {
      last.entries.push(entry);
      if (runId && !last.runId) last.runId = runId;
    } else {
      groups.push({ graphName, graphId, runId, entries: [entry] });
    }
  }
  return groups.map((group) => {
    const last = group.entries[group.entries.length - 1]!;
    const first = group.entries[0]!;
    const retried = group.entries.some((row) => row.retried === true);
    const model = modelSentForProvenance({ journalModel: last.model, graphId: last.graphId ?? group.graphId });
    const callKind = group.entries.length === 1 ? (first.callKind ?? null) : null;
    const sentence = graphTrailSentence(group.graphName);
    const whyParts = [
      sentence,
      group.entries.length > 1 ? `${group.entries.length} calls` : (first.callKind ? `${first.callKind} run` : null),
      retried ? "retried once after an unbilled 502" : null,
    ].filter((part): part is string => Boolean(part));
    return {
      decided: group.graphName ? `SERV graph ${group.graphName}` : "SERV call",
      why: whyParts.join("; ") || "SERV call recorded.",
      changed: null,
      model,
      responseId: last.responseId ?? null,
      runId: last.runId ?? group.runId,
      callKind,
      retried,
      notes: [
        ...(group.graphName ? [{ label: "graph", text: group.graphName }] : []),
        ...((last.runId ?? group.runId) ? [{ label: "runId", text: last.runId ?? group.runId! }] : []),
        ...(group.graphId ? [{ label: "graphId", text: group.graphId }] : []),
        ...(last.responseId ? [{ label: "responseId", text: last.responseId }] : []),
        ...(callKind ? [{ label: "call", text: callKind }] : []),
        { label: "retry", text: retried ? "yes" : "no" },
      ],
    };
  });
}

/** Safe one-line log: graph ids and run ids only, never a key or payload. */
export function logGraphCallProvenance(input: GraphCallProvenance & { product?: string | null }): void {
  const model = modelSentForProvenance({ journalModel: input.model, graphId: input.graphId });
  console.info(
    `[serv_graph] product=${input.product ?? ""} graph=${input.graphName ?? ""} model=${model ?? ""} runId=${input.runId ?? ""} responseId=${input.responseId ?? ""} call=${input.callKind ?? ""} retried=${input.retried === true} httpStatus=${input.httpStatus ?? ""} durationMs=${input.durationMs ?? ""}`,
  );
}
