/**
 * Per-run usage ledger. A mode's entry point opens it, seeds it from the session so a run that spans several
 * requests keeps one ledger, and the graph and auto.dev callers add to it. Records what the APIs returned; prices nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { EMPTY_AUTODEV, parseRunUsage, type AutodevCounts, type RunUsage, type ServCallUsage } from "@/domain/run-usage";
import { newRunId } from "@/domain/run";

const store = new AsyncLocalStorage<{ usage: RunUsage }>();

/** Run `fn` with an empty ledger (a run id is chosen now so every log line of the run can carry it). */
export function withRunUsage<T>(fn: () => T): T {
  return store.run({ usage: { runId: newRunId(), serv: [], autodev: { ...EMPTY_AUTODEV } } }, fn);
}

/** The current run's ledger, or null outside any mode entry point. */
export function currentRunUsage(): RunUsage | null {
  return store.getStore()?.usage ?? null;
}

/** The run id calls are logged under right now (empty outside a ledger). */
export function currentRunTag(): string {
  return currentRunUsage()?.runId ?? "";
}

/** Continue the ledger a session carried from an earlier request: its run id and calls replace the fresh ones. */
export function adoptRunUsage(saved: unknown): void {
  const slot = store.getStore();
  const parsed = parseRunUsage(saved);
  if (slot && parsed) slot.usage = parsed;
}

export function recordServCall(call: ServCallUsage): void {
  const usage = currentRunUsage();
  if (!usage) return;
  const same = (c: ServCallUsage) => c.responseId != null && c.responseId === call.responseId && c.callKind === call.callKind;
  if (usage.serv.some(same)) return;
  usage.serv.push(call);
}

export function recordAutodev(kind: keyof AutodevCounts): void {
  const usage = currentRunUsage();
  if (usage) usage.autodev[kind] += 1;
}
