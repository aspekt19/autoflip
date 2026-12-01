/**
 * Map a successful find-agent loop result onto the decide orchestrator shape.
 */
import { emptyAgentVerdict, type AgentVerdict } from "@/domain/agent-verdict-schema";
import type { BestDealCandidate, BestDealResult } from "@/domain/find-best-deal";
import { joinChosenListing } from "@/domain/join-chosen-listing";
import {
  FIND_EVIDENCE_SOURCES,
  evaluateEvidenceGate,
  evidenceJournalFromAgentJournal,
  formatSourcesCheckedLine,
  type EvidenceSourceRow,
} from "@/domain/serv-evidence-gate";
import { clipBuyerText, normalizedListingUrl } from "@/domain/normalized-vehicle";
import type { FindAgentLoopResult } from "./loop";
import { hasImplausiblePrice } from "@/domain/find-hard-eligibility";
import { honestTrim } from "@/domain/buyer-trim";
import type { Listing } from "@/domain/types";
import { pickDiverse } from "@/domain/shortlist-diversity";
import { servStepsFromJournalCalls } from "@/server/serv/graph-call-provenance";
import { compGroupKey } from "@/domain/vehicle-identity";

export function candidateFromListing(listing: Listing, key: string): BestDealCandidate {
  return {
    key,
    make: listing.make,
    model: listing.model,
    year: listing.year,
    priceUsd: listing.priceUsd,
    miles: listing.miles,
    vin: listing.vin,
    score: 0,
    factors: [],
    unknowns: [],
    fuelSummary: null,
    excludedFromPick: false,
    excludedReason: null,
    sellerQuestions: [],
    // An ambiguous VIN decode ("One/Two") never makes one of its options the car's trim.
    trim: listing.vehicleIdentity ? honestTrim(listing.trim, listing.vehicleIdentity.trim) : listing.trim,
    city: listing.city,
    state: listing.state,
    dealer: listing.dealer,
    vdp: normalizedListingUrl(listing.vdp, listing.dealerUrl).value,
    drivetrain: listing.drivetrain,
    engine: listing.engine,
    fuel: listing.fuel,
    accidentCount: listing.accidentCount,
    ownerCount: listing.ownerCount,
    oneOwner: listing.oneOwner,
    usageType: listing.usageType,
    cpo: listing.cpo,
    distanceMiles: listing.distanceMiles ?? null,
    radiusCheck:
      listing.radiusCheck === "known" ||
      (listing.distanceMiles != null && Number.isFinite(listing.distanceMiles))
        ? "known"
        : "unverified",
    bodyStyle: listing.bodyStyle ?? null,
    style: listing.style ?? null,
    titleBrand: listing.titleBrand ?? null,
    createdAt: listing.createdAt ?? null,
    photoCount: listing.photoCount ?? null,
    ...(listing.vehicleIdentity !== undefined ? { vehicleIdentity: listing.vehicleIdentity } : {}),
  };
}

function sourcesCheckedFromFindAgent(
  agent: Extract<FindAgentLoopResult, { ok: true }>,
): Record<string, EvidenceSourceRow[]> {
  const listings = new Map<string, { vin: string; year: number; make: string; model: string }>();
  for (const [vin, listing] of agent.listingsByVin) {
    listings.set(vin.toUpperCase(), {
      vin: vin.toUpperCase(),
      year: listing.year,
      make: listing.make,
      model: listing.model,
    });
  }
  const gate = evaluateEvidenceGate({
    picks: agent.verdict.picks,
    listingsByVin: listings,
    journal: evidenceJournalFromAgentJournal(agent.journal),
    requiredSources: FIND_EVIDENCE_SOURCES,
    repairAlreadySent: true,
  });
  return gate.byVin;
}

/** The market pool kept for comps and graph shortlist fill. */
export const OFFER_POOL_MAX = 40;
/** No one model takes more than a quarter of it. */
export const OFFER_POOL_PER_MODEL = 10;


/** Keys the shopper was actually shown: loop shortlist plus the published pick and ranked cars. */
export function publishedShortlistKeys(input: {
  loopKeys?: readonly string[] | null;
  pickKey?: string | null;
  ranked?: ReadonlyArray<{ key?: string | null; vin?: string | null }>;
}): string[] {
  const out: string[] = [];
  const add = (value?: string | null) => {
    const key = value?.trim().toUpperCase();
    if (key && !out.includes(key)) out.push(key);
  };
  for (const key of input.loopKeys ?? []) add(key);
  add(input.pickKey);
  for (const row of input.ranked ?? []) add(row.key ?? row.vin ?? null);
  return out;
}

