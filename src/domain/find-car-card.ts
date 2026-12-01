/**
 * One card per car for a Find result, built once and shown the same way in the chat and on the run page (live Find 21).
 *
 * The chat used to build its cards from the review graph's structured result (comps value, dossier, sources) while the
 * run page showed the search loop's prose per car, written before the evidence stage, with its own offer and the
 * listing's trim. The same Camry read "Fair price, $15,280 from 10 listings, 1 reported accident, 1 owner" in the chat
 * and "no fair value, accident history unknown, MPG unverified" on the run page.
 *
 * Here the facts come from code-verified evidence only (listing feed, vehicle history, VIN decode, FuelEconomy.gov,
 * the price comparison). The search loop's words are kept as its own note, and every place they call a verified fact
 * unknown is listed next to them (prose-fact-check.ts). Nothing here ranks or decides: the order is the decider's.
 */
import { accidentHistoryBuyerLine } from "./accident-hard-constraint";
import type { AgentVerdict } from "./agent-verdict-schema";
import { buyerBodyLabel } from "./body-style";
import { honestTrim } from "./buyer-trim";
import type { DossierCardView } from "./car-dossier";
import type { BestDealCandidate, BestDealResult } from "./find-best-deal";
import { plainDecisionAction } from "./find-buyer-copy";
import { findCardNote } from "./find-card-note";
import { findCardPriceBadge } from "./find-card-price-badge";
import { UNRANKED_CAR_NOTE } from "./decide-graph-v4";
import { formatUsd } from "./format";
import { buyerDistanceText } from "./geo";
import { listingLinkLabel } from "./listing-link-label";
import type { PriceBadge } from "./price-badge";
import { proseFactConflicts } from "./prose-fact-check";
import { scrubBuyerText } from "./run-invariants";
import { renderStructuredOffer } from "./structured-offer";
import { listingConflictsWithVinDecode, vehicleNameMatches, type VehicleIdentity } from "./vehicle-identity";

export type FindCardSourceItem = {
  label?: string | null;
  source?: string | null;
  status?: string | null;
  parts?: { recalls?: string | null; complaints?: string | null } | null;
};

/** Recalls and complaints that answered differently print as two rows, as on the run page (live Find 24). */
export function splitCardSources(items: readonly FindCardSourceItem[]): FindCardSourceItem[] {
  return items.flatMap((s) =>
    s.source === "recalls_complaints" && s.parts?.recalls && s.parts?.complaints && s.parts.recalls !== s.parts.complaints
      ? [
          { label: "Recalls", source: "recalls", status: s.parts.recalls },
          { label: "Complaints", source: "complaints", status: s.parts.complaints },
        ]
      : [s],
  );
}

export type FindCardPoolRow = {
  vin?: string | null;
  year: number;
  make: string;
  model: string;
  trim?: string | null;
  priceUsd?: number | null;
  miles?: number | null;
  vehicleIdentity?: VehicleIdentity | null;
  bodyStyle?: string | null;
  style?: string | null;
  drivetrain?: string | null;
  distanceMiles?: number | null;
  radiusCheck?: "unverified" | "known" | null;
  accidentCount?: number | null;
  vdp?: string | null;
  dealerUrl?: string | null;
  dealer?: string | null;
  stopSale?: boolean | null;
  parkOutside?: boolean | null;
};

