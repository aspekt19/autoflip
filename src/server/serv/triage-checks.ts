/**
 * After F_TRIAGE / R_TRIAGE names a review set, the graph may also name, per picked
 * car, which public-record checks to run. Code runs exactly those checks in parallel
 * and builds one compact evidence table. It does not choose checks. If triage names
 * none, none run, and that is stated on the table the screen graph reads.
 */
import type { Listing } from "@/domain/types";
import {
  createFindAgentToolState,
  executeFindAgentTool,
  type FindAgentShopperFacts,
  type FindAgentToolDeps,
} from "@/server/find-agent/tools";
import { GRAPH_EVIDENCE_TOOL_NAMES } from "@/server/serv/graph-evidence-round";

export const TRIAGE_CHECK_TOOLS = [
  {
    name: "get_vin_decode",
    description: "vPIC VIN decode: year, make, model, trim, drive, engine, fuel, and body class.",
  },
  {
    name: "get_recalls_complaints",
    description: "NHTSA recalls and complaint count for the car's year, make and model (not VIN-specific open status).",
  },
  {
    name: "get_safety_ratings",
    description: "NHTSA safety / NCAP star ratings for the year, make and model when available.",
  },
  {
    name: "get_fuel_economy",
    description: "FuelEconomy.gov combined MPG and annual fuel cost for the year, make and model.",
  },
  {
    name: "get_market_comps",
    description:
      "Same-model asking-price comps and a rough price band from listings already in hand or a fresh narrow search. Not sold prices.",
  },
] as const;

export type TriageCheckToolName = (typeof TRIAGE_CHECK_TOOLS)[number]["name"];

const CHECK_NAME_SET = new Set<string>(TRIAGE_CHECK_TOOLS.map((row) => row.name));

export type CompactCheckEvidence = {
  tool: string;
  arguments: Record<string, unknown>;
  vins: string[];
  ok: boolean;
  summary: string;
  result: unknown;
};

export function isTriageCheckToolName(name: string): name is TriageCheckToolName {
  return CHECK_NAME_SET.has(name);
}

