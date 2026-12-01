/**
 * Run input of the task-style graphs (F_INTAKE, F_SHORTLIST, R_INTAKE, R_SCREEN, D_TRIAGE, D_ALERT, C_CHECK).
 *
 * Every task-style graph is generated with the same three-field input so the builder never depends on what the
 * generator names things: `task` (which job this run does), `request` (the facts our software gathered, as JSON
 * text) and `reply_format` (the exact reply our validators accept). All three are strings. When the console
 * generates a different schema, adapt `buildTaskGraphInput` only; every caller goes through it.
 */
import { profile, type ProfileId } from "./profiles";

export type TaskGraphInput = {
  task: string;
  request: string;
  reply_format: string;
};

/** Most characters of `request` one run may carry (the console accepts 1M-token models; this keeps cost bounded). */
export const TASK_GRAPH_REQUEST_MAX_CHARS = 400_000;

export function buildTaskGraphInput(input: { task: string; request: string; replyFormat: string }): TaskGraphInput {
  const request =
    input.request.length > TASK_GRAPH_REQUEST_MAX_CHARS
      ? `${input.request.slice(0, TASK_GRAPH_REQUEST_MAX_CHARS)}\n[cut: the request was longer than ${TASK_GRAPH_REQUEST_MAX_CHARS} characters]`
      : input.request;
  return { task: input.task, request, reply_format: input.replyFormat };
}

/** Errors when a value is not a valid task-style input (checked before every call; an invalid input is never sent). */
export function validateTaskGraphInput(value: unknown): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["input must be an object"];
  const row = value as Record<string, unknown>;
  for (const key of ["task", "request", "reply_format"] as const) {
    if (typeof row[key] !== "string" || !(row[key] as string).trim()) errors.push(`${key} must be a non-empty string`);
  }
  const extra = Object.keys(row).filter((key) => !["task", "request", "reply_format"].includes(key));
  if (extra.length) errors.push(`unexpected fields: ${extra.join(", ")}`);
  return errors;
}

/**
 * The reply format for a single-call profile: its JSON schema when it has one (the graph's last step must return
 * JSON that the profile's existing validator accepts), else plain text.
 */
export function profileReplyFormat(id: ProfileId, override?: { name: string; schema: Record<string, unknown> } | null): string {
  const schema = override ?? profile(id).jsonSchema ?? null;
  if (!schema) return "Plain text, as short as the task allows.";
  return `One JSON object named ${schema.name} matching this JSON Schema, with no text around it: ${JSON.stringify(schema.schema)}`;
}