export type FindCarCard = {
  key: string;
  vin: string | null;
  /** Year, make, model and the trim the listing and VIN decode agree on (buyer-trim.ts). */
  title: string;
  /** Set when the listing's trim and the VIN decode's differ: both, with their source. */
  trimNote: string | null;
  /** "$14,999 · 149,207 mi · 12 mi away" plus the accident line when the history gave no count. */
  factsLine: string;
  bodyLine: string;
  place: string | null;
  isPick: boolean;
  /** The decision, on the pick only: the review graph's action and confidence. */
  decision: { action: string; confidence: string | null } | null;
  /** The decider's line for this car (the pick's decision sentence, or the graph's reason for this car). */
  note: string | null;
  noteConflicts: string[];
  /** The evidence dossier the decision was made from (the pick only). */
  dossier: DossierCardView | null;
  priceBadge: PriceBadge | null;
  sources: FindCardSourceItem[];
  /** An example offer, with whose it is. Never a seller quote. */
  offer: { text: string; source: "graph" | "search_agent" } | null;
  /** The search agent's own note on this car, as it wrote it, with the verified facts it contradicts. */
  agentNote: { text: string; conflicts: string[] } | null;
  link: { href: string; label: string } | null;
  /** The review graph's rank for this car ("Review graph's rank: 2 of 3 ranked"), or why it has none (live Find 22). */
  rankLabel?: string | null;
  /** Set when code, not the search agent, put this car in the comparison (live Find 22: a Porsche Cayenne). */
  chosenByCode?: string | null;
  /** Listing dealer name when the feed published one. */
  dealer?: string | null;
  /** Open park-it / do-not-drive or park-outside recall, when the checks found one. */
  recallWarning?: string | null;
};

export type FindCarCardsInput = {
  bestDeal: Pick<BestDealResult, "ranked" | "pick" | "choice"> | null;
  verdict: AgentVerdict | null;
  offerPool: readonly FindCardPoolRow[];
  sourcesCheckedByVin: Record<string, readonly FindCardSourceItem[]>;
  priceBadgeByVin: Record<string, PriceBadge>;
  /** Each compared car's own fact sheet (the pick's comes from the verdict when it has one). */
  dossierByVin?: Record<string, DossierCardView>;
  /** The search loop's note per VIN (submit_picks "why"). */
  agentNoteByVin?: Record<string, string>;
  /** The cars the search agent itself chose; any other card was added by code. Absent = not known. */
  agentPickVins?: readonly string[];
  limit?: number;
};

const upper = (v: string | null | undefined) => (v ?? "").trim().toUpperCase();

function knownDistance(row: { distanceMiles?: number | null; radiusCheck?: string | null } | null | undefined): boolean {
  return Boolean(row && row.radiusCheck === "known" && typeof row.distanceMiles === "number" && Number.isFinite(row.distanceMiles));
}

