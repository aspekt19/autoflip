/**
 * The "Sources" line of a card: which public sources were checked for THIS car.
 *
 * The agent loop records the tool calls it made, and it only calls them for the cars it considers finalists. The
 * car that is finally published is chosen later (by the review graph), after the pipeline has read the VIN decode,
 * the history and the price comparison for it. A line built only from the loop's calls therefore called the
 * published car "not checked" for sources the same card was showing (a Flip card listed "VIN decode (not checked)"
 * beside the decoded VIN). One truth: a source is checked when this car's own evidence shows it, or when a tool
 * call for this car's VIN says so. Nothing here reads free text.
 */
import type { CarDossier } from "./car-dossier";
import { comparisonOutcome } from "./comparison-outcome";
import type { CompsLookup } from "./resale-pnl";
import {
  EVIDENCE_SOURCE_LABELS,
  FIND_EVIDENCE_SOURCES,
  RESALE_EVIDENCE_SOURCES,
  type EvidenceSourceId,
  type EvidenceSourceRow,
  type EvidenceStatus,
} from "./serv-evidence-gate";

export { FIND_EVIDENCE_SOURCES, RESALE_EVIDENCE_SOURCES };

/** Higher wins when two records of the same source disagree: evidence beats an attempt that found nothing. */
const STATUS_RANK: Record<EvidenceStatus, number> = { checked: 5, too_few: 4, empty: 3, unavailable: 2, error: 1, not_checked: 0 };

function best(a: EvidenceStatus | undefined, b: EvidenceStatus | undefined): EvidenceStatus {
  const x = a ?? "not_checked";
  const y = b ?? "not_checked";
  return STATUS_RANK[x] >= STATUS_RANK[y] ? x : y;
}

export type CarSourceFacts = {
  /** The rows the agent loop recorded for this VIN from its own tool calls (may be missing). */
  journalRows?: readonly EvidenceSourceRow[] | null;
  /** This car's dossier, when one was built. */
  dossier?: CarDossier | null;
  /**
   * The price comparison for this car: how many similar listings it used and whether it produced a value.
   * null = no comparison was run for this car.
   */
  comparison?: { compCount: number | null; valued: boolean } | null;
  /** What the extra same-model lookup did for this car: "not run" and "failed" are not "looked up, found none". */
  compsLookup?: CompsLookup | null;
  /** Flip math: true when a profit was calculated, false when it was attempted and unknown, null when not run. */
  flipPnl?: boolean | null;
  required: readonly EvidenceSourceId[];
  /** More sources whose status comes from this car's own facts (dossier) when it has them, not the loop's rows. */
  authoritative?: readonly EvidenceSourceId[];
};

function factState(d: CarDossier | null | undefined, id: string): "known" | "unknown" | "not_checked" | null {
  const f = d?.facts.find((x) => x.id === id);
  return f ? f.state : null;
}

export function carSourceRows(input: CarSourceFacts): EvidenceSourceRow[] {
  const journal = new Map((input.journalRows ?? []).map((row) => [row.source, row.status] as const));
  const d = input.dossier ?? null;
  const own = (source: EvidenceSourceId): EvidenceStatus | undefined => {
    switch (source) {
      case "vin_decode": {
        const s = factState(d, "vin_decode");
        return s == null ? undefined : s === "known" ? "checked" : s === "unknown" ? "empty" : "not_checked";
      }
      case "recalls_complaints": {
        const recalls = factState(d, "recalls");
        const complaints = factState(d, "complaints");
        if (recalls === "known" || complaints === "known") return "checked";
        if (recalls === "unknown" || complaints === "unknown") return "unavailable";
        return d ? "not_checked" : undefined;
      }
      case "fuel_economy": {
        // This car's own FuelEconomy.gov answer (a batch call's other matches do not count for it).
        const s = factState(d, "fuel_economy");
        return s === "known" ? "checked" : s === "unknown" ? "empty" : undefined;
      }
      case "safety_ratings": {
        const s = factState(d, "ncap");
        return s == null ? undefined : s === "known" ? "checked" : "not_checked";
      }
      case "market_comps": {
        if (!input.comparison) return undefined;
        const state = comparisonOutcome(input.comparison).state;
        if (state === "valued") return "checked";
        // A car nobody looked up for, or whose lookup failed, is not "empty": nothing was learned about its market.
        if (input.compsLookup?.outcome === "not_looked_up") return "not_checked";
        if (input.compsLookup?.outcome === "failed") return "error";
        return state === "none" ? "empty" : state === "not_run" ? undefined : "too_few";
      }
      case "flip_pnl":
        return input.flipPnl == null ? undefined : input.flipPnl ? "checked" : "empty";
      default:
        return undefined;
    }
  };
  // The car's own result is the truth for the comparison and the flip math: the card shows that result, so a
  // loop tool call that "checked" comps for this VIN must not label a car with too few similar listings as checked.
  const AUTHORITATIVE: ReadonlySet<EvidenceSourceId> = new Set(["market_comps", "flip_pnl", "fuel_economy", ...(input.authoritative ?? [])]);
  // Recalls and complaints are two lookups: when this car's facts answer them differently, each half keeps its own.
  const half = (id: string): EvidenceStatus | null => {
    const s = factState(d, id);
    return s === "known" ? "checked" : s === "unknown" ? "unavailable" : s === "not_checked" ? "not_checked" : null;
  };
  const recallsHalf = half("recalls");
  const complaintsHalf = half("complaints");
  const parts = recallsHalf && complaintsHalf && recallsHalf !== complaintsHalf ? { recalls: recallsHalf, complaints: complaintsHalf } : null;
  return input.required.map((source) => ({
    source,
    status: AUTHORITATIVE.has(source) && own(source) !== undefined ? own(source)! : best(journal.get(source), own(source)),
    label: EVIDENCE_SOURCE_LABELS[source],
    ...(source === "recalls_complaints" && parts ? { parts } : {}),
  }));
}