/** Validation only: keep known tool names, drop unknown or duplicate names, invent none. */
export function parseNamedChecks(raw: unknown): TriageCheckToolName[] {
  if (!Array.isArray(raw)) return [];
  const out: TriageCheckToolName[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!isTriageCheckToolName(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function checksByVinFromPicks(
  picks: ReadonlyArray<{ id: string; checks?: readonly string[] }>,
): Record<string, TriageCheckToolName[]> {
  const out: Record<string, TriageCheckToolName[]> = {};
  for (const pick of picks) {
    const vin = pick.id.trim().toUpperCase();
    if (!vin) continue;
    out[vin] = parseNamedChecks(pick.checks ?? []);
  }
  return out;
}

export function countNamedChecks(checksByVin: Readonly<Record<string, readonly string[]>>): number {
  return Object.values(checksByVin).reduce((n, list) => n + list.length, 0);
}

export function evidenceNoteForChecks(
  checksByVin: Readonly<Record<string, readonly string[]>>,
  reviewCount: number,
): string {
  const named = countNamedChecks(checksByVin);
  if (named === 0) {
    return "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.";
  }
  const carsWithChecks = Object.values(checksByVin).filter((list) => list.length > 0).length;
  return `The triage graph named ${named} check${named === 1 ? "" : "s"} across ${carsWithChecks} of ${reviewCount} review car${reviewCount === 1 ? "" : "s"}. Code ran exactly those checks. Empty or failed evidence is still listed; it is not a reason to reject a car by itself.`;
}

type PlannedCall = {
  tool: TriageCheckToolName;
  args: Record<string, unknown>;
  vins: string[];
};

function mmyKey(listing: Listing): string | null {
  const make = listing.make?.trim();
  const model = listing.model?.trim();
  const year = listing.year;
  if (!make || !model || year == null || !Number.isFinite(year)) return null;
  return `${year}|${make.toLowerCase()}|${model.toLowerCase()}`;
}

/**
 * Build the tool argument objects from listing and brief facts only.
 * Grouping the same tool across cars (one VIN list, one year/make/model) is
 * execution, not a choice of which checks to run.
 */
export function planRequestedCheckCalls(input: {
  checksByVin: Readonly<Record<string, readonly string[]>>;
  listingsByVin: ReadonlyMap<string, Listing>;
  shopperFacts?: FindAgentShopperFacts | null;
}): PlannedCall[] {
  const decodeVins: string[] = [];
  const fuelVins: string[] = [];
  const recallsByKey = new Map<string, { args: Record<string, unknown>; vins: string[] }>();
  const safetyByKey = new Map<string, { args: Record<string, unknown>; vins: string[] }>();
  const compsByKey = new Map<string, { args: Record<string, unknown>; vins: string[] }>();
  const failed: PlannedCall[] = [];

  for (const [rawVin, names] of Object.entries(input.checksByVin)) {
    const vin = rawVin.trim().toUpperCase();
    const listing = input.listingsByVin.get(vin);
    for (const name of names) {
      if (!isTriageCheckToolName(name)) continue;
      if (!listing) {
        failed.push({
          tool: name,
          args: { vin },
          vins: [vin],
        });
        continue;
      }
      if (name === "get_vin_decode") {
        decodeVins.push(vin);
        continue;
      }
      if (name === "get_fuel_economy") {
        fuelVins.push(vin);
        continue;
      }
      const key = mmyKey(listing);
      if (!key) {
        failed.push({
          tool: name,
          args: { vin, error: "listing lacks year, make or model" },
          vins: [vin],
        });
        continue;
      }
      if (name === "get_recalls_complaints" || name === "get_safety_ratings") {
        const bucket = name === "get_recalls_complaints" ? recallsByKey : safetyByKey;
        const existing = bucket.get(`${name}:${key}`);
        if (existing) {
          if (!existing.vins.includes(vin)) existing.vins.push(vin);
          continue;
        }
        bucket.set(`${name}:${key}`, {
          args: { year: listing.year, make: listing.make, model: listing.model },
          vins: [vin],
        });
        continue;
      }
      const compsKey = `${key}|${input.shopperFacts?.zip ?? ""}|${input.shopperFacts?.radiusMi ?? ""}`;
      const existing = compsByKey.get(compsKey);
      if (existing) {
        if (!existing.vins.includes(vin)) existing.vins.push(vin);
        continue;
      }
      compsByKey.set(compsKey, {
        args: {
          make: listing.make,
          model: listing.model,
          yearMin: listing.year,
          yearMax: listing.year,
          priceMaxUsd: input.shopperFacts?.budgetUsd ?? listing.priceUsd ?? null,
          zip: input.shopperFacts?.zip ?? null,
          radiusMi: input.shopperFacts?.radiusMi ?? null,
          limit: 20,
        },
        vins: [vin],
      });
    }
  }

  const planned: PlannedCall[] = [];
  for (let i = 0; i < decodeVins.length; i += 20) {
    const vins = [...new Set(decodeVins.slice(i, i + 20))];
    planned.push({ tool: "get_vin_decode", args: { vins }, vins });
  }
  for (let i = 0; i < fuelVins.length; i += 20) {
    const vins = [...new Set(fuelVins.slice(i, i + 20))];
    planned.push({ tool: "get_fuel_economy", args: { vins }, vins });
  }
  for (const row of recallsByKey.values()) {
    planned.push({ tool: "get_recalls_complaints", args: row.args, vins: row.vins });
  }
  for (const row of safetyByKey.values()) {
    planned.push({ tool: "get_safety_ratings", args: row.args, vins: row.vins });
  }
  for (const row of compsByKey.values()) {
    planned.push({ tool: "get_market_comps", args: row.args, vins: row.vins });
  }
  for (const row of failed) planned.push(row);
  return planned;
}

export async function runRequestedChecks(input: {
  checksByVin: Readonly<Record<string, readonly string[]>>;
  listings: ReadonlyMap<string, Listing>;
  shopperFacts?: FindAgentShopperFacts | null;
  toolDeps: FindAgentToolDeps;
}): Promise<{ evidence: CompactCheckEvidence[]; note: string; named: number }> {
  const listingsByVin = new Map<string, Listing>(input.listings);
  const reviewCount = new Set([
    ...Object.keys(input.checksByVin),
    ...[...listingsByVin.keys()],
  ]).size;
  const named = countNamedChecks(input.checksByVin);
  const note = evidenceNoteForChecks(input.checksByVin, Object.keys(input.checksByVin).length || reviewCount);
  if (named === 0) return { evidence: [], note, named: 0 };

  const planned = planRequestedCheckCalls({
    checksByVin: input.checksByVin,
    listingsByVin,
    shopperFacts: input.shopperFacts,
  });
  const state = createFindAgentToolState([...listingsByVin.values()]);
  state.requireBriefConfirm = false;
  state.briefConfirmed = true;
  if (input.shopperFacts) state.shopperFacts = { ...input.shopperFacts };

  const evidence: CompactCheckEvidence[] = await Promise.all(
    planned.map(async (call) => {
      if (typeof call.args.error === "string") {
        return {
          tool: call.tool,
          arguments: call.args,
          vins: call.vins,
          ok: false,
          summary: `${call.tool} was named but could not be run: ${call.args.error}`,
          result: { error: call.args.error },
        };
      }
      const executed = await executeFindAgentTool(call.tool, call.args, input.toolDeps, state);
      return {
        tool: call.tool,
        arguments: call.args,
        vins: call.vins,
        ok: executed.ok,
        summary: executed.summary,
        result: executed.result,
      };
    }),
  );
  return { evidence, note, named };
}

/** Keep this list in lockstep with the evidence tools the screen graph may be shown. */
export function assertTriageChecksMatchEvidenceTools(): void {
  const a = [...GRAPH_EVIDENCE_TOOL_NAMES].sort();
  const b = TRIAGE_CHECK_TOOLS.map((row) => row.name).sort();
  if (a.join(",") !== b.join(",")) {
    throw new Error("TRIAGE_CHECK_TOOLS must match GRAPH_EVIDENCE_TOOL_NAMES");
  }
}