export function buildFindCarCards(input: FindCarCardsInput): FindCarCard[] {
  const ranked = input.bestDeal?.ranked ?? [];
  const pick = input.bestDeal?.pick ?? ranked[0] ?? null;
  const verdict = input.verdict;
  const rankReasonByVin = new Map<string, string>();
  const graphRanking = [...(verdict?.ranking ?? [])].filter((e) => upper(e.key)).sort((a, b) => a.rank - b.rank);
  const rankByVin = new Map(graphRanking.map((e, index) => [upper(e.key), index + 1] as const));
  const agentPicks = input.agentPickVins ? new Set(input.agentPickVins.map(upper)) : null;
  for (const entry of verdict?.ranking ?? []) if (entry.reason) rankReasonByVin.set(upper(entry.key), entry.reason);
  const whyByVin = new Map<string, string>();
  for (const reason of verdict?.reasons ?? []) {
    const id = upper(reason.evidenceId?.replace(/^car:/i, ""));
    if (id) whyByVin.set(id, reason.text);
  }
  const decisionText = input.bestDeal?.choice?.reasons?.[0]?.trim() || verdict?.reasons?.[0]?.text?.trim() || null;
  const poolByVin = new Map(input.offerPool.filter((r) => upper(r.vin)).map((r) => [upper(r.vin), r] as const));
  const badgePool: readonly FindCardPoolRow[] = input.offerPool.length > 0 ? input.offerPool : ranked;

  return ranked.slice(0, input.limit ?? 8).map((car: BestDealCandidate) => {
    const vin = upper(car.vin);
    const pool = vin ? poolByVin.get(vin) ?? null : null;
    const { note, isWinner } = findCardNote({
      car,
      pick,
      decisionText,
      carReason: (vin && (rankReasonByVin.get(vin) ?? whyByVin.get(vin))) || null,
    });
    const distanceMiles = knownDistance(car) ? car.distanceMiles : knownDistance(pool) ? pool!.distanceMiles : (car.distanceMiles ?? pool?.distanceMiles ?? null);
    const radiusCheck = knownDistance(car) || knownDistance(pool) ? ("known" as const) : (car.radiusCheck ?? pool?.radiusCheck ?? null);
    const accidentCount = car.accidentCount ?? pool?.accidentCount ?? null;
    const historyLine = accidentHistoryBuyerLine(accidentCount);
    const body = buyerBodyLabel(car.bodyStyle ?? pool?.bodyStyle ?? null, car.style ?? pool?.style ?? null);
    const drivetrain = car.drivetrain ?? pool?.drivetrain ?? null;
    const vdp = [car.vdp, pool?.vdp, (car as { dealerUrl?: string | null }).dealerUrl, pool?.dealerUrl]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .find((v) => /^https?:\/\//i.test(v)) ?? null;
    const identity = car.vehicleIdentity ?? pool?.vehicleIdentity ?? null;
    const identityNote = listingConflictsWithVinDecode(
      { year: car.year, make: car.make, model: car.model },
      identity,
    );
    const computedBadge = findCardPriceBadge(car, badgePool);
    const storedBadge = vin ? input.priceBadgeByVin[vin] : undefined;
    // A stored fair-value badge must not leak next to an identity withhold.
    const badge = identityNote ? computedBadge : storedBadge || computedBadge;

    const listingTrim = car.trim ?? pool?.trim ?? null;
    const decodedTrim = car.vehicleIdentity?.trim ?? pool?.vehicleIdentity?.trim ?? null;
    const trim = honestTrim(listingTrim, decodedTrim);
    const trimNote =
      identityNote
        ?? (listingTrim && decodedTrim && !vehicleNameMatches(listingTrim, decodedTrim) && trim === listingTrim.trim()
          ? `The listing says ${listingTrim.trim()}; the VIN decodes to ${decodedTrim.trim()}.`
          : null);
    const dealer = (typeof car.dealer === "string" && car.dealer.trim()
      ? car.dealer.trim()
      : typeof pool?.dealer === "string" && pool.dealer.trim()
        ? pool.dealer.trim()
        : null);
    const stopSale = car.stopSale === true || pool?.stopSale === true;
    const parkOutside = !stopSale && (car.parkOutside === true || pool?.parkOutside === true);
    const recallWarning = stopSale
      ? "NHTSA lists a park-it / do-not-drive campaign for this year, make, and model. Do not drive until the dealer or NHTSA verifies this VIN and the repair."
      : parkOutside
        ? "NHTSA lists outdoor-parking / fire-risk guidance for this year, make, and model. That is not a do-not-drive order by itself; verify this VIN."
        : null;

    const facts = {
      accidentCount,
      ownerCount: car.ownerCount ?? null,
      fairValueUsd: badge?.fairValueUsd ?? null,
      compCount: badge?.sampleSize ?? null,
      fuelEconomy: car.fuelEconomy?.state === "known" ? car.fuelEconomy.value : null,
    };
    // The same scrub the run page applies to model prose (no internal ids or tool names).
    const agentText = (vin && input.agentNoteByVin?.[vin]?.trim() && scrubBuyerText(input.agentNoteByVin[vin]!).trim()) || null;

    const graphOffer = isWinner && verdict?.offer?.source === "graph" && verdict.offer.usd > 0 ? verdict.offer : null;
    const structured = car.structuredOffer ?? null;
    const offer = graphOffer
      ? { text: `Example opening offer: ${formatUsd(graphOffer.usd)}.`, source: "graph" as const }
      : structured && (structured.openingOffer != null || structured.walkAway != null)
        ? { text: renderStructuredOffer(structured), source: "search_agent" as const }
        : null;

    return {
      key: car.key,
      vin: vin || null,
      title: [car.year, car.make, car.model, trim].filter(Boolean).join(" "),
      trimNote,
      factsLine: [
        car.priceUsd != null ? formatUsd(car.priceUsd) : "Price unknown",
        car.miles != null ? `${car.miles.toLocaleString("en-US")} mi` : null,
        buyerDistanceText({ distanceMiles, radiusCheck }),
        historyLine,
        vin ? `VIN ${vin}` : null,
        dealer ? dealer : null,
      ]
        .filter(Boolean)
        .join(" · "),
      bodyLine: [body, drivetrain].filter(Boolean).join(" · ") || "Body/drivetrain not listed",
      place: [car.city, car.state].filter(Boolean).join(", ") || null,
      isPick: isWinner,
      decision:
        isWinner && verdict?.verdict
          ? { action: plainDecisionAction(verdict.verdict), confidence: verdict.confidence ? String(verdict.confidence) : null }
          : null,
      note,
      noteConflicts: proseFactConflicts(note, facts),
      dossier: isWinner ? (verdict?.dossier ?? (vin ? input.dossierByVin?.[vin] : null) ?? null) : ((vin ? input.dossierByVin?.[vin] : null) ?? null),
      priceBadge: badge ?? null,
      sources: vin ? [...(input.sourcesCheckedByVin[vin] ?? [])] : [],
      offer,
      agentNote: agentText ? { text: agentText, conflicts: proseFactConflicts(agentText, facts) } : null,
      link: vdp ? { href: vdp, label: listingLinkLabel(vdp) } : null,
      rankLabel:
        graphRanking.length === 0
          ? null
          : vin && rankByVin.has(vin)
            ? `Review graph's rank: ${rankByVin.get(vin)} of ${graphRanking.length} ranked`
            : UNRANKED_CAR_NOTE,
      chosenByCode:
        agentPicks && vin && !agentPicks.has(vin)
          ? "Added by code to fill the comparison (by price against similar listings, mileage and history); the search agent did not choose this car."
          : null,
      dealer,
      recallWarning,
    };
  });
}

/** Cards stored on a result or run listing (null when the shape is not one). */
export function storedFindCarCard(value: unknown): FindCarCard | null {
  if (!value || typeof value !== "object") return null;
  const card = value as Partial<FindCarCard>;
  return typeof card.key === "string" && typeof card.title === "string" && typeof card.factsLine === "string" ? (card as FindCarCard) : null;
}

/** The card as plain lines, in display order (the run page's static HTML and plain-text views use these). */
export function findCarCardLines(card: FindCarCard): string[] {
  const sources = splitCardSources(card.sources)
    .map((s) => `${(s.label ?? s.source ?? "Source").toString()} (${(s.status ?? "not_attempted").toString().replace(/_/g, " ")})`)
    .join(" · ");
  return [
    card.rankLabel ?? null,
    card.chosenByCode ?? null,
    card.recallWarning,
    card.trimNote,
    card.factsLine,
    card.bodyLine,
    card.place,
    card.note,
    ...card.noteConflicts,
    card.decision ? `${card.decision.action}${card.decision.confidence ? ` · ${card.decision.confidence} confidence` : ""}` : null,
    ...(card.dossier?.keyFacts ?? []).map((f) => `${f.label}: ${f.value} (${f.source})`),
    card.priceBadge ? [card.priceBadge.label, card.priceBadge.deltaLabel, card.priceBadge.sampleNote].filter(Boolean).join(" · ") : null,
    card.offer ? `${card.offer.source === "graph" ? "Review graph's example offer" : "Search agent's suggested offer"}: ${card.offer.text}` : null,
    card.agentNote ? `Search agent's note: ${card.agentNote.text}` : null,
    ...(card.agentNote?.conflicts ?? []),
    sources || null,
  ].filter((line): line is string => Boolean(line && line.trim()));
}
