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

/** Everything the loop's government lookups answered for one model year (live Find 19). */
export type LoopGovFact = {
  recalls: LoopRecallFact | null;
  /** NHTSA owner complaints for the model year, when that lookup answered. */
  complaintCount: number | null;
  /** The complaints lookup ran for this model year and did not answer (live Find 20: "complaints unavailable"). */
  complaintsUnavailable: boolean;
  /** NHTSA overall crash rating, only when every rated variant the lookup returned has the same one. */
  ncapOverall: number | null;
};

/**
 * The loop's recall, complaint and crash-rating answers by model year, from its journal: the facts Find's cards and
 * dossiers read (they said "complaints not checked" while the loop had looked them up). Same matching as recalls.
 */
export function loopGovFacts(journal: readonly JournalLike[]): Map<string, LoopGovFact> {
  const recalls = loopRecallFacts(journal);
  const out = new Map<string, LoopGovFact>();
  const at = (key: string) => {
    const had = out.get(key) ?? { recalls: recalls.get(key) ?? null, complaintCount: null, complaintsUnavailable: false, ncapOverall: null };
    out.set(key, had);
    return had;
  };
  for (const key of recalls.keys()) at(key);
  for (const entry of journal) {
    if (entry.kind !== "tool") continue;
    const r = entry.result && typeof entry.result === "object" ? (entry.result as Record<string, unknown>) : null;
    if (!r || !r.make || !r.model || !Number.isFinite(Number(r.year))) continue;
    const key = recallYmmKey(r.year, r.make, r.model);
    if (entry.name === "get_recalls_complaints" && r.complaintsAvailable === true && typeof r.complaintCount === "number" && Number.isFinite(r.complaintCount)) {
      at(key).complaintCount = r.complaintCount;
      at(key).complaintsUnavailable = false;
    } else if (entry.name === "get_recalls_complaints" && r.complaintsAvailable === false && at(key).complaintCount == null) {
      at(key).complaintsUnavailable = true;
    }
    if (entry.name === "get_safety_ratings" && r.available === true && Array.isArray(r.variants)) {
      const ratings = (r.variants as Array<Record<string, unknown>>)
        .map((v) => Number(v.overallRating))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 5);
      if (ratings.length > 0 && ratings.every((n) => n === ratings[0])) at(key).ncapOverall = ratings[0]!;
    }
  }
  return out;
}

type GovRow = {
  year: number;
  make: string;
  model: string;
  vehicleIdentity?: { year: number | null; make: string; model: string } | null;
  recallCampaignCount?: number | null;
  stopSale?: boolean | null;
  parkOutside?: boolean | null;
  complaintCount?: number | null;
  complaintsUnavailable?: boolean | null;
  ncapOverall?: number | null;
};

/** A Find candidate with the loop's answers for its model year, where the row has none of its own. */
export function withLoopGovFacts<T extends GovRow>(row: T, facts: ReadonlyMap<string, LoopGovFact>): T {
  if (facts.size === 0) return row;
  const id = row.vehicleIdentity;
  const fact = facts.get(recallYmmKey(row.year, row.make, row.model)) ?? (id ? facts.get(recallYmmKey(id.year ?? row.year, id.make, id.model)) : undefined);
  if (!fact) return row;
  const out: T = { ...row };
  if (out.recallCampaignCount == null && fact.recalls?.available) {
    out.recallCampaignCount = fact.recalls.campaignCount;
    if (out.stopSale == null || out.stopSale === false) out.stopSale = fact.recalls.openParkIt;
    if (out.parkOutside == null || out.parkOutside === false) out.parkOutside = !fact.recalls.openParkIt && fact.recalls.openParkOutside;
  }
  if (out.complaintCount == null && fact.complaintCount != null) out.complaintCount = fact.complaintCount;
  if (out.complaintCount == null && fact.complaintsUnavailable) out.complaintsUnavailable = true;
  if (out.ncapOverall == null && fact.ncapOverall != null) out.ncapOverall = fact.ncapOverall;
  return out;
}

/**
 * The loop's FuelEconomy.gov answer for one car (live Find 21). `get_fuel_economy` answers per VIN; a car with no
 * EPA match is "unknown", never "checked" because another car in the same call matched.
 */
export type LoopFuelFact = { state: "known" | "unknown"; value: string | null; detail: string };

const mpgText = (low: number, high: number) =>
  low === high ? `${low} mpg combined` : `${low}–${high} mpg combined (several EPA configurations)`;

/** Every car the loop looked fuel economy up for, by VIN. An answered lookup wins over a failed one. */
export function loopFuelFacts(journal: readonly JournalLike[]): Map<string, LoopFuelFact> {
  const out = new Map<string, LoopFuelFact>();
  for (const entry of journal) {
    if (entry.kind !== "tool" || entry.name !== "get_fuel_economy") continue;
    const r = entry.result && typeof entry.result === "object" ? (entry.result as Record<string, unknown>) : null;
    const vehicles = Array.isArray(r?.vehicles) ? (r!.vehicles as Array<Record<string, unknown>>) : [];
    for (const v of vehicles) {
      const vin = typeof v.vin === "string" ? v.vin.trim().toUpperCase() : "";
      if (!vin) continue;
      const fuel = v.fuel && typeof v.fuel === "object" ? (v.fuel as Record<string, unknown>) : null;
      const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.round(x) : null);
      const low = num(fuel?.combMpgLow) ?? num(fuel?.combMpg);
      const high = num(fuel?.combMpgHigh) ?? low;
      let fact: LoopFuelFact;
      if (v.available === true && low != null && high != null) {
        fact = { state: "known", value: mpgText(Math.min(low, high), Math.max(low, high)), detail: "FuelEconomy.gov, matched on the decoded powertrain." };
      } else if (v.available === true) {
        fact = { state: "known", value: "matched, no combined mpg given", detail: "FuelEconomy.gov." };
      } else {
        fact = {
          state: "unknown",
          value: null,
          detail: v.empty === true ? "FuelEconomy.gov had no match for this car's configuration." : "FuelEconomy.gov did not answer for this car.",
        };
      }
      const had = out.get(vin);
      if (!had || (had.state !== "known" && fact.state === "known")) out.set(vin, fact);
    }
  }
  return out;
}

/** A Find candidate with the loop's fuel-economy answer for its VIN, where the row has none of its own. */
export function withLoopFuelFacts<T extends { vin?: string | null; fuelEconomy?: LoopFuelFact | null }>(
  row: T,
  facts: ReadonlyMap<string, LoopFuelFact>,
): T {
  const vin = row.vin?.trim().toUpperCase();
  if (!vin || row.fuelEconomy != null) return row;
  const fact = facts.get(vin);
  return fact ? { ...row, fuelEconomy: fact } : row;
}
