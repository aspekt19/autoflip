/**
 * The search loop's own recall lookups, carried onto the cars they were for (live Flip 16).
 *
 * The loop calls `get_recalls_complaints` per model year. Its answer was recorded only as a "checked" source row,
 * so the 2017 Kia Sportage's card said "Recalls & complaints: checked" while its risk line said "Open recalls are
 * not checked in this search". One fact now feeds both: a lookup that answered for a car's model year stamps the
 * car's row (campaign count and stop flags), and the risk line and the sources line are both read from that row.
 * Matching is the tool's own arguments against the car's year, make and model, compared exactly (case and spacing
 * aside); a model-year campaign list is never VIN-level proof.
 */
import type { ResaleCandidatePnl } from "./resale-pnl";
import { withResaleRecallRisk } from "./nhtsa-stop-flags";

export type LoopRecallFact = {
  /** The government recall lookup answered for this model year. */
  available: boolean;
  campaignCount: number | null;
  openParkIt: boolean;
  openParkOutside: boolean;
};

type JournalLike = { kind: string; name?: string; ok?: boolean; result?: unknown };

const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const recallYmmKey = (year: unknown, make: unknown, model: unknown) => `${Number(year)}|${norm(make)}|${norm(model)}`;

/** Every model year the loop looked recalls up for, from its journal. An answered lookup wins over a failed one. */
export function loopRecallFacts(journal: readonly JournalLike[]): Map<string, LoopRecallFact> {
  const out = new Map<string, LoopRecallFact>();
  for (const entry of journal) {
    if (entry.kind !== "tool" || entry.name !== "get_recalls_complaints") continue;
    const r = entry.result && typeof entry.result === "object" ? (entry.result as Record<string, unknown>) : null;
    if (!r || !r.make || !r.model || !Number.isFinite(Number(r.year))) continue;
    const key = recallYmmKey(r.year, r.make, r.model);
    const rows = Array.isArray(r.recalls) ? (r.recalls as Array<Record<string, unknown>>) : [];
    const available = r.recallsAvailable === true;
    const count = typeof r.recallCount === "number" && Number.isFinite(r.recallCount) ? r.recallCount : null;
    const fact: LoopRecallFact = {
      available,
      campaignCount: available ? count : null,
      openParkIt: available && (r.parkItAny === true || rows.some((x) => x.parkIt === true)),
      openParkOutside: available && (r.parkOutsideAny === true || rows.some((x) => x.parkOutSide === true)),
    };
    const had = out.get(key);
    if (!had || (!had.available && fact.available)) out.set(key, fact);
  }
  return out;
}

/** A row with the loop's recall answer for its model year, when there is one and the row has none of its own. */
export function withLoopRecalls(row: ResaleCandidatePnl, facts: ReadonlyMap<string, LoopRecallFact>): ResaleCandidatePnl {
  if (row.recallsChecked === true || facts.size === 0) return row;
  const l = row.listing;
  const fact = facts.get(recallYmmKey(l.year, l.make, l.model)) ?? (l.vehicleIdentity ? facts.get(recallYmmKey(l.vehicleIdentity.year ?? l.year, l.vehicleIdentity.make, l.vehicleIdentity.model)) : undefined);
  if (!fact) return row;
  if (!fact.available) return { ...row, recallsUnavailable: true, risks: withResaleRecallRisk(row.risks, { recallsChecked: false, unavailable: true }) };
  const recall = { recallsChecked: true, recallCampaignCount: fact.campaignCount, openParkIt: fact.openParkIt, openParkOutside: fact.openParkOutside };
  return { ...row, ...recall, recallsUnavailable: false, risks: withResaleRecallRisk(row.risks, recall) };
}
