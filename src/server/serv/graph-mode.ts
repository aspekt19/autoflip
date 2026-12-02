/**
 * Which product mode the current request serves (Find, Resale, Radar, Check), so a shared SERV profile such as
 * `verdict_decide` reaches that mode's own graph. Set once at each mode's entry point; read by runServ.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { GraphMode } from "./graph-registry";

const store = new AsyncLocalStorage<GraphMode>();

/** Run `fn` with the given graph mode. Nested calls take the innermost mode. */
export function withGraphMode<T>(mode: GraphMode, fn: () => T): T {
  return store.run(mode, fn);
}

/** The graph mode of the current request, or null outside any mode entry point. */
export function currentGraphMode(): GraphMode | null {
  return store.getStore() ?? null;
}
