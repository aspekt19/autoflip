/**
 * Deal Radar's flip decisions run on D_ALERT, a task-style graph that also writes the personal-watch verdicts.
 * The v3/v4 decide input our builders produce (slots car_1…car_5) travels inside `request`, with task
 * `radar_flip_decide`; the reply format is the v4 lines the existing reader parses.
 */
import { buildTaskGraphInput } from "./graph-task-input";
import { runServGraph } from "./graph";
import { GRAPH_OFFER_OPTION_IDS } from "@/domain/decide-graph-v4";

export const RADAR_FLIP_DECIDE_TASK = "radar_flip_decide";

export const V4_DECIDE_REPLY_FORMAT = [
  'Plain lines, in this order: "Pick: <slot>", "Action: buy|negotiate|inspect_first|pass", "Confidence: high|medium|low",',
  '"Review: kept|revised — <few words>", "Second: <slot> — <reason>" or "Second: none", "Third: <slot> — <reason>" or "Third: none",',
  `"Offer: <one of ${GRAPH_OFFER_OPTION_IDS.join(", ")}, or none> — <reason>", then one or two sentences on the pick, then "Evidence: <ids>".`,
].join(" ");

/** Wrap a graph runner so the decide input goes to a task-style graph. */
export function wrapDecideRunnerAsTask(task: string, base: typeof runServGraph = runServGraph): typeof runServGraph {
  return (input) =>
    base({
      ...input,
      instructions: JSON.stringify(
        buildTaskGraphInput({ task, request: input.instructions, replyFormat: V4_DECIDE_REPLY_FORMAT }),
      ),
    });
}
