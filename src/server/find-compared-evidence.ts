/**
 * The same objective checks for every car the review graph compares (live Find 22).
 *
 * The search loop runs the government lookups (recalls and complaints, crash ratings, FuelEconomy.gov) for the cars
 * it picks. The review graph then compares up to five cars, and the others had none of them: in Find 22 the graph
 * weighed a Civic with every check against a Kia Soul, a BMW X2, a Kia Seltos and a Porsche Cayenne with fuel economy
 * "not checked" and recalls "unavailable". Here code runs the same tools, with the same arguments the loop would use,
 * for each compared car that lacks an answer, and journals each call (stage "evidence") so the cards, the dossier
 * and the graph input read the answers the same way they read the loop's. Free government sources only (no Auto.dev
 * credit). What does not finish inside the time left is listed as skipped, with the reason. Code decides nothing.
 */
import { loopFuelFacts, recallYmmKey } from "@/domain/loop-recalls";
import type { Listing } from "@/domain/types";
import type { FindAgentJournalEntry, FindAgentJournalToolCall } from "@/server/find-agent/loop";
import { createFindAgentToolState, executeFindAgentTool, type FindAgentToolDeps } from "@/server/find-agent/tools";

export type ComparedCar = { key: string; vin?: string | null; year: number; make: string; model: string };

export type ComparedEvidenceReport = {
  cars: number;
  ran: Array<{ name: string; target: string; ok: boolean }>;
  skipped: Array<{ name: string; target: string; reason: string }>;
};

const answered = (journal: readonly FindAgentJournalEntry[], name: string, key: string) =>
  journal.some((e) => {
    if (e.kind !== "tool" || e.name !== name) return false;
    const r = e.result && typeof e.result === "object" ? (e.result as Record<string, unknown>) : null;
    if (!r) return false;
    if (recallYmmKey(r.year, r.make, r.model) !== key) return false;
    return name === "get_safety_ratings" ? r.available === true : r.recallsAvailable === true || r.complaintsAvailable === true;
  });

export async function runComparedCarsEvidence(input: {
  cars: readonly ComparedCar[];
  listingsByVin: ReadonlyMap<string, Listing>;
  journal: readonly FindAgentJournalEntry[];
  fetch: typeof fetch;
  budgetMs: number;
}): Promise<{ rows: FindAgentJournalToolCall[]; report: ComparedEvidenceReport }> {
  const report: ComparedEvidenceReport = { cars: input.cars.length, ran: [], skipped: [] };
  const rows: FindAgentJournalToolCall[] = [];
  const mmy = new Map<string, { year: number; make: string; model: string }>();
  for (const car of input.cars) mmy.set(recallYmmKey(car.year, car.make, car.model), { year: car.year, make: car.make, model: car.model });
  const fuel = loopFuelFacts(input.journal);
  const fuelVins = input.cars
    .map((c) => (c.vin ?? c.key).trim().toUpperCase())
    .filter((vin) => vin && fuel.get(vin)?.state !== "known" && input.listingsByVin.has(vin));

  type Call = { name: string; args: Record<string, unknown>; target: string };
  const calls: Call[] = [];
  for (const [key, car] of mmy) {
    const target = `${car.year} ${car.make} ${car.model}`;
    if (!answered(input.journal, "get_recalls_complaints", key)) calls.push({ name: "get_recalls_complaints", args: car, target });
    if (!answered(input.journal, "get_safety_ratings", key)) calls.push({ name: "get_safety_ratings", args: car, target });
  }
  // The trail names cars the way the shopper reads them, not by VIN (live Find 24 showed raw VINs).
  const nameByVin = new Map(input.cars.map((c) => [(c.vin ?? c.key).trim().toUpperCase(), `${c.year} ${c.make} ${c.model}`] as const));
  if (fuelVins.length) {
    calls.push({ name: "get_fuel_economy", args: { vins: fuelVins }, target: fuelVins.map((v) => nameByVin.get(v) ?? v).join(", ") });
  }
  if (calls.length === 0) return { rows, report };
  if (input.budgetMs < 2_000) {
    for (const c of calls) report.skipped.push({ name: c.name, target: c.target, reason: "not enough time left in this request" });
    return { rows, report };
  }

  // The tools need the listings (fuel reads the car's own powertrain); no Auto.dev call is made by these three.
  const state = createFindAgentToolState([...input.listingsByVin.values()].map(withDecodedPowertrain));
  // No key and no Auto.dev cache or counter: these three tools only call the free government sources, and an
  // Auto.dev call attempted by mistake fails closed on the empty key instead of spending.
  const deps: FindAgentToolDeps = {
    fetch: input.fetch,
    autodevKey: "",
    autodev: {} as FindAgentToolDeps["autodev"],
  };
  const deadline = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), input.budgetMs).unref?.());
  await Promise.all(
    calls.map(async (call) => {
      const outcome = await Promise.race([executeFindAgentTool(call.name, call.args, deps, state).catch(() => null), deadline]);
      if (outcome === "timeout") {
        report.skipped.push({ name: call.name, target: call.target, reason: `no answer within ${(input.budgetMs / 1000).toFixed(0)} s` });
        return;
      }
      if (!outcome) {
        report.skipped.push({ name: call.name, target: call.target, reason: "the lookup failed" });
        return;
      }
      rows.push({ kind: "tool", name: outcome.name, args: call.args, summary: outcome.summary, ok: outcome.ok, result: outcome.result, stage: "evidence" });
      report.ran.push({ name: call.name, target: call.target, ok: outcome.ok });
    }),
  );
  return { rows, report };
}

/**
 * FuelEconomy.gov is matched on the listing's powertrain words; when the listing leaves them out, the car's own
 * VIN decode (vPIC) fills them, never a guess.
 */
function withDecodedPowertrain(listing: Listing): Listing {
  const c = listing.vehicleIdentity?.config;
  if (!c) return listing;
  const engine =
    listing.engine ??
    ([c.displacementL != null ? `${c.displacementL}L` : null, c.cylinders != null ? `${c.cylinders}-cyl` : null, c.turbo ? "turbo" : null]
      .filter(Boolean)
      .join(" ") || null);
  return {
    ...listing,
    drivetrain: listing.drivetrain ?? c.driveType ?? null,
    fuel: listing.fuel ?? c.fuelPrimary ?? null,
    electrificationLevel: listing.electrificationLevel ?? c.electrification ?? null,
    engine,
  };
}

const TOOL_WORDS: Record<string, string> = {
  get_recalls_complaints: "recalls and complaints",
  get_safety_ratings: "crash ratings",
  get_fuel_economy: "fuel economy",
};

/** The trail line: what code checked for the compared cars and what it skipped, with why. Null when nothing ran. */
export function comparedEvidenceNote(report: ComparedEvidenceReport | null): string | null {
  if (!report || (report.ran.length === 0 && report.skipped.length === 0)) return null;
  const ran = report.ran.length
    ? `Fixed data step (not a check the triage or review graph named): code looked up the same public records for the ${report.cars} compared cars where the search had not: ${report.ran
        .map((r) => `${TOOL_WORDS[r.name] ?? r.name} (${r.target}${r.ok ? "" : ", no answer"})`)
        .join("; ")}.`
    : "";
  const skipped = report.skipped.length
    ? ` Skipped: ${report.skipped.map((s) => `${TOOL_WORDS[s.name] ?? s.name} (${s.target}): ${s.reason}`).join("; ")}.`
    : "";
  return `${ran}${skipped}`.trim();
}
