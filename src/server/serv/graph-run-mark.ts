/** Stamp a loop graph puts on its function_call items (see graph-loop-adapter.ts). */
export const GRAPH_RUN_MARK = "graph_run";
/** The tool name a graph emitted when it was mapped to a declared tool name (kept for the journal). */
export const GRAPH_TOOL_NAME_MARK = "graph_tool_name";

const MARKS = [GRAPH_RUN_MARK, GRAPH_TOOL_NAME_MARK] as const;

/** Remove graph stamps before a Responses body goes to a plain (non-graph) endpoint. */
export function stripGraphRunMarks(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (!MARKS.some((mark) => mark in item)) return item;
    const rest = { ...(item as Record<string, unknown>) };
    for (const mark of MARKS) delete rest[mark];
    return rest;
  });
}
