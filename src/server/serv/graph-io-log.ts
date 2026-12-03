/**
 * Bounded logs of what we send to a SERV graph and what it returns.
 * Field names and sizes only on the request; first ~2k of the raw reply, secrets redacted.
 * Values of shopper briefs, listings and tool arguments are not dumped.
 */
import { redactSecretsOnly } from "@/domain/redact-secrets";

export const GRAPH_REPLY_LOG_CHARS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fieldShape(value: unknown, depth = 0): string {
  if (value == null) return "null";
  if (typeof value === "string") return `string:${value.length}`;
  if (typeof value === "number" || typeof value === "boolean") return typeof value;
  if (Array.isArray(value)) {
    const inner = value.length && depth < 2 ? fieldShape(value[0], depth + 1) : "";
    return `array:${value.length}${inner ? `[${inner}]` : ""}`;
  }
  if (isRecord(value)) return depth < 2 ? `object{${Object.keys(value).slice(0, 24).join(",")}}` : "object";
  return typeof value;
}

/** Request field names and sizes from a task-style `instructions` JSON string. */
export function graphRequestShape(instructions: string | undefined): {
  task: string | null;
  requestChars: number | null;
  requestFields: string | null;
  replyFormatChars: number | null;
} {
  if (!instructions) {
    return { task: null, requestChars: null, requestFields: null, replyFormatChars: null };
  }
  let root: unknown;
  try {
    root = JSON.parse(instructions);
  } catch {
    return { task: null, requestChars: instructions.length, requestFields: "unparsed", replyFormatChars: null };
  }
  if (!isRecord(root)) {
    return { task: null, requestChars: instructions.length, requestFields: "non_object", replyFormatChars: null };
  }
  const task = typeof root.task === "string" ? root.task : null;
  const requestText = typeof root.request === "string" ? root.request : root.request != null ? JSON.stringify(root.request) : null;
  const reply = typeof root.reply_format === "string" ? root.reply_format : null;
  let fields: string | null = null;
  if (requestText) {
    try {
      const parsed = JSON.parse(requestText);
      if (isRecord(parsed)) {
        fields = Object.entries(parsed)
          .map(([key, value]) => `${key}:${fieldShape(value)}`)
          .join(",");
      } else {
        fields = fieldShape(parsed);
      }
    } catch {
      fields = "unparsed";
    }
  } else if (Object.keys(root).length) {
    fields = Object.keys(root).join(",");
  }
  return {
    task,
    requestChars: requestText?.length ?? null,
    requestFields: fields,
    replyFormatChars: reply?.length ?? null,
  };
}

export function clipGraphReply(text: string, max = GRAPH_REPLY_LOG_CHARS): string {
  const redacted = redactSecretsOnly(text);
  return redacted.length > max ? `${redacted.slice(0, max)}…[cut at ${max} characters]` : redacted;
}

export function toolCallLog(calls: ReadonlyArray<{ name: string; arguments?: string }>): string {
  if (!calls.length) return "none";
  return calls
    .map((call) => {
      let keys = "";
      if (typeof call.arguments === "string" && call.arguments.trim()) {
        try {
          const parsed = JSON.parse(call.arguments);
          if (isRecord(parsed)) keys = `{${Object.keys(parsed).join(",")}}:${call.arguments.length}`;
          else keys = `chars:${call.arguments.length}`;
        } catch {
          keys = `chars:${call.arguments.length}`;
        }
      }
      return keys ? `${call.name}${keys}` : call.name;
    })
    .join(",");
}

/** One line for every graph HTTP call, all modes. */
export function logGraphIo(input: {
  graphId: string;
  callKind: "new" | "resume";
  instructions?: string;
  tools?: ReadonlyArray<{ name: string }>;
  ok: boolean;
  httpStatus: number | null;
  durationMs: number;
  responseId?: string | null;
  error?: string | null;
  text?: string | null;
  calls?: ReadonlyArray<{ name: string; arguments?: string }>;
  /** The response's `usage` object as returned, and any cost it carried (see run-usage-ledger.ts). */
  usage?: Record<string, unknown> | null;
  cost?: number | null;
  /** Our product run id (run_…) this call is logged under; the platform's own run id is a different thing. */
  runTag?: string | null;
}): void {
  const shape = graphRequestShape(input.callKind === "new" ? input.instructions : undefined);
  const tools = (input.tools ?? []).map((tool) => tool.name).join(",") || "none";
  const reply = input.calls?.length
    ? `tools=${toolCallLog(input.calls)}`
    : input.text
      ? `text_chars=${input.text.length} text=${JSON.stringify(clipGraphReply(input.text))}`
      : input.error
        ? `error=${JSON.stringify(clipGraphReply(input.error, 400))}`
        : "empty";
  const usage = input.usage ? JSON.stringify(input.usage).slice(0, 600) : "none";
  console.info(
    `[serv_graph] io graphId=${input.graphId} call=${input.callKind} ok=${input.ok} httpStatus=${input.httpStatus ?? ""} durationMs=${input.durationMs} responseId=${input.responseId ?? ""} appRunId=${input.runTag ?? ""} usage=${usage} cost=${input.cost ?? "none"} task=${shape.task ?? ""} request_chars=${shape.requestChars ?? ""} fields=${shape.requestFields ?? ""} reply_format_chars=${shape.replyFormatChars ?? ""} offered_tools=${tools} ${reply}`,
  );
}
