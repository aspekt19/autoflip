/**
 * A first tools-mode turn can come back without a function call: SERV's content filter sometimes refuses a benign
 * message ("I can't share that.", status incomplete, reason content_filter), or the model answers in plain text.
 * Neither may end the chat. The loop retries, then turns a real text answer into a normal chat message, and
 * otherwise tells the shopper in plain English to send the message again. Raw internals are never shown.
 */

/** Plain-English message for a first turn that produced nothing usable. Nothing was charged at this point. */
export const FIRST_TURN_RETRY_MESSAGE =
  "I couldn't start on that just now, and nothing was charged. Please send your message again, or reword it a little.";

/** Retries after an empty first turn: the 2nd and later ask SERV to answer with a tool call. */
export const FIRST_TURN_MAX_RETRIES = 2;

export type NoToolReply = {
  /** Assistant text, when the model answered in plain words (never a refusal from the filter). */
  text: string | null;
  contentFiltered: boolean;
};

const REFUSAL = /^\s*(i can['’]?t (share|help with|assist with) that|i['’]?m (sorry|unable)|sorry, i can['’]?t)/i;

export function noToolReplyOf(payload: unknown): NoToolReply {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const details = p.incomplete_details && typeof p.incomplete_details === "object" ? (p.incomplete_details as Record<string, unknown>) : {};
  const contentFiltered = details.reason === "content_filter";
  const parts: string[] = [];
  if (Array.isArray(p.output)) {
    for (const item of p.output) {
      if (!item || typeof item !== "object") continue;
      const row = item as { type?: unknown; content?: unknown };
      if (row.type !== "message" || !Array.isArray(row.content)) continue;
      for (const c of row.content) {
        const t = c && typeof c === "object" ? (c as { text?: unknown }).text : null;
        if (typeof t === "string" && t.trim()) parts.push(t.trim());
      }
    }
  }
  const text = parts.join("\n").trim();
  if (!text || contentFiltered || REFUSAL.test(text)) return { text: null, contentFiltered };
  return { text: text.slice(0, 1200), contentFiltered };
}
