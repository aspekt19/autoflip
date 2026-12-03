/** One graph HTTP call's usage, read from the response body and headers exactly as returned. */
import type { ServCallUsage } from "@/domain/run-usage";
import { extractAgentServCallUsage } from "@/server/serv/response-failure";

const COST_NAME = /^(cost|cost_usd|total_cost|credits|credits_used|total_credits|credit_cost)$/;
const HEADER_NAME = /cost|credit|usage|billing/i;

function costIn(record: Record<string, unknown> | null, prefix: string): { value: number; field: string } | null {
  if (!record) return null;
  for (const [key, value] of Object.entries(record)) {
    if (!COST_NAME.test(key)) continue;
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (Number.isFinite(n)) return { value: n, field: `${prefix}${key}` };
  }
  return null;
}

/** One graph HTTP call, from the response body and headers exactly as returned. */
export function serviceCallUsage(input: {
  payload: unknown;
  usage: Record<string, unknown> | null;
  headers?: { forEach?: (cb: (value: string, key: string) => void) => void } | null;
  responseId: string | null;
  graphRunId: string | null;
  graphId: string;
  callKind: "new" | "resume";
  httpStatus: number | null;
  durationMs: number;
}): ServCallUsage {
  const body = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload) ? (input.payload as Record<string, unknown>) : null;
  const extracted = extractAgentServCallUsage(input.payload);
  const found = costIn(input.usage, "usage.") ?? costIn(body, "");
  const headers: Record<string, string> = {};
  input.headers?.forEach?.((value, key) => {
    if (HEADER_NAME.test(key)) headers[key] = value;
  });
  return {
    responseId: input.responseId,
    graphRunId: input.graphRunId,
    graphId: input.graphId,
    callKind: input.callKind,
    httpStatus: input.httpStatus,
    durationMs: input.durationMs,
    usage: input.usage,
    tokens: extracted
      ? {
          input: extracted.input_tokens,
          output: extracted.output_tokens,
          total: extracted.total_tokens,
          reasoning: extracted.reasoning_tokens,
          cached: extracted.cached_tokens,
        }
      : null,
    cost: found?.value ?? null,
    costField: found?.field ?? null,
    headers: Object.keys(headers).length ? headers : null,
  };
}
