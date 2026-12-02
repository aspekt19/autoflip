/**
 * Deal Radar safety pass on D_TRIAGE: task is exactly "radar_guard".
 * Do not stuff the legacy LLM system prompt into `task` — that 502s D_TRIAGE v3
 * (`route_task` expects the short name; live Preview 2 Dec 2026).
 */
import { buildTaskGraphInput } from "@/server/serv/graph-task-input";

export const RADAR_GUARD_TASK = "radar_guard";
export const RADAR_GUARD_REPLY_FORMAT = "allow or block";

export type RadarGuardWatch = {
  id: string;
  label: string;
  mode: string;
  zip: string;
  budget: number | null;
  brief: string;
};

export type RadarGuardSearch = {
  id: string;
  name: string;
  mode: string;
  criteria: {
    zip: string;
    priceMax: number;
    freeText?: string;
    notes?: string;
  };
};

export function radarGuardWatchesFromSearches(searches: readonly RadarGuardSearch[]): RadarGuardWatch[] {
  return searches.map((search) => {
    const brief = [search.criteria.freeText, search.criteria.notes]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter(Boolean)
      .join("\n");
    return {
      id: search.id,
      label: search.name,
      mode: search.mode,
      zip: search.criteria.zip,
      budget: Number.isFinite(search.criteria.priceMax) ? search.criteria.priceMax : null,
      brief,
    };
  });
}

/** If the caller already sent {watches:[...]}, keep it; otherwise wrap plain text as one brief. */
export function normalizeRadarGuardRequest(user: string): string {
  const trimmed = user.trim();
  if (!trimmed) return JSON.stringify({ watches: [] });
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { watches?: unknown }).watches)) {
      return trimmed;
    }
  } catch {
    /* plain text */
  }
  return JSON.stringify({
    watches: [{ id: "scan", label: "", mode: "", zip: "", budget: null, brief: trimmed }],
  });
}

export function buildRadarGuardInput(watches: readonly RadarGuardWatch[]) {
  return buildTaskGraphInput({
    task: RADAR_GUARD_TASK,
    request: JSON.stringify({ watches }),
    replyFormat: RADAR_GUARD_REPLY_FORMAT,
  });
}
