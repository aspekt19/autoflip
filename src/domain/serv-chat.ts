/**
 * Shared SERV chat intake types for Find and Resale.
 * Code does not parse shopper messages into fields — SERV asks and decides.
 */

export type ServChatRole = "user" | "assistant" | "progress";

export type ServChatMessage = {
  role: ServChatRole;
  content: string;
  at?: string;
};

export type ServChatTurnStatus = "ask" | "progress" | "continue" | "done" | "error";

/** Flatten chat for the agent note / journal transcript. */
export function formatServChatTranscript(messages: readonly ServChatMessage[]): string {
  const lines: string[] = [];
  for (const row of messages) {
    const text = typeof row.content === "string" ? row.content.trim() : "";
    if (!text) continue;
    if (row.role === "progress") {
      lines.push(`[progress] ${text}`);
      continue;
    }
    const who = row.role === "user" ? "Shopper" : "SERV";
    lines.push(`${who}: ${text}`);
  }
  return lines.join("\n\n");
}

export function appendServChatMessage(
  messages: readonly ServChatMessage[],
  next: ServChatMessage,
): ServChatMessage[] {
  const content = typeof next.content === "string" ? next.content.trim() : "";
  if (!content) return [...messages];
  return [...messages, { ...next, content, at: next.at ?? new Date().toISOString() }];
}

/** Generic live-eval reply when SERV asks anything — not tuned. */
export const LIVE_EVAL_GENERIC_SHOPPER_REPLY =
  "No other preferences — go ahead with what you have. If you need a fact sheet: budget as stated, ZIP optional, nationwide is fine.";

/**
 * While the brief card is on screen, the assistant turn that carries the same brief text is not shown
 * a second time as a chat bubble. Only the last assistant turn is compared, and only an exact text match hides it.
 */
export function chatMessagesForDisplay<T extends { role: string; content: string }>(
  messages: readonly T[],
  briefCardText: string | ReadonlyArray<string | null | undefined> | null | undefined,
): T[] {
  const cards = new Set((Array.isArray(briefCardText) ? briefCardText : [briefCardText]).map((c) => c?.trim()).filter(Boolean));
  if (!cards.size) return [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]!;
    if (row.role === "progress") continue;
    if (row.role === "assistant" && cards.has(row.content.trim())) {
      return messages.filter((_, index) => index !== i);
    }
    break;
  }
  return [...messages];
}

/**
 * Recorded as the user's turn when they press Confirm on the brief card, so SERV's transcript shows
 * the confirmation. The chat shows it as a short note, not as a message the user typed.
 */
export const BRIEF_CONFIRMED_MESSAGE = "Confirmed — go ahead with this brief.";
export const BRIEF_CONFIRMED_NOTE = "You confirmed the search brief. Searching now.";

export function isBriefConfirmation(row: { role: string; content: string }): boolean {
  return row.role === "user" && row.content.trim() === BRIEF_CONFIRMED_MESSAGE;
}

/**
 * Shown when a search hop ends before the search does. The loop's own message ("… paused under the
 * request time budget …") is internal and stays in the server response's detail field.
 */
export const CHAT_CONTINUE_PROGRESS = "Still searching — checking more listings…";

/** Internal loop wording that must never be shown as a chat line (sessions saved before the fix). */
export function chatProgressForDisplay(content: string): string {
  return /paused under the request time budget/i.test(content) ? CHAT_CONTINUE_PROGRESS : content;
}
