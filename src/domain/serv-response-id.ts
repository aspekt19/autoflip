/**
 * Provider response ids vs locally generated call tracking ids.
 * Never display a client UUID (or chatcmpl-<uuid>) as an OpenSERV response id.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bare UUID — our Radar callId shape (crypto.randomUUID). */
export function isLocalCallUuid(id: string): boolean {
  return UUID_RE.test(id.trim());
}

/**
 * OpenSERV sometimes returns chatcmpl-<uuid> on error bodies; real completion
 * ids look like chatcmpl-EhAee… (recorded shape from eval/results/serv-proof-trace.json;
 * no UUID dashes). Treat UUID-shaped ids as not displayable provider response ids.
 */
export function isSyntheticChatCmplId(id: string): boolean {
  const trimmed = id.trim();
  if (/^chatcmpl-/i.test(trimmed)) {
    const rest = trimmed.slice("chatcmpl-".length);
    if (isLocalCallUuid(rest)) return true;
  }
  return false;
}

/** Unit-test mock ids — never a live OpenSERV completion. */
export function isSyntheticTestId(id: string): boolean {
  return /^synthetic-test-/i.test(id.trim());
}

/** True when this string must never be shown as a provider response id. */
export function isNonProviderResponseId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed) return true;
  if (isLocalCallUuid(trimmed)) return true;
  if (isSyntheticChatCmplId(trimmed)) return true;
  if (isSyntheticTestId(trimmed)) return true;
  return false;
}

/**
 * Normalize a raw openserv.id for user-facing trails/journals.
 * Returns null when missing or locally/synthetically shaped.
 */
export function providerResponseId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isNonProviderResponseId(trimmed)) return null;
  return trimmed;
}

/**
 * Response id for display/storage from a SERV call.
 * A failed completion can still carry a real provider id (empty answer,
 * finish_reason length). Keep that id. Synthetic and local ids are still dropped.
 */
export function providerResponseIdFromCall(input: {
  ok: boolean;
  id?: string | null;
}): string | null {
  void input.ok;
  return providerResponseId(input.id);
}

/**
 * Graph run ids come from the OpenServ `x-openserv-request-id` header and are
 * often bare UUIDs. Those are real provider ids, unlike Radar's local callId
 * (also a UUID) which must never be shown as an OpenServ response id.
 * Keep UUIDs here; still drop synthetic-test and chatcmpl-<uuid> shapes.
 */
export function providerGraphRunId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isSyntheticChatCmplId(trimmed)) return null;
  if (isSyntheticTestId(trimmed)) return null;
  return trimmed;
}

/** True when this model/step is a SERV graph run (run ids may be UUIDs). */
export function isGraphDecideProfile(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string") return false;
  return /^(?:find|resale)_graph_decide$/i.test(modelId.trim());
}

export function isGraphModelId(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string") return false;
  const id = modelId.trim();
  return /(?:^|\b)graph:/i.test(id) || /^graph$/i.test(id) || /^find_graph_/i.test(id) || isGraphDecideProfile(id) || /^[A-Z]_[A-Z0-9]+$/i.test(id);
}

/**
 * Display/storage helper: keep UUID graph run ids when the model is a graph,
 * otherwise use the regular provider-response-id filter.
 */
export function journalProviderRunId(
  raw: string | null | undefined,
  modelId?: string | null,
): string | null {
  return isGraphModelId(modelId) ? providerGraphRunId(raw) : providerResponseId(raw);
}

/** "graph:gr_28beee6b8bffe5a9" → "gr_28beee6b8bffe5a9". Null when the model is not a graph. */
export function graphIdFromModel(modelId: string | null | undefined): string | null {
  if (typeof modelId !== "string") return null;
  const id = modelId.trim().replace(/^graph:/i, "");
  return /^gr_[a-z0-9]+$/i.test(id) ? id : null;
}

/**
 * One line naming the model and the provider id behind a step. A graph step shows two different ids,
 * each with its own label: the graph (gr_…, the same for every run) and this run (the response/run id).
 */
export function graphNameLabel(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return /^[A-Z]_[A-Z0-9]+$/i.test(trimmed) ? trimmed.toUpperCase() : null;
}

export function journalModelRunText(
  modelId: string | null | undefined,
  rawId: string | null | undefined,
  graphName?: string | null,
  responseId?: string | null,
): string {
  const name = graphNameLabel(graphName) ?? graphNameLabel(modelId);
  const graphId = graphIdFromModel(modelId);
  const runId = isGraphModelId(modelId) || name || graphId ? providerGraphRunId(rawId) : journalProviderRunId(rawId, modelId);
  const resp = providerGraphRunId(responseId);
  const idBits: string[] = [];
  if (runId && resp && runId !== resp) {
    idBits.push(`run id ${runId}`, `response ${resp}`);
  } else if (resp) {
    idBits.push(`response ${resp}`);
  } else if (runId) {
    idBits.push(runId.startsWith("resp_") ? `response ${runId}` : `run id ${runId}`);
  } else if (graphId || name || isGraphModelId(modelId)) {
    idBits.push("no run id");
  } else {
    idBits.push("no response id");
  }
  const who = name
    ? name + (graphId ? ` · Graph id ${graphId}` : "")
    : graphId
      ? `Graph id ${graphId}`
      : buyerFacingModelLabel(modelId);
  return `${who} · ${idBits.join(" · ")}`;
}

/** Hide provider-internal model ids (gpt-6.1-sol, gpt-6-luna, …) from buyer-facing details. */
export function buyerFacingModelLabel(modelId: string | null | undefined): string {
  if (typeof modelId !== "string" || !modelId.trim()) return "Model not recorded";
  const id = modelId.trim();
  if (graphIdFromModel(id)) return `Graph id ${graphIdFromModel(id)}`;
  if (isGraphDecideProfile(id)) return "The review graph";
  if (
    /^(gpt-|o[1-9]|claude-|gemini-|grok-|llama)/i.test(id) ||
    /(?:^|-)(sol|luna|kronos|multipath)(?:-|$)/i.test(id)
  ) {
    return "SERV";
  }
  return `Model ${id}`;
}
