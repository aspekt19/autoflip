/** Stamp a loop graph puts on its function_call items (see graph-loop-adapter.ts). */
export const GRAPH_RUN_MARK = "graph_run";

/** Remove graph stamps before a Responses body goes to a plain (non-graph) endpoint. */
export function stripGraphRunMarks(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || !(GRAPH_RUN_MARK in item)) return item;
    const { [GRAPH_RUN_MARK]: _drop, ...rest } = item as Record<string, unknown>;
    return rest;
  });
}