export function mapFindAgentLoopToDecide(input: {
  agent: Extract<FindAgentLoopResult, { ok: true }>;
}): {
  bestDeal: BestDealResult;
  agentVerdict: AgentVerdict;
  shortlistKeys: string[];
  offerPool: Listing[];
  sourcesCheckedByVin: Record<string, EvidenceSourceRow[]>;
} {
  // Placeholder-priced rows (checkpoints, seeds) are excluded here too, on top of the provider boundary.
  const listingsByVin = new Map(
    [...input.agent.listingsByVin].filter(([, listing]) => !hasImplausiblePrice(listing)),
  );
  const ranked: BestDealCandidate[] = [];
  const shortlistKeys: string[] = [];
  const offerPool: Listing[] = [];

  // Only non-pass actions are "chosen" — pass rows are rejected candidates, not the pick.
  const chosenPicks = input.agent.verdict.picks.filter((p) => p.action !== "pass");
  for (const pick of chosenPicks) {
    const listing = listingsByVin.get(pick.vin.toUpperCase());
    if (!listing) continue;
    const key = pick.vin.toUpperCase();
    shortlistKeys.push(key);
    const candidate = candidateFromListing(listing, key);
    candidate.structuredOffer = {
      openingOffer: pick.openingOffer,
      walkAway: pick.walkAway,
    };
    ranked.push(candidate);
    offerPool.push(listing);
  }

  // Other live listings stay available as comps and as graph-shortlist fill
  // (the loop often names only its tentative pick; the rest used to be dropped).
  const allRanked: BestDealCandidate[] = [...ranked];
  const rejected = new Set(
    input.agent.verdict.picks
      .filter((pick) => pick.action === "pass")
      .map((pick) => pick.vin.toUpperCase()),
  );
  const rest: Listing[] = [];
  for (const [vin, listing] of listingsByVin) {
    const key = vin.toUpperCase();
    if (offerPool.some((row) => row.vin?.toUpperCase() === key)) continue;
    rest.push(listing);
    if (shortlistKeys.includes(key) || shortlistKeys.includes(vin)) continue;
    if (rejected.has(key)) continue;
    if (allRanked.some((row) => row.key === key)) continue;
    allRanked.push(candidateFromListing(listing, key));
  }
  // The pool is capped, and a feed sorted by newest and highest ask puts one model first: keep it varied
  // instead of keeping whatever arrived first.
  offerPool.push(
    ...pickDiverse(rest, {
      limit: Math.max(0, OFFER_POOL_MAX - offerPool.length),
      perGroup: OFFER_POOL_PER_MODEL,
      groupOf: (listing) => compGroupKey(listing),
    }),
  );

  const pick = ranked[0] ?? null;
  const pickLabel = pick ? `${pick.year} ${pick.make} ${pick.model}` : null;
  const bestDeal: BestDealResult = {
    ranked,
    pick,
    confidence: pick ? input.agent.verdict.confidence : "none",
    choice: pick
      ? {
          label: pickLabel || pick.key,
          runnerUpLabel: ranked[1] ? `${ranked[1].year} ${ranked[1].make} ${ranked[1].model}` : null,
          reasons: [clipBuyerText(input.agent.verdict.summary, 200)],
          confidence: input.agent.verdict.confidence,
          confidenceLine: clipBuyerText(input.agent.verdict.summary, 280),
          confirmBeforeBuying: [],
        }
      : null,
    why: input.agent.verdict.summary,
    stillUnknown: input.agent.verdict.passReason ? [input.agent.verdict.passReason] : [],
    sensitivity: [],
    assumptionsNote: "Agentic SERV loop picks — VINs from live tool results only.",
    honesty:
      "Asking prices from dealer listings. Market comps are asking-price bands, not sold prices.",
    evidenceSettled: true,
    settlementNote: "Find agent loop finished.",
    fairnessHeldOut: [],
    priceProvisional: true,
    allRanked,
    baseline: {
      pick: pick
        ? {
            key: pick.key,
            year: pick.year,
            make: pick.make,
            model: pick.model,
            priceUsd: pick.priceUsd,
            miles: pick.miles,
            label: pickLabel,
          }
        : null,
      cheapest: null,
      lowestMiles: null,
      cheapestIsPick: true,
      lowestMilesIsPick: true,
      cheaperLeftOut: null,
      whyNotCheapest: "Agentic loop pick — no separate cheapest baseline computed.",
      factors: [],
      leading: null,
    },
    closeCall: null,
  };

  const top = chosenPicks[0] ?? null;
  const joined = top ? joinChosenListing(top.vin, listingsByVin) : null;
  const actionMap = {
    buy: "buy",
    negotiate: "negotiate",
    inspect_first: "needs_inspection",
    pass: "pass",
  } as const;
  const sourcesCheckedByVin = sourcesCheckedFromFindAgent(input.agent);
  const sourceUnknowns = Object.entries(sourcesCheckedByVin).map(([vin, rows]) => {
    const line = formatSourcesCheckedLine(rows);
    return line ? `${vin}: ${line}` : null;
  }).filter((line): line is string => Boolean(line));
  const agentVerdict = emptyAgentVerdict({
    // Label/price/miles from verified listing join — never SERV prose alone.
    pick: joined
      ? { key: joined.vin, label: joined.label }
      : top
        ? { key: top.vin.toUpperCase(), label: top.label }
        : null,
    verdict: top
      ? actionMap[top.action]
      : input.agent.verdict.passReason
        ? "pass"
        : null,
    confidence: input.agent.verdict.confidence,
    reasons: top
      ? [{ evidenceId: `car:${top.vin.toUpperCase()}`, text: top.why }]
      : [{ evidenceId: "agent:summary", text: input.agent.verdict.summary }],
    risks: input.agent.verdict.relaxedConditions.map((r, i) => ({
      evidenceId: `relax:${i}`,
      text: `${r.name}: ${r.why}`,
    })),
    unknowns: [
      ...(input.agent.verdict.passReason ? [input.agent.verdict.passReason] : []),
      ...sourceUnknowns,
    ],
    no_serv_step: false,
    serv_steps: servStepsFromJournalCalls(input.agent.journal),
    second_pass: {
      status: "not_run",
      action: null,
      objection: "Second check not run: agentic Find loop path.",
      evidenceIds: [],
      confidenceBefore: null,
      confidenceAfter: null,
    },
  });

  return { bestDeal, agentVerdict, shortlistKeys, offerPool, sourcesCheckedByVin };
}
