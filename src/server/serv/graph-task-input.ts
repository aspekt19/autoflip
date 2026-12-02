/**
 * Run input of the task-style graphs (F_INTAKE, F_SHORTLIST, R_INTAKE, R_SCREEN, D_TRIAGE, D_ALERT, C_CHECK).
 *
 * Every task-style graph is generated with the same three-field input so the builder never depends on what the
 * generator names things: `task` (which job this run does), `request` (the facts our software gathered, as JSON
 * text) and `reply_format` (the exact reply our validators accept, always as JSON text so both pass-through and JSON.parse graph scripts accept it). All three are strings. When the console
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

/**
 * SERV graph scripts differ: some pass `reply_format` through as text (v1), and
 * some do `JSON.parse(input.reply_format)` (v2). Plain English therefore 502s
 * the parse scripts ("unexpected token: 'One'"). This helper always returns
 * JSON text. Already-valid JSON is left as-is (idempotent). English is wrapped
 * as `{"format":"<the same instructions>","shape":<example if one is in the text>}`.
 */
export function encodeGraphReplyFormat(instructions: string): string {
  const text = instructions.trim();
  if (!text) return JSON.stringify({ format: "" });
  try {
    JSON.parse(text);
    return text;
  } catch {
    /* wrap English or mixed text */
  }
  const shape = firstJsonValueInText(text);
  return JSON.stringify(shape !== undefined ? { format: instructions, shape } : { format: instructions });
}

/** The English instructions inside an encoded reply_format, for validators and tests. */
export function decodeGraphReplyFormat(encoded: string): string {
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const format = (parsed as { format?: unknown }).format;
      if (typeof format === "string") return format;
    }
  } catch {
    /* raw text */
  }
  return encoded;
}

function firstJsonValueInText(text: string): unknown | undefined {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const slice = sliceBalancedJsonText(text, i);
    if (!slice) continue;
    try {
      return JSON.parse(slice);
    } catch {
      /* keep scanning */
    }
  }
  return undefined;
}

function sliceBalancedJsonText(src: string, start: number): string | null {
  const open = src[start];
  if (open !== "{" && open !== "[") return null;
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const last = stack.pop();
      if ((ch === "}" && last !== "{") || (ch === "]" && last !== "[")) return null;
      if (stack.length === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

export function buildTaskGraphInput(input: { task: string; request: string; replyFormat: string }): TaskGraphInput {
  const request =
    input.request.length > TASK_GRAPH_REQUEST_MAX_CHARS
      ? `${input.request.slice(0, TASK_GRAPH_REQUEST_MAX_CHARS)}\n[cut: the request was longer than ${TASK_GRAPH_REQUEST_MAX_CHARS} characters]`
      : input.request;
  return { task: input.task, request, reply_format: encodeGraphReplyFormat(input.replyFormat) };
}

/** Errors when a value is not a valid task-style input (checked before every call; an invalid input is never sent). */
export function validateTaskGraphInput(value: unknown): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["input must be an object"];
  const row = value as Record<string, unknown>;
  for (const key of ["task", "request", "reply_format"] as const) {
    if (typeof row[key] !== "string" || !(row[key] as string).trim()) errors.push(`${key} must be a non-empty string`);
  }
  if (typeof row.reply_format === "string" && row.reply_format.trim()) {
    try {
      JSON.parse(row.reply_format);
    } catch {
      errors.push("reply_format must be JSON.parse-able");
    }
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
