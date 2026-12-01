/**
 * A long chat turn's live status (Find and Flip share it): the latest real step line, kept apart from the session
 * so a poll never races the turn's own save. Best effort: a slow or failing write never delays or changes a turn.
 */
import type { Kv } from "@/io/kv";

export function chatProgressWriter(kv: Kv, key: string) {
  let chain: Promise<void> = Promise.resolve();
  const put = (value: string) => {
    chain = chain.then(() => kv.set(key, value)).catch(() => {});
  };
  return {
    write: (line: string) => put(JSON.stringify({ line, at: new Date().toISOString() })),
    clear: async () => {
      put("");
      await chain;
    },
  };
}

/** The stored status line, or nulls. Never throws. */
export async function readChatProgress(kv: Kv, key: string): Promise<{ line: string | null; at: string | null }> {
  try {
    const raw = await kv.get(key);
    const v = raw ? (JSON.parse(raw) as { line?: unknown; at?: unknown }) : null;
    return {
      line: typeof v?.line === "string" && v.line.trim() ? v.line : null,
      at: typeof v?.at === "string" ? v.at : null,
    };
  } catch {
    return { line: null, at: null };
  }
}
