/**
 * /check orchestration: listing-link verdict or VIN dossier.
 * Uses shared adjusted-comparables pricing, free gov checks, OTD, seller questions.
 */
import { withGraphMode } from "@/server/serv/graph-mode";
import { buildCheckAgentVerdict } from "@/domain/build-check-agent-verdict";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import { emptyAgentVerdict } from "@/domain/agent-verdict-schema";
import type { DecisionProofRecord } from "@/domain/decision-proof-record";
import { buildCheckComputedReport } from "@/server/check/check-computed-report";
import { isServEndpointUrl } from "@/server/serv";
import {
  runShopperVerdictServ,
  type ShopperServTrace,
} from "@/server/shopper-verdict-serv";
import { checkConfidence } from "@/domain/listing/confidence";
import { knownModelYearIssues } from "@/domain/listing/known-issues";
import { listingRedFlags } from "@/domain/listing/red-flags";
import { fuelConflictNote } from "@/domain/listing/schema-org";
import { listingFromExtracted } from "@/domain/listing/to-listing";
import type {
  CheckConfidence,
  CheckRedFlag,
  CheckVerdictLabel,
  ExtractedListingFields,
} from "@/domain/listing/types";
import {
  extractedFieldsFromFeedListing,
  fillExtractedGapsFromNormalized,
} from "@/domain/listing/from-feed";
import {
  ensureCheckSourceChecklist,
  listingFromNormalizedRecord,
  mergeVehicleSources,
  provenanceRowsFromRecord,
  type VehicleSourceAttempt,
} from "@/domain/normalized-vehicle";
import { lookupFindFuelEvidence, fuelFactFromFindEvidence } from "@/domain/find-fuel-match";
import {
  listingUrlHints,
  listingUrlHintsSummary,
  type ListingUrlHints,
} from "@/domain/listing/url-hints";
import { joinSummarySentences } from "@/domain/listing/year-make-model";
import { priceBadge, type PriceBadge } from "@/domain/price-badge";
import {
  buildPurchaseReadiness,
  zipChoice,
  type PurchaseReadiness,
  type SimilarCarView,
} from "@/domain/purchase-readiness";
import { dealerQuestions } from "@/domain/questions";
import { extractVin, isValidVin } from "@/domain/vin";
import { actionLabel, isServDecisionAction, verdictFromAction } from "@/domain/decision-action";
import { confidenceLabel } from "@/domain/agent-verdict-schema";
import { capConfidenceForHonesty, verdictNeedsInspection } from "@/domain/confidence-cap";
import { confidenceCapReasonForStop } from "@/domain/nhtsa-stop-flags";
import type { FuelFact, Listing, RecallRecord, Verdict, VinDecode } from "@/domain/types";
import { valuationReuseNote } from "@/domain/vin-day-valuation";
import { autodevByVin, autodevByVdp, autodevRowsForVin, autodevSearch, type AutodevDeps } from "@/io/autodev";
import {
  complaintsFor,
  decodeVin,
  fuelFor,
  geocodeZipCity,
  recallsFor,
  type GovDeps,
} from "@/io/gov";
import { haversineMiles } from "@/domain/geo";
import { priceEvidenceFromPool } from "@/domain/price-evidence";
import { safetyRatingsFor } from "@/io/nhtsa-safety";
import { extractFromListingUrl, extractFromPastedText, type ListingExtractDeps } from "./extract-listing";
import { getKv, type Kv } from "@/io/kv";
import { getOrComputeValuation, readVinDayValuation } from "@/io/vin-day-valuation-store";
import { currentListingForVin } from "@/domain/current-listing";
import { isServerlessRuntime, requireSharedQuotaForPaidDispatch } from "@/server/paid-dispatch-guard";
import { GENERATION_YEAR_WINDOW } from "@/domain/adjusted-comparables";
import { ASSUMPTIONS } from "@/domain/assumptions";
import { MARKET_COMPS_SORT } from "@/domain/listing-feed-policy";
import { resaleCompsRadius, RESALE_COMPS_YEAR_SPAN } from "@/server/resale-comps";
import { autoDevMake, autoDevModel } from "@/domain/vehicle-names";
import { odometerCaution } from "@/domain/odometer";
import { buildCarDossier, dossierCardView, dossierNoteLines, type DossierCardView } from "@/domain/car-dossier";
import { dossierGovFromCheckLookups, identityFromVinDecode, listingFactsFromListing, sellerClaimContext } from "@/domain/car-dossier-inputs";
import { brandedTitleFromClaims, interpretSellerText } from "@/server/car-dossier-enrich";
import { notChecked as sellerNotChecked, type SellerTextResult } from "@/domain/seller-claims";

export type CheckRunInput =
  | { kind: "link"; url: string; optionalZip?: string | null }
  | { kind: "paste"; text: string; url?: string | null; optionalZip?: string | null }
  | { kind: "vin"; vin: string; optionalZip?: string | null };

export type CheckRunDeps = ListingExtractDeps & {
  autodevKey?: string;
  autodev?: Pick<AutodevDeps, "cache" | "counter" | "reserve" | "signal" | "timeoutMs" | "identity">;
  kv?: Kv;
  env?: Record<string, string | undefined>;
  now?: Date;
};

export type FieldProvenanceRow = {
  field: string;
  value: string | number | string[] | null;
  source: string | null;
};

export type CheckResultPayload = {
  kind: "listing" | "vin_dossier";
  title: string;
  verdict: CheckVerdictLabel;
  verdictLabel: string;
  confidence: CheckConfidence;
  /** What the confidence label covers (verdict scope — not a silent “High”). */
  confidenceWhy?: string | null;
  summary: string;
  badge: PriceBadge | null;
  fairValueUsd: number | null;
  priceGap: number | null;
  compCount: number;
  compScope: string;
  redFlags: CheckRedFlag[];
  questions: string[];
  otd: PurchaseReadiness["otd"] | null;
  otdNeedsZip: boolean;
  /** Same walk-away path as Find / sample report when asking price is known. */
  walkAwayUsd: number | null;
  walkAwayLabel: string | null;
  /** Top adjusted comps used for the walk-away (year/trim/miles/price/adjustment + source). */
  similarCars: SimilarCarView[];
  fields: ExtractedListingFields | null;
  provenance: FieldProvenanceRow[];
  /** Per-source attempt checklist (feed/page/vPIC/fuel/recalls/complaints/safety/comps). */
  sourceAttempts: VehicleSourceAttempt[];
  vin: string | null;
  vinDecode: VinDecode | null;
  recalls: RecallRecord[];
  recallsAvailable: boolean;
  complaintCount: number | null;
  fuel: FuelFact | null;
  fuelConflict: string | null;
  safetySummary: string | null;
  knownIssues: Array<{ text: string; source: string }>;
  /** The car's evidence dossier as the card shows it: key facts with sources, seller claims, conflicts, not checked. */
  dossier?: DossierCardView | null;
  unknown: string[];
  listingsForVin: Array<{
    priceUsd: number | null;
    miles: number | null;
    dealer: string | null;
    vdp: string | null;
    city: string | null;
    state: string | null;
  }>;
  llmUsed: boolean;
  sample: boolean;
  /** Structured How-the-agent-decided trail — only real SERV steps when a live call ran. */
  agentVerdict: AgentVerdict;
  /**
   * Raw SERV decide/challenge traces when attempted (model, timestamp, response id, raw text).
   * Null when no key, gates withheld before spend, or no HTTP was dispatched.
   */
  servTrace: ShopperServTrace | null;
  /**
   * Shared lemonless.decision_proof.v1 rows from decide/challenge (same contract as Find/Radar).
   * Empty only when SERV_API_KEY is not configured. When the key is set but gates withhold
   * decide, this is a skipped row with the withhold reason (not []).
   */
  proofRecords: DecisionProofRecord[];
};

export type CheckRunResult =
  | { ok: true; result: CheckResultPayload }
  | {
      ok: false;
      status: number;
      error: string;
      message: string;
      blocked?: boolean;
      alternatives?: Array<"paste_text" | "enter_vin">;
      /** Always false on refusal — UI can show "no credit charged" without guessing. */
      creditCharged?: false;
      /** Hint the client to focus the VIN field after a walled fetch. */
      focusVin?: boolean;
      urlHints?: ListingUrlHints;
    };

function blockedFetchRefusal(
  url: string,
  extractedMessage?: string | null,
): Extract<CheckRunResult, { ok: false }> {
  const hints = listingUrlHints(url);
  const summary = listingUrlHintsSummary(hints);
  const wall = (extractedMessage?.trim() ||
    "This listing site blocked our fetch (login or anti-bot wall).")
    // Drop recovery boilerplate from the fetcher — we append a single clear next step.
    .replace(/\s*Keep this URL,?\s*then paste the listing text or enter the VIN\.?/i, "")
    .replace(/\s*Keep the URL,?\s*then paste the listing text or enter the VIN\.?/i, "")
    .trim();
  return {
    ok: false,
    status: 422,
    error: "listing_fetch_blocked",
    message: `${wall} We do not bypass captchas or login walls. ${summary} No credit or free check was used. Paste the listing text or enter the VIN to continue.`,
    blocked: true,
    alternatives: ["paste_text", "enter_vin"],
    creditCharged: false,
    focusVin: true,
    urlHints: hints,
  };
}

async function tryAutodevVdpFallback(
  url: string,
  deps: CheckRunDeps,
  optionalZip?: string | null,
): Promise<CheckRunResult | null> {
  if (!deps.autodevKey || !deps.autodev) return null;
  const hints = listingUrlHints(url);
  const fetchImpl = deps.fetch ?? fetch;
  const found = await autodevByVdp(
    url,
    { year: hints.ymm?.year, make: hints.ymm?.make, model: hints.ymm?.model },
    {
      fetch: fetchImpl,
      cache: deps.autodev.cache,
      counter: deps.autodev.counter,
      apiKey: deps.autodevKey,
      now: deps.now,
      reserve: deps.autodev.reserve,
      signal: deps.autodev.signal,
      timeoutMs: deps.autodev.timeoutMs,
      identity: deps.autodev.identity,
    },
  );
  if (!found.ok) return null;
  const fields = extractedFieldsFromFeedListing(found.listing);
  return buildListingVerdict(fields, {
    url: found.listing.vdp ?? url,
    optionalZip,
    llmUsed: false,
    pageText: null,
    deps,
  });
}

function provenanceRows(fields: ExtractedListingFields): FieldProvenanceRow[] {
  const keys = Object.keys(fields) as Array<keyof ExtractedListingFields>;
  return keys.map((field) => {
    const row = fields[field];
    return {
      field,
      value: row.value as string | number | string[] | null,
      source: row.source,
    };
  });
}

function unknownList(fields: ExtractedListingFields | null, extras: string[] = []): string[] {
  const missing: string[] = [...extras];
  if (!fields) return missing;
  const labels: Array<[keyof ExtractedListingFields, string]> = [
    ["vin", "VIN"],
    ["priceUsd", "asking price"],
    ["year", "year"],
    ["make", "make"],
    ["model", "model"],
    ["miles", "mileage"],
    ["zip", "ZIP / location"],
    ["titleStatus", "title status"],
    ["accidentsStated", "accident history on listing"],
    ["ownersStated", "owner count on listing"],
  ];
  for (const [key, label] of labels) {
    if (fields[key].value == null) missing.push(label);
  }
  return missing;
}

/**
 * Similar listings for a VIN: the ones its recorded valuation (24h window) was computed from when it has them,
 * so the comps shown and the fair value quoted come from one pool and no second lookup is paid for; else a search.
 */
async function compsForCheck(input: {
  vin: string | null | undefined;
  kv: Kv;
  now: Date;
  search: () => ReturnType<typeof searchComps>;
}): ReturnType<typeof searchComps> {
  const vin = (input.vin ?? "").trim().toUpperCase();
  const stored = vin.length === 17 ? await readVinDayValuation(input.kv, { vin, now: input.now }) : null;
  if (stored?.comps && stored.comps.length > 0) {
    return { listings: stored.comps, scope: stored.comparisonSentence, sample: false };
  }
  return input.search();
}

async function searchComps(input: {
  make: string;
  model: string;
  year: number;
  zip: string | null;
  /** Shopper or listing watch radius; omitted uses the shared default (50 → 100 mi comps). */
  radiusMi?: number | null;
  deps: CheckRunDeps;
  fetchImpl: typeof fetch;
}): Promise<{ listings: Listing[]; scope: string; sample: boolean }> {
  if (!input.deps.autodevKey || !input.deps.autodev) {
    return { listings: [], scope: "Listings provider not configured", sample: false };
  }
  const kv = input.deps.kv ?? getKv();
  const gate = requireSharedQuotaForPaidDispatch({
    kv,
    serverless: isServerlessRuntime(input.deps.env ?? process.env),
  });
  if (!gate.ok) {
    return { listings: [], scope: "Listings quota backend unavailable", sample: false };
  }
  const make = autoDevMake(input.make);
  const model = autoDevModel(input.model);
  const zip = input.zip?.replace(/\D/g, "").slice(0, 5) || undefined;
  // Same year window as Find/Resale same-model comps fetch (±RESALE_COMPS_YEAR_SPAN).
  const yearMin = Math.max(1981, input.year - RESALE_COMPS_YEAR_SPAN);
  const yearMax = Math.min(new Date().getUTCFullYear() + 1, input.year + RESALE_COMPS_YEAR_SPAN);
  const yearRange = `${yearMin}-${yearMax}`;
  const deps = {
    fetch: input.fetchImpl,
    cache: input.deps.autodev.cache,
    counter: input.deps.autodev.counter,
    apiKey: input.deps.autodevKey,
    now: input.deps.now,
    reserve: input.deps.autodev.reserve,
    signal: input.deps.autodev.signal,
    timeoutMs: input.deps.autodev.timeoutMs,
  };

  // Same radius policy as Find/Resale same-model comps (twice the shopper radius, 50–100 mi).
  const distanceMiles = resaleCompsRadius(input.radiusMi, false);
  const local = zip
    ? await autodevSearch(
        {
          make,
          model,
          yearRange,
          zip,
          distanceMiles,
          limit: 24,
          used: true,
          sort: MARKET_COMPS_SORT,
        },
        deps,
      )
    : null;

  let listings = local?.ok ? local.listings : [];
  let scope = zip
    ? `Same ${make} ${model}, within ${RESALE_COMPS_YEAR_SPAN} model years, within ${distanceMiles} miles of ZIP ${zip}`
    : `Same ${make} ${model}, within ${RESALE_COMPS_YEAR_SPAN} model years (nationwide)`;

  const pricedPeers = listings.filter((row) => row.priceUsd != null && row.miles != null).length;
  if (!zip || pricedPeers < ASSUMPTIONS.minComps) {
    const nationwide = await autodevSearch(
      {
        make,
        model,
        yearRange,
        limit: 24,
        used: true,
        sort: MARKET_COMPS_SORT,
      },
      deps,
    );
    if (nationwide.ok && nationwide.listings.length > listings.length) {
      listings = nationwide.listings;
      scope = `Same ${make} ${model}, within ${RESALE_COMPS_YEAR_SPAN} model years (nationwide — local inventory was thin)`;
    } else if (!zip && nationwide.ok) {
      listings = nationwide.listings;
    } else if (!local?.ok && !nationwide.ok) {
      return {
        listings: [],
        scope: nationwide.message || local?.message || "Listings search failed",
        sample: false,
      };
    }
  }

  return { listings, scope, sample: false };
}

async function govBundle(
  vin: string | null,
  subject: Pick<
    Listing,
    | "year"
    | "make"
    | "model"
    | "engine"
    | "drivetrain"
    | "fuel"
    | "fuelTypeSecondary"
    | "electrificationLevel"
    | "trim"
  >,
  gov: GovDeps,
): Promise<{
  vinDecode: VinDecode | null;
  recalls: RecallRecord[];
  recallsAvailable: boolean;
  complaintCount: number | null;
  complaintsAvailable: boolean;
  fuel: FuelFact | null;
  safetySummary: string | null;
  safetyAvailable: boolean;
  /** NHTSA overall rating, only when every rated configuration has the same one (same rule as Find). */
  ncapOverall: number | null;
}> {
  const [vinDecode, recallLookup, complaintsLookup, safety] = await Promise.all([
    vin && isValidVin(vin) ? decodeVin(vin, gov) : Promise.resolve(null),
    recallsFor(subject.make, subject.model, subject.year, gov),
    complaintsFor(subject.make, subject.model, subject.year, gov),
    safetyRatingsFor(subject.make, subject.model, subject.year, gov),
  ]);
  // Fuel: match on merged powertrain identity (ElectrificationLevel / secondary /
  // trim / title) + drivetrain — never FuelTypePrimary alone (hybrids often say Gasoline).
  const drive = vinDecode?.driveType ?? subject.drivetrain ?? null;
  const fuelType = vinDecode?.fuel ?? subject.fuel ?? null;
  const fuelTypeSecondary =
    vinDecode?.fuelTypeSecondary ?? subject.fuelTypeSecondary ?? null;
  const electrificationLevel =
    vinDecode?.electrificationLevel ?? subject.electrificationLevel ?? null;
  const trim = vinDecode?.trim ?? subject.trim ?? null;
  const engine = vinDecode?.engine ?? subject.engine ?? null;
  const modelForFuel =
    // Prefer vPIC model when it carries Hybrid/PHEV tokens the listing omitted.
    vinDecode?.model && /\b(hybrid|phev|prime|plug)\b/i.test(vinDecode.model)
      ? vinDecode.model
      : subject.model;
  const strictVpic = Boolean(
    vinDecode?.driveType ||
      vinDecode?.electrificationLevel ||
      vinDecode?.fuelTypeSecondary ||
      vinDecode?.fuel,
  );
  let fuel: FuelFact | null = null;
  try {
    const evidence = await lookupFindFuelEvidence(
      {
        year: subject.year,
        make: subject.make,
        model: modelForFuel,
        trim,
        engine,
        drivetrain: drive,
        fuelType,
        fuelTypeSecondary,
        electrificationLevel,
        title: [subject.year, subject.make, subject.model, trim].filter(Boolean).join(" "),
        strictVpicMatch: strictVpic,
      },
      { deps: { fetch: gov.fetch } },
    );
    fuel = fuelFactFromFindEvidence(evidence);
  } catch {
    // Fall back to legacy engine-only menu when the Find matcher cannot run.
    fuel = await fuelFor(subject.year, subject.make, subject.model, engine, gov);
  }
  let safetySummary: string | null = null;
  if (!safety.available) {
    safetySummary = "NHTSA crash ratings were unavailable for this year, make, and model.";
  } else if (safety.variants.length === 0) {
    safetySummary = "NHTSA returned no crash-rating variants for this year, make, and model.";
  } else {
    const overall = safety.variants
      .map((v) => v.overallRating)
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    safetySummary = overall.length
      ? `NHTSA overall ratings for configurations of this model year: ${[...new Set(overall)].join(", ")}. Ratings are configuration-level, not VIN-specific.`
      : "NHTSA listed configurations but no overall star rating was published (Not Rated stays unknown).";
  }
  const rated = safety.available
    ? safety.variants.map((v) => Number(v.overallRating)).filter((n) => Number.isFinite(n) && n >= 1 && n <= 5)
    : [];
  const ncapOverall = rated.length > 0 && rated.every((n) => n === rated[0]) ? rated[0]! : null;
  return {
    vinDecode,
    ncapOverall,
    recalls: recallLookup.records,
    recallsAvailable: recallLookup.available,
    complaintCount: complaintsLookup.available ? complaintsLookup.count : null,
    complaintsAvailable: complaintsLookup.available,
    fuel,
    safetySummary,
    safetyAvailable: safety.available,
  };
}

function mismatchNote(decode: VinDecode | null, listing: Listing): boolean {
  if (!decode || decode.errorCode && !/^0\b/.test(decode.errorCode) && decode.errorCode !== "0") {
    // Incomplete decode — do not claim mismatch.
    if (decode && decode.errorCode && decode.errorCode !== "0" && !decode.errorCode.startsWith("0,")) {
      return false;
    }
  }
  if (!decode?.year || !decode.make || !decode.model) return false;
  const yearOk = decode.year === listing.year;
  const makeOk = decode.make.toLowerCase() === listing.make.toLowerCase();
  const modelOk = decode.model.toLowerCase() === listing.model.toLowerCase();
  return !(yearOk && makeOk && modelOk);
}

async function attachCheckShopperServ(input: {
  codeTrail: AgentVerdict;
  subject: Listing;
  verdict: CheckVerdictLabel;
  badge: PriceBadge | null;
  fairValueUsd: number | null;
  priceGap: number | null;
  redFlags: CheckRedFlag[];
  questions: string[];
  similarCars: SimilarCarView[];
  recalls: RecallRecord[];
  recallsAvailable: boolean;
  complaintCount: number | null;
  fuel: FuelFact | null;
  vinDecode: VinDecode | null;
  summary: string;
  unknown: string[];
  sample: boolean;
  compScope: string;
  userLookup: string;
  /** Caveat lines from the car dossier: seller claims, conflicts, what was not checked. */
  dossierNotes?: readonly string[];
  /** The pool the fair value came from; the graph gets the same price evidence fields Find sends. */
  pool: readonly Listing[];
  decodedTrim?: string | null;
  /** The buyer's own ZIP when they gave one; the distance is left unknown without it. */
  buyerZip?: string | null;
  deps: CheckRunDeps;
}): Promise<{
  agentVerdict: AgentVerdict;
  servTrace: ShopperServTrace | null;
  proofRecords: DecisionProofRecord[];
}> {
  if (!input.deps.servKey?.trim()) {
    return { agentVerdict: input.codeTrail, servTrace: null, proofRecords: [] };
  }

  const reportVerdict =
    input.verdict === "dossier" || input.verdict === "insufficient_data"
      ? ("insufficient_data" as const)
      : input.verdict;

  const now = input.deps.now ?? new Date();
  const measured = priceEvidenceFromPool(input.subject, input.pool, { decodedTrim: input.decodedTrim, asOfYear: now.getUTCFullYear() });
  // The range and confidence are sent only when they belong to the fair value this page publishes.
  const sameValue =
    measured.fairValueUsd != null && input.fairValueUsd != null && Math.abs(measured.fairValueUsd - input.fairValueUsd) <= 1;
  const evidence = sameValue
    ? measured
    : { ...measured, fairRangeLowUsd: null, fairRangeHighUsd: null, fairConfidence: null, perMileUsd: null };
  const buyerZip = input.buyerZip?.replace(/\D/g, "").slice(0, 5) || null;
  let distanceToBuyerZipMiles: number | null = null;
  if (buyerZip && input.subject.zip) {
    const gov = { fetch: input.deps.fetch ?? fetch };
    const [from, to] = await Promise.all([
      geocodeZipCity({ zip: buyerZip, city: null, state: null }, gov),
      geocodeZipCity({ zip: input.subject.zip, city: input.subject.city, state: input.subject.state }, gov),
    ]);
    if (from && to) distanceToBuyerZipMiles = Math.round(haversineMiles(from, to));
  }
  const report = buildCheckComputedReport({
    evidence,
    distanceToBuyerZipMiles,
    subject: input.subject,
    verdict: reportVerdict,
    badge: input.badge,
    fairValueUsd: input.fairValueUsd,
    priceGap: input.priceGap,
    redFlags: input.redFlags,
    questions: input.questions,
    similarCars: input.similarCars,
    recalls: input.recalls,
    recallsAvailable: input.recallsAvailable,
    complaintCount: input.complaintCount,
    fuel: input.fuel,
    vinDecode: input.vinDecode,
    summary: input.summary,
    unknown: input.unknown,
    sample: input.sample,
    compScope: input.compScope,
    dossierNotes: input.dossierNotes,
  });

  const shopper = await runShopperVerdictServ({
    report,
    userLookup: input.userLookup,
    servKey: input.deps.servKey,
    servBaseUrl: input.deps.servBaseUrl,
    model: input.deps.servModel,
    fetchImpl: input.deps.fetch ?? fetch,
    screeningConfidence: input.codeTrail.confidence,
  });

  if (shopper.decision.gateRun.withheld) {
    const why =
      shopper.decision.withholdReason?.trim() ||
      "Not enough priced evidence (ask, miles, or similar cars) for an agent buy/negotiate/pass call.";
    return {
      agentVerdict: emptyAgentVerdict({
        ...input.codeTrail,
        unknowns: [...input.codeTrail.unknowns, why].slice(0, 8),
        serv_spend: {
          calls: 0,
          costNote: `No agent verdict — ${why}`,
        },
        no_serv_step: true,
      }),
      servTrace: null,
      // Keep any skipped/failed rows from the shopper path — never invent ok decide rows.
      proofRecords: shopper.proofRecords,
    };
  }

  // Stop-level red flags must never publish High agent confidence.
  const stopPresent = input.redFlags.some((flag) => flag.level === "stop");
  const stopCapReason = confidenceCapReasonForStop(stopPresent);
  let agentVerdict = shopper.agentVerdict;
  if (stopPresent && agentVerdict.confidence === "high") {
    const second = agentVerdict.second_pass;
    agentVerdict = {
      ...agentVerdict,
      confidence: "medium",
      second_pass:
        second && (second.confidenceAfter === "high" || second.confidenceBefore === "high")
          ? {
              ...second,
              confidenceAfter: "medium",
              objection: [second.objection, stopCapReason].filter(Boolean).join(" ") || stopCapReason,
            }
          : second,
      serv_steps: stopCapReason
        ? [
            ...agentVerdict.serv_steps,
            {
              decided: "Confidence capped high → medium",
              why: stopCapReason,
              changed: "Published confidence high → medium",
              model: null,
              responseId: null,
              recordedAt: new Date().toISOString(),
            },
          ]
        : agentVerdict.serv_steps,
    };
  }

  return { agentVerdict, servTrace: shopper.trace, proofRecords: shopper.proofRecords };
}

/** True when SERV delivered a shopper decide action (chargeable Check verdict). */
export function hasDeliveredServVerdict(
  agentVerdict: { no_serv_step?: boolean; verdict?: string | null } | null | undefined,
): boolean {
  if (!agentVerdict || agentVerdict.no_serv_step) return false;
  return isServDecisionAction(agentVerdict.verdict);
}

export type CheckHeadlineDelivered = {
  delivered: true;
  verdict: CheckVerdictLabel;
  verdictLabel: string;
  confidence: CheckConfidence;
  confidenceWhy: string;
};

export type CheckHeadlineUndelivered = {
  delivered: false;
  reason: string;
};

/**
 * Headline must follow the final SERV decision (decide, then a second review). Code may only apply hard safety limits from the confirmed brief.
 * No SERV action → undelivered (caller must honest-fail; never publish code screening).
 */
export function headlineFromGuardedDecision(input: {
  screeningConfidenceWhy: string;
  agentVerdict: AgentVerdict;
}): CheckHeadlineDelivered | CheckHeadlineUndelivered {
  const action = input.agentVerdict.verdict;
  if (!action || input.agentVerdict.no_serv_step || !isServDecisionAction(action)) {
    const why =
      input.agentVerdict.serv_spend?.costNote?.trim() ||
      input.agentVerdict.unknowns[0]?.trim() ||
      "SERV shopper verdict did not finish.";
    return {
      delivered: false,
      reason: `${why} Nothing was charged — retry when a fresh decide step can complete.`,
    };
  }
  // SERV owns the action; map to Check label without a code price-badge baseline.
  const mapped = verdictFromAction(action, "insufficient_data");
  const mappedVerdict = mapped === "withheld" ? "insufficient_data" : (mapped as CheckVerdictLabel);
  const rawConfidence: CheckConfidence =
    input.agentVerdict.confidence === "high"
      ? "High"
      : input.agentVerdict.confidence === "medium"
        ? "Medium"
        : "Low";
  const honesty = capConfidenceForHonesty({
    confidence: rawConfidence,
    verdict: action === "needs_inspection" ? "needs_inspection" : mappedVerdict,
    evidenceSettled: true,
  });
  const confidence = honesty.confidence;
  // Keep stop/margin/honesty cap labels visible when trail already explained a High→Medium drop.
  const capBits = [
    honesty.reason,
    /Lowered from High/i.test(input.screeningConfidenceWhy)
      ? input.screeningConfidenceWhy.match(/Lowered from High[^.]*\.?/)?.[0]
      : null,
  ].filter((bit): bit is string => Boolean(bit));
  const capNote = capBits[0] ?? null;
  // Say only what happened: the second review is named as a review only when it ran and its answer was usable.
  const secondStatus = input.agentVerdict.second_pass?.status ?? null;
  const secondUsed = secondStatus === "agreed" || secondStatus === "disagreed";
  const secondNote = secondUsed
    ? " and an independent second review"
    : secondStatus === "ignored_no_evidence" || secondStatus === "ignored_malformed"
      ? "; the second review ran but gave no usable answer, so it did not check this decision"
      : "; the second review did not run, so nothing checked this decision again";
  const baseWhy = `The Check decision is ${actionLabel(action, "personal")}, ${confidenceLabel(
    confidence === "High" ? "high" : confidence === "Medium" ? "medium" : "low",
  )} confidence, from the review graph${secondNote} — not the price rating alone.`;
  return {
    delivered: true,
    verdict: mappedVerdict,
    verdictLabel: actionLabel(action, "personal"),
    confidence,
    confidenceWhy: capNote && !baseWhy.includes(capNote) ? `${baseWhy} ${capNote}` : baseWhy,
  };
}

function servVerdictUnavailable(message?: string): Extract<CheckRunResult, { ok: false }> {
  return {
    ok: false,
    status: 503,
    error: "serv_verdict_unavailable",
    message:
      message?.trim() ||
      "Shopper verdict did not finish — nothing was charged. Retry when a fresh SERV decide step can complete.",
    creditCharged: false,
  };
}

/** True when this Check result must not be month-cached (SERV fail / recalls unavailable). */
export function checkResultIsCacheable(result: {
  confidence: CheckConfidence;
  recallsAvailable?: boolean;
  agentVerdict?: { no_serv_step?: boolean; verdict?: string | null } | null;
  verdict?: string | null;
}): boolean {
  if (result.agentVerdict?.no_serv_step) return false;
  if (result.recallsAvailable === false) return false;
  if (verdictNeedsInspection(result.agentVerdict?.verdict ?? result.verdict)) {
    // Needs inspection is a valid verdict — cacheable only when SERV actually decided it.
    return result.agentVerdict?.no_serv_step !== true;
  }
  return true;
}

async function buildListingVerdict(
  fields: ExtractedListingFields,
  input: {
    url?: string | null;
    optionalZip?: string | null;
    llmUsed: boolean;
    pageText?: string | null;
    deps: CheckRunDeps;
  },
): Promise<CheckRunResult> {
  const fetchImpl = input.deps.fetch ?? fetch;
  const listing = listingFromExtracted(fields, { vdp: input.url ?? null });
  if (!listing) {
    const vinFromPage =
      (fields.vin.value && isValidVin(fields.vin.value) ? fields.vin.value : null) ??
      (input.url ? extractVin(input.url) : null);
    if (vinFromPage) {
      return buildVinDossier(vinFromPage, input.deps, input.optionalZip);
    }
    return {
      ok: false,
      status: 422,
      error: "insufficient_listing_data",
      message:
        "We could not read enough from that listing (year, make, and model are still unknown). Keep the URL, then paste the listing text or enter the VIN.",
      blocked: true,
      alternatives: ["paste_text", "enter_vin"],
    };
  }

  // Prefer provider subject when VIN is known (richer history fields).
  let feed: Listing | null = null;
  let providerListings: Listing[] = [];
  let feedAttempted = false;
  if (fields.vin.value && input.deps.autodevKey && input.deps.autodev) {
    feedAttempted = true;
    const byVin = await autodevByVin(fields.vin.value, {
      fetch: fetchImpl,
      cache: input.deps.autodev.cache,
      counter: input.deps.autodev.counter,
      apiKey: input.deps.autodevKey,
      now: input.deps.now,
      reserve: input.deps.autodev.reserve,
      signal: input.deps.autodev.signal,
      timeoutMs: input.deps.autodev.timeoutMs,
    });
    if (byVin.ok && byVin.listings[0]) {
      feed = byVin.listings[0];
      providerListings = byVin.listings;
    }
  }

  // First-pass merge (page + feed) so gov lookups use the richest MMY/drive/fuel.
  const vinKey = (fields.vin.value && isValidVin(fields.vin.value) ? fields.vin.value : listing.vin).toUpperCase();
  let record = mergeVehicleSources({
    vin: vinKey,
    page: listing,
    feed,
    pageAttempted: true,
    feedAttempted,
  });
  let subject = listingFromNormalizedRecord(record, {
    ...(feed ?? listing),
    askingPriceSellerPageAccess: "obtained",
  });
  // Typed ZIP wins when the shopper provided one.
  const zip =
    input.optionalZip?.replace(/\D/g, "").slice(0, 5) ||
    record.zip.value ||
    null;
  if (zip && subject.zip !== zip) {
    subject = { ...subject, zip };
  }

  const comps = await compsForCheck({
    vin: subject.vin,
    kv: input.deps.kv ?? getKv(),
    now: input.deps.now ?? new Date(),
    search: () => searchComps({ make: subject.make, model: subject.model, year: subject.year, zip, deps: input.deps, fetchImpl }),
  });
  const pool =
    comps.listings.length > 0
      ? comps.listings.some((row) => row.vin === subject.vin)
        ? comps.listings
        : [subject, ...comps.listings]
      : [subject, ...providerListings];

  // Same getOrComputeValuation path as VIN Check / Find (ZIP + shared comps radius when local).
  const checkRadius = zip ? resaleCompsRadius(null, false) : null;
  let badge =
    subject.vin && subject.vin.length === 17 && subject.priceUsd != null
      ? (
          await getOrComputeValuation({
            kv: input.deps.kv ?? getKv(),
            vin: subject.vin,
            zip,
            radiusMiles: checkRadius,
            priceUsd: subject.priceUsd,
            subject,
            pool,
            source: "check_listing",
            now: input.deps.now ?? new Date(),
          })
        ).badge
      : priceBadge(subject, pool);
  const gov = await govBundle(fields.vin.value, subject, { fetch: fetchImpl });
  // Re-merge with vPIC + fuel + complaints so provenance and display fields are complete.
  const compsAttempt: VehicleSourceAttempt = {
    source: "market_comps",
    label: "Market comps",
    status:
      comps.listings.length > 0
        ? "queried_with_data"
        : comps.sample
          ? "empty"
          : "empty",
  };
  record = mergeVehicleSources({
    vin: vinKey,
    page: listing,
    feed,
    vpic: gov.vinDecode,
    fuel: gov.fuel,
    complaintCount: gov.complaintCount,
    complaintsAttempted: true,
    complaintsAvailable: gov.complaintsAvailable,
    recallCount: gov.recallsAvailable ? gov.recalls.length : null,
    recallsAttempted: true,
    recallsAvailable: gov.recallsAvailable,
    safetyAttempted: true,
    safetyAvailable: gov.safetyAvailable,
    pageAttempted: true,
    feedAttempted,
    vpicAttempted: Boolean(fields.vin.value && isValidVin(fields.vin.value)),
    fuelAttempted: true,
    extraAttempts: [compsAttempt],
  });
  subject = listingFromNormalizedRecord(record, {
    ...(feed ?? listing),
    askingPriceSellerPageAccess: "obtained",
    zip: zip ?? record.zip.value,
    fuelTypeSecondary: gov.vinDecode?.fuelTypeSecondary ?? feed?.fuelTypeSecondary ?? listing.fuelTypeSecondary,
    electrificationLevel:
      gov.vinDecode?.electrificationLevel ?? feed?.electrificationLevel ?? listing.electrificationLevel,
  });
  const mergedFields = fillExtractedGapsFromNormalized(fields, record);
  const sourceAttempts = ensureCheckSourceChecklist(record.sourceAttempts);
  const vinMismatch = mismatchNote(gov.vinDecode, subject);

  // Keep provider/listing fuel as reported when it conflicts with VIN decode —
  // never assert the decoder value over the listing (hybrids often decode as Gasoline).
  const decodeFuel = gov.vinDecode?.fuel ?? null;
  const listingFuel = mergedFields.fuel.value;
  const fuelNote = fuelConflictNote(listingFuel, decodeFuel);

  // The seller's words (the page or paste the shopper gave) are read by the model, quoted, and tagged
  // seller-stated. A title brand it reports rides on the subject so every gate sees it.
  const sellerRead = await interpretSellerText(
    {
      key: subject.vin || "listing",
      text: input.pageText ?? mergedFields.description.value,
      url: input.url ?? null,
      context: sellerClaimContext(subject),
    },
    { servKey: input.deps.servKey, servBaseUrl: input.deps.servBaseUrl, servModel: input.deps.servModel, fetch: input.deps.fetch },
  );
  const statedBrand = brandedTitleFromClaims(sellerRead);
  if (statedBrand && !subject.titleBrand) subject = { ...subject, titleBrand: statedBrand };
  const flags = listingRedFlags({
    fields: mergedFields,
    claims: sellerRead.claims,
    subject,
    compsPool: pool,
  });
  const odo = odometerCaution({
    year: subject.year,
    miles: subject.miles,
    asOfYear: (input.deps.now ?? new Date()).getUTCFullYear(),
  });
  if (odo) {
    flags.push({ id: "odometer_age", level: "caution", text: odo, source: "odometer" });
  }
  if (vinMismatch) {
    flags.push({
      id: "vin_mismatch",
      level: "stop",
      text: "NHTSA’s VIN decode conflicts with the year, make, or model on the listing. Verify the VIN plate and title before proceeding.",
      source: "vin-identity",
    });
  }
  if (fuelNote) {
    flags.push({
      id: "fuel_conflict",
      level: "caution",
      text: fuelNote,
      source: "vin-fuel",
    });
  }

  const soldFlag = flags.some((f) => f.id === "sold");
  const parkIt = gov.recalls.some((r) => r.parkIt);
  const parkOutside = gov.recalls.some((r) => r.parkOutSide);
  if (parkIt) {
    flags.push({
      id: "park_it",
      level: "stop",
      text: "NHTSA lists a park-it (do not drive) campaign for this model year. Verify VIN applicability before driving.",
      source: "nhtsa-recalls",
    });
  }
  const parkOutsideOnly = gov.recalls.filter((r) => r.parkOutSide && !r.parkIt);
  if (parkOutsideOnly.length > 0) {
    flags.push({
      id: "park_outside",
      level: "stop",
      text: "NHTSA lists outdoor-parking / fire-risk guidance. Verify VIN applicability before parking indoors or ignoring the campaign.",
      source: "nhtsa-recalls",
    });
  }
  let questions = dealerQuestions({
    listing: subject,
    recalls: gov.recalls,
    vinIdentityMismatch: vinMismatch,
    parkIt,
    parkOutside,
    historyMissing: subject.accidentCount === null || subject.ownerCount === null,
    titleBrandHit: statedBrand,
  });
  if (soldFlag) {
    questions = [
      "Confirm with the seller that this exact VIN is still for sale before planning a visit or deposit.",
      ...questions,
    ];
  }

  const zipPick = zipChoice(null, zip);
  const readiness =
    subject.priceUsd != null
      ? buildPurchaseReadiness({
          car: {
            vin: subject.vin,
            year: subject.year,
            make: subject.make,
            model: subject.model,
            trim: subject.trim,
            priceUsd: subject.priceUsd,
            miles: subject.miles,
            accidentCount: subject.accidentCount,
            askingPriceKind: subject.askingPriceKind ?? "purchase_ask",
            zip: zipPick.zip,
            sourceUrl: subject.vdp,
          },
          pool: pool.map((row) => ({
            vin: row.vin,
            year: row.year,
            make: row.make,
            model: row.model,
            trim: row.trim,
            priceUsd: row.priceUsd,
            miles: row.miles,
            accidentCount: row.accidentCount,
            askingPriceKind: row.askingPriceKind ?? "purchase_ask",
            zip: row.zip,
            sourceUrl: row.vdp,
          })),
          zip: zipPick.zip,
          zipUsedFor: zipPick.zipUsedFor,
          now: input.deps.now ?? new Date(),
          recallCampaignCount: gov.recallsAvailable ? gov.recalls.length : null,
        })
      : null;

  // Code no longer maps badge/flags → Check action. Neutral trail until SERV delivers.
  const trailLabel = "Awaiting SERV shopper verdict";
  let confidence = checkConfidence({
    fields: mergedFields,
    hasVin: Boolean(mergedFields.vin.value),
    govRan: Boolean(gov.vinDecode) || gov.recallsAvailable,
    compCount: badge.sampleSize ?? readiness?.offer.compCount ?? 0,
    listingSourceCount: provenanceRowsFromRecord(record).filter((row) => row.value != null).length,
  });

  const knownIssues = knownModelYearIssues({
    year: subject.year,
    make: subject.make,
    model: subject.model,
    complaintCount: gov.complaintCount,
    recallCount: gov.recallsAvailable ? gov.recalls.length : null,
  });

  const stop = flags.some((f) => f.level === "stop");
  let listingConfidenceWhy =
    badge.tone !== "unknown" && (badge.sampleSize ?? 0) > 0
      ? `Verdict confidence from ${badge.sampleSize} similar listings plus listing and public-record evidence.`
      : subject.priceUsd != null
        ? "Verdict confidence is limited — an ask was found but similar listings were too thin for a firm price rating."
        : "Covers listing and public-record screening only — not a price rating (no asking price).";
  if (stop && confidence === "High") {
    confidence = "Medium";
    const reason = confidenceCapReasonForStop(true);
    listingConfidenceWhy = reason
      ? `${listingConfidenceWhy} ${reason}`
      : `${listingConfidenceWhy} Lowered from High because a stop-level NHTSA campaign is on file.`;
  }
  if (!gov.recallsAvailable && confidence !== "Low") {
    confidence = "Low";
    listingConfidenceWhy = `${listingConfidenceWhy} Recall lookup was unavailable — confidence is Low until a fresh check can reach NHTSA.`;
  }
  const summary = joinSummarySentences([
    `${subject.year} ${subject.make} ${subject.model}${subject.trim ? ` ${subject.trim}` : ""}`,
    soldFlag
      ? "This listing is marked SOLD — treat it as unavailable until the seller confirms otherwise"
      : null,
    badge?.deltaLabel ?? "Price could not be rated from similar listings",
    stop
      ? "At least one stop-level red flag needs attention before you buy"
      : "Review the red flags and seller questions below",
  ].filter((part): part is string => Boolean(part)));

  const topComps = (readiness?.offer.similarCars ?? []).slice(0, 8);
  const unknown = unknownList(mergedFields, [
    "Paid vehicle history (Carfax/AutoCheck/NMVTIS) was not run",
  ]);
  const fairValueUsd = badge.fairValueUsd ?? readiness?.offer.fairMidUsd ?? null;
  const priceGap =
    badge.fairValueUsd != null && subject.priceUsd != null && badge.fairValueUsd > 0
      ? (subject.priceUsd - badge.fairValueUsd) / badge.fairValueUsd
      : null;
  const carDossier = buildCarDossier({
    key: subject.vin || "listing",
    listing: { ...listingFactsFromListing(subject), vehicleIdentity: identityFromVinDecode(fields.vin.value, gov.vinDecode) },
    gov: dossierGovFromCheckLookups({
      recallsAvailable: gov.recallsAvailable,
      openParkIt: parkIt,
      openParkOutside: parkOutsideOnly.length > 0,
      recallCampaignCount: gov.recallsAvailable ? gov.recalls.length : null,
      complaintCount: gov.complaintCount,
      complaintsAvailable: gov.complaintsAvailable,
      fuel: gov.fuel,
      ncapOverall: gov.ncapOverall,
    }),
    market: { fairValueUsd, compCount: badge.sampleSize ?? 0 },
    seller: sellerRead,
  });
  const codeTrail = buildCheckAgentVerdict({
    kind: "listing",
    title: `${subject.year} ${subject.make} ${subject.model}`,
    verdictLabel: trailLabel,
    confidence,
    confidenceWhy: listingConfidenceWhy,
    summary,
    compCount: badge.sampleSize ?? 0,
    fairValueUsd: badge.fairValueUsd,
    hasAsk: subject.priceUsd != null,
    recallsAvailable: gov.recallsAvailable,
    recallCount: gov.recalls.length,
    complaintCount: gov.complaintCount,
    hasVin: Boolean(mergedFields.vin.value),
    redFlagCount: flags.length,
    unknown,
  });
  const shopper = await attachCheckShopperServ({
    codeTrail,
    subject,
    verdict: "insufficient_data",
    badge,
    fairValueUsd,
    priceGap,
    redFlags: flags,
    questions,
    similarCars: topComps,
    recalls: gov.recalls,
    recallsAvailable: gov.recallsAvailable,
    complaintCount: gov.complaintCount,
    fuel: gov.fuel,
    vinDecode: gov.vinDecode,
    summary,
    unknown,
    sample: comps.sample,
    compScope: comps.scope,
    userLookup: input.url ?? subject.vin ?? `${subject.year} ${subject.make} ${subject.model}`,
    dossierNotes: dossierNoteLines(carDossier),
    pool,
    buyerZip: input.optionalZip,
    deps: input.deps,
  });
  const headline = headlineFromGuardedDecision({
    screeningConfidenceWhy: listingConfidenceWhy,
    agentVerdict: shopper.agentVerdict,
  });
  if (!headline.delivered) {
    return servVerdictUnavailable(headline.reason);
  }

  return {
    ok: true,
    result: {
      kind: "listing",
      title: `${subject.year} ${subject.make} ${subject.model}`,
      verdict: headline.verdict,
      verdictLabel: headline.verdictLabel,
      confidence: headline.confidence,
      confidenceWhy: headline.confidenceWhy,
      summary,
      badge,
      fairValueUsd,
      priceGap,
      compCount: badge.sampleSize ?? readiness?.offer.compCount ?? 0,
      compScope: comps.scope,
      redFlags: flags,
      questions,
      otd: readiness?.otd ?? null,
      otdNeedsZip: !zipPick.zip && subject.priceUsd != null,
      walkAwayUsd: readiness?.offer.walkAwayUsd ?? null,
      walkAwayLabel: readiness?.offer.walkAwayLabel ?? null,
      similarCars: topComps,
      fields: mergedFields,
      provenance: [
        ...provenanceRowsFromRecord(record),
        ...provenanceRows(mergedFields).filter(
          (row) => !provenanceRowsFromRecord(record).some((r) => r.field === row.field),
        ),
      ],
      sourceAttempts,
      vin: mergedFields.vin.value,
      vinDecode: gov.vinDecode,
      recalls: gov.recalls,
      recallsAvailable: gov.recallsAvailable,
      complaintCount: gov.complaintCount,
      fuel: gov.fuel,
      fuelConflict: fuelNote,
      safetySummary: gov.safetySummary,
      knownIssues,
      dossier: dossierCardView(carDossier),
      unknown,
      listingsForVin: providerListings.map((row) => ({
        priceUsd: row.priceUsd,
        miles: row.miles,
        dealer: row.dealer,
        vdp: row.vdp,
        city: row.city,
        state: row.state,
      })),
      llmUsed: input.llmUsed,
      sample: comps.sample,
      agentVerdict: shopper.agentVerdict,
      servTrace: shopper.servTrace,
      proofRecords: shopper.proofRecords,
    },
  };
}

async function buildVinDossier(vin: string, deps: CheckRunDeps, optionalZip?: string | null): Promise<CheckRunResult> {
  if (!isValidVin(vin)) {
    return { ok: false, status: 400, error: "invalid_vin", message: "Enter a valid 17-character VIN." };
  }
  const fetchImpl = deps.fetch ?? fetch;
  const gov = { fetch: fetchImpl };
  const decode = await decodeVin(vin, gov);
  if (!decode?.year || !decode.make || !decode.model) {
    return {
      ok: false,
      status: 404,
      error: "vin_decode_failed",
      message: "The government VIN decoder did not return a usable year, make, and model for that VIN.",
    };
  }

  const stub: Listing = {
    vin,
    year: decode.year,
    make: decode.make,
    model: decode.model,
    trim: decode.trim ?? null,
    miles: null,
    priceUsd: null,
    city: null,
    state: null,
    zip: optionalZip?.replace(/\D/g, "").slice(0, 5) || null,
    dealer: null,
    vdp: null,
    primaryImage: null,
    carfaxUrl: null,
    used: true,
    cpo: null,
    accidentCount: null,
    oneOwner: null,
    ownerCount: null,
    usageType: null,
    fuel: decode.fuel ?? null,
    engine: decode.engine ?? null,
    drivetrain: decode.driveType ?? null,
    bodyStyle: decode.bodyClass ?? null,
    latitude: null,
    longitude: null,
    removedAt: null,
    source: "autodev",
  };

  let listingsForVin: Listing[] = [];
  if (deps.autodevKey && deps.autodev) {
    const byVin = await autodevRowsForVin(vin, {
      fetch: fetchImpl,
      cache: deps.autodev.cache,
      counter: deps.autodev.counter,
      apiKey: deps.autodevKey,
      now: deps.now,
      reserve: deps.autodev.reserve,
      signal: deps.autodev.signal,
      timeoutMs: deps.autodev.timeoutMs,
      identity: deps.autodev.identity,
    });
    if (byVin.ok) listingsForVin = byVin.listings;
  }

  const feed = currentListingForVin(listingsForVin) ?? null;
  const feedAttempted = Boolean(deps.autodevKey && deps.autodev);
  // Merge stub (vPIC) + feed into one per-VIN record before gov enrichment.
  let record = mergeVehicleSources({
    vin,
    page: null,
    feed: feed ?? stub,
    vpic: decode,
    feedAttempted,
    vpicAttempted: true,
  });
  let subject = listingFromNormalizedRecord(record, {
    ...(feed ?? stub),
    zip: stub.zip || record.zip.value,
    askingPriceKind:
      feed?.priceUsd != null ? (feed.askingPriceKind ?? "purchase_ask") : feed?.askingPriceKind ?? null,
    askingPriceProvenance:
      feed?.priceUsd != null
        ? (feed.askingPriceProvenance ?? "feed_only")
        : feed?.askingPriceProvenance ?? null,
    askingPriceSellerPageAccess: feed?.askingPriceSellerPageAccess ?? "not_attempted",
  });

  const hasAsk = subject.priceUsd != null && subject.priceUsd > 0;
  const hasMiles = subject.miles != null && subject.miles >= 0;

  const bundle = await govBundle(vin, {
    ...subject,
    fuelTypeSecondary: decode.fuelTypeSecondary ?? subject.fuelTypeSecondary,
    electrificationLevel: decode.electrificationLevel ?? subject.electrificationLevel,
  }, gov);
  record = mergeVehicleSources({
    vin,
    feed: feed ?? stub,
    vpic: bundle.vinDecode ?? decode,
    fuel: bundle.fuel,
    complaintCount: bundle.complaintCount,
    complaintsAttempted: true,
    complaintsAvailable: bundle.complaintsAvailable,
    recallCount: bundle.recallsAvailable ? bundle.recalls.length : null,
    recallsAttempted: true,
    recallsAvailable: bundle.recallsAvailable,
    safetyAttempted: true,
    safetyAvailable: bundle.safetyAvailable,
    pageAttempted: false,
    feedAttempted,
    vpicAttempted: true,
    fuelAttempted: true,
  });
  subject = listingFromNormalizedRecord(record, {
    ...(feed ?? stub),
    zip: stub.zip || record.zip.value,
    askingPriceSellerPageAccess: feed?.askingPriceSellerPageAccess ?? "not_attempted",
    fuelTypeSecondary: (bundle.vinDecode ?? decode).fuelTypeSecondary ?? null,
    electrificationLevel: (bundle.vinDecode ?? decode).electrificationLevel ?? null,
  });
  const knownIssues = knownModelYearIssues({
    year: subject.year,
    make: subject.make,
    model: subject.model,
    complaintCount: bundle.complaintCount,
    recallCount: bundle.recallsAvailable ? bundle.recalls.length : null,
  });

  const redFlags: CheckRedFlag[] = [];
  if (bundle.recalls.some((r) => r.parkIt)) {
    redFlags.push({
      id: "park_it",
      level: "stop",
      text: "NHTSA lists a park-it (do not drive) campaign for this model year. Verify VIN applicability before driving.",
      source: "nhtsa-recalls",
    });
  }
  // Park-outside / fire-risk campaigns (e.g. 20V543000) are stop-level for confidence —
  // never show "No stop-level red flags" with High confidence while these are open.
  const parkOutsideRecalls = bundle.recalls.filter((r) => r.parkOutSide && !r.parkIt);
  if (parkOutsideRecalls.length > 0) {
    redFlags.push({
      id: "park_outside",
      level: "stop",
      text: "NHTSA lists outdoor-parking / fire-risk guidance. Verify VIN applicability before parking indoors or ignoring the campaign.",
      source: "nhtsa-recalls",
    });
  }

  let badge: PriceBadge | null = null;
  let compsScope = hasAsk
    ? "Looking up similar listings for this VIN’s current ask"
    : "VIN check has no asking price yet — price rating needs a current listing ask";
  let compsSample = false;
  let pool: Listing[] = feed ? [subject] : [];
  let readiness: PurchaseReadiness | null = null;
  let topComps: SimilarCarView[] = [];
  let lockedValuationNote: string | null = null;

  if (hasAsk && hasMiles) {
    const zip = subject.zip?.replace(/\D/g, "").slice(0, 5) || null;
    // Match searchComps: wide local radius when ZIP present.
    const checkRadius = zip ? resaleCompsRadius(null, false) : null;
    const comps = await compsForCheck({
      vin: subject.vin,
      kv: deps.kv ?? getKv(),
      now: deps.now ?? new Date(),
      search: () => searchComps({ make: subject.make, model: subject.model, year: subject.year, zip, deps, fetchImpl }),
    });
    compsScope = comps.scope;
    compsSample = comps.sample;
    pool =
      comps.listings.length > 0
        ? comps.listings.some((row) => row.vin === subject.vin)
          ? comps.listings
          : [subject, ...comps.listings]
        : [subject];
    const kv = deps.kv ?? getKv();
    const now = deps.now ?? new Date();
    let valuation = null as Awaited<ReturnType<typeof getOrComputeValuation>>["valuation"];
    if (subject.vin && subject.vin.length === 17 && subject.priceUsd != null) {
      const got = await getOrComputeValuation({
        kv,
        vin: subject.vin,
        zip,
        radiusMiles: checkRadius,
        priceUsd: subject.priceUsd,
        subject,
        pool,
        source: "check_vin",
        now,
        decodedTrim: decode.trim ?? subject.trim,
      });
      badge = got.badge;
      valuation = got.valuation;
    } else {
      badge = priceBadge(subject, pool, { decodedTrim: decode.trim ?? subject.trim });
    }
    const zipPick = zipChoice(null, zip);
    readiness = buildPurchaseReadiness({
      car: {
        vin: subject.vin,
        year: subject.year,
        make: subject.make,
        model: subject.model,
        trim: subject.trim,
        priceUsd: subject.priceUsd!,
        miles: subject.miles,
        accidentCount: subject.accidentCount,
        askingPriceKind: subject.askingPriceKind ?? "purchase_ask",
        zip: zipPick.zip,
        sourceUrl: subject.vdp,
      },
      pool: pool.map((row) => ({
        vin: row.vin,
        year: row.year,
        make: row.make,
        model: row.model,
        trim: row.trim,
        priceUsd: row.priceUsd,
        miles: row.miles,
        accidentCount: row.accidentCount,
        askingPriceKind: row.askingPriceKind ?? "purchase_ask",
        zip: row.zip,
        sourceUrl: row.vdp,
      })),
      zip: zipPick.zip,
      zipUsedFor: zipPick.zipUsedFor,
      now,
      recallCampaignCount: bundle.recallsAvailable ? bundle.recalls.length : null,
    });
    // Keep readiness mid / count aligned with the published valuation record.
    if (valuation && readiness.offer.fairMidUsd != null) {
      readiness = {
        ...readiness,
        offer: {
          ...readiness.offer,
          fairMidUsd: valuation.fairValueUsd,
          compCount: valuation.sampleSize,
        },
      };
    }
    topComps = (readiness.offer.similarCars ?? []).slice(0, 8);
    if (valuation) {
      lockedValuationNote = valuationReuseNote(valuation);
    }
  }

  const questions = dealerQuestions({
    listing: subject,
    recalls: bundle.recalls,
    parkIt: bundle.recalls.some((r) => r.parkIt),
    parkOutside: bundle.recalls.some((r) => r.parkOutSide),
    historyMissing: subject.accidentCount === null || subject.ownerCount === null,
  });

  const unknown: string[] = [
    "Paid vehicle history (Carfax/AutoCheck/NMVTIS) was not run",
    "Title brand status from a paid report",
  ];
  if (!hasAsk) unknown.unshift("Asking price (no current listing ask for this VIN)");
  if (!hasMiles) unknown.unshift("Mileage (no current listing mileage for this VIN)");
  if (!listingsForVin.length) unknown.push("Current dealer listings for this VIN");
  if (lockedValuationNote) unknown.push(lockedValuationNote);

  const parkIt = bundle.recalls.some((row) => row.parkIt);
  const priced = Boolean(badge && badge.tone !== "unknown" && badge.fairValueUsd != null);
  // Code no longer maps badge/flags → Check action. Neutral trail until SERV delivers.
  const trailLabel = hasAsk ? "Awaiting SERV shopper verdict" : "VIN facts pending SERV shopper verdict";

  // Confidence describes evidence strength for the trail — not a published Check action.
  let confidence: CheckConfidence;
  let confidenceWhy: string;
  if (priced) {
    const comps = badge?.sampleSize ?? 0;
    confidence = comps >= 8 ? "High" : comps >= ASSUMPTIONS.minComps ? "Medium" : "Low";
    confidenceWhy = `Verdict confidence from ${comps} similar listings plus public records (not a paid history report).`;
  } else if (hasAsk) {
    confidence = "Low";
    confidenceWhy =
      "Verdict confidence is low: an asking price was found, but similar listings were too thin for a price rating.";
  } else {
    const safetyKnown = bundle.safetySummary != null && !/unavailable/i.test(bundle.safetySummary);
    const recordCount = [bundle.recallsAvailable, bundle.complaintCount != null, safetyKnown].filter(Boolean).length;
    confidence = recordCount >= 2 ? "Medium" : "Low";
    confidenceWhy =
      "Covers public-record identity and safety only — not a buy/negotiate/pass or price rating (no asking price).";
  }
  if (redFlags.some((flag) => flag.level === "stop") && confidence === "High") {
    confidence = "Medium";
    const reason = confidenceCapReasonForStop(true);
    confidenceWhy = reason
      ? `${confidenceWhy} ${reason}`
      : `${confidenceWhy} Lowered from High because a stop-level NHTSA campaign is on file.`;
  }
  if (!bundle.recallsAvailable && confidence !== "Low") {
    confidence = "Low";
    confidenceWhy = `${confidenceWhy} Recall lookup was unavailable — confidence is Low until a fresh check can reach NHTSA.`;
  }

  const askLine = hasAsk
    ? feed?.dealer
      ? `Ask $${subject.priceUsd!.toLocaleString("en-US")} at ${feed.dealer}${
          feed.city || feed.state ? ` (${[feed.city, feed.state].filter(Boolean).join(", ")})` : ""
        } (from data feed listing) — used for price rating.`
      : `Ask $${subject.priceUsd!.toLocaleString("en-US")} (from data feed listing) — used for price rating.`
    : "No current listing ask for this VIN, so this car is not price-rated.";

  const summary = [
    `VIN dossier for ${subject.year} ${subject.make} ${subject.model}${subject.trim ? ` ${subject.trim}` : ""}.`,
    parkIt
      ? "A model-year park-it campaign is on file. Do not treat this VIN as cleared to drive until applicability and repair are confirmed."
      : bundle.recallsAvailable
        ? bundle.recalls.length === 0
          ? "No recall campaigns were listed for this model year. That is not a VIN-specific repair check."
          : `${bundle.recalls.length} model-year recall campaign${bundle.recalls.length === 1 ? "" : "s"} are on file. Repair status for this exact VIN is still unknown.`
        : "Recall campaigns could not be checked.",
    askLine,
    priced ? badge?.deltaLabel ?? null : hasAsk ? "Similar listings were too thin to publish a fair value." : null,
    listingsForVin.length
      ? `Found ${listingsForVin.length} current listing${listingsForVin.length === 1 ? "" : "s"} for this VIN.`
      : "No current dealer listing for this VIN was returned.",
    "This is not a paid history report.",
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");

  const fairValueUsd = badge?.fairValueUsd ?? readiness?.offer.fairMidUsd ?? null;
  const priceGap =
    fairValueUsd != null && subject.priceUsd != null && fairValueUsd > 0
      ? (subject.priceUsd - fairValueUsd) / fairValueUsd
      : null;
  const compCount = badge?.sampleSize ?? readiness?.offer.compCount ?? 0;

  const carDossier = buildCarDossier({
    key: vin,
    listing: { ...listingFactsFromListing(subject), vehicleIdentity: identityFromVinDecode(vin, bundle.vinDecode ?? decode) },
    gov: dossierGovFromCheckLookups({
      recallsAvailable: bundle.recallsAvailable,
      openParkIt: parkIt,
      openParkOutside: bundle.recalls.some((r) => r.parkOutSide && !r.parkIt),
      recallCampaignCount: bundle.recallsAvailable ? bundle.recalls.length : null,
      complaintCount: bundle.complaintCount,
      complaintsAvailable: bundle.complaintsAvailable,
      fuel: bundle.fuel,
      ncapOverall: bundle.ncapOverall,
    }),
    market: { fairValueUsd, compCount },
    seller: sellerNotChecked("This check started from a VIN, so there was no listing text to read."),
  });
  const codeTrail = buildCheckAgentVerdict({
    kind: "vin_dossier",
    title: `${subject.year} ${subject.make} ${subject.model}`,
    verdictLabel: trailLabel,
    confidence,
    confidenceWhy,
    summary,
    compCount,
    fairValueUsd,
    hasAsk,
    recallsAvailable: bundle.recallsAvailable,
    recallCount: bundle.recalls.length,
    complaintCount: bundle.complaintCount,
    hasVin: true,
    redFlagCount: redFlags.length,
    unknown,
  });

  // When ask + miles + comps exist, OpenServ decide+challenge runs (same gates as listing Check).
  const shopper = await attachCheckShopperServ({
    codeTrail,
    subject,
    verdict: "insufficient_data",
    badge,
    fairValueUsd,
    priceGap,
    redFlags,
    questions,
    similarCars: topComps,
    recalls: bundle.recalls,
    recallsAvailable: bundle.recallsAvailable,
    complaintCount: bundle.complaintCount,
    fuel: bundle.fuel,
    vinDecode: bundle.vinDecode ?? decode,
    summary,
    unknown,
    sample: compsSample,
    compScope: compsScope,
    userLookup: vin,
    dossierNotes: dossierNoteLines(carDossier),
    pool,
    decodedTrim: decode.trim ?? subject.trim,
    deps,
  });
  const headline = headlineFromGuardedDecision({
    screeningConfidenceWhy: confidenceWhy,
    agentVerdict: shopper.agentVerdict,
  });
  if (!headline.delivered) {
    return servVerdictUnavailable(headline.reason);
  }

  // Comps attempt: queried when we had ask+miles; otherwise not applicable → empty/not attempted.
  const vinCompsAttempt: VehicleSourceAttempt = {
    source: "market_comps",
    label: "Market comps",
    status: hasAsk && hasMiles
      ? pool.length > 1 || (badge?.sampleSize ?? 0) > 0
        ? "queried_with_data"
        : "empty"
      : "not_attempted",
  };
  const sourceAttempts = ensureCheckSourceChecklist([
    ...record.sourceAttempts.filter((a) => a.source !== "market_comps"),
    vinCompsAttempt,
  ]);

  const provenance: FieldProvenanceRow[] = [
    { field: "vin", value: vin, source: "typed VIN" },
    ...provenanceRowsFromRecord(record).filter((row) => row.field !== "vin"),
  ];

  return {
    ok: true,
    result: {
      kind: "vin_dossier",
      title: `${subject.year} ${subject.make} ${subject.model}`,
      verdict: headline.verdict,
      verdictLabel: headline.verdictLabel,
      confidence: headline.confidence,
      confidenceWhy: headline.confidenceWhy,
      summary,
      badge,
      fairValueUsd,
      priceGap,
      compCount,
      compScope: compsScope,
      redFlags,
      questions,
      otd: readiness?.otd ?? null,
      otdNeedsZip: hasAsk && !subject.zip,
      walkAwayUsd: readiness?.offer.walkAwayUsd ?? null,
      walkAwayLabel: readiness?.offer.walkAwayLabel ?? null,
      similarCars: topComps,
      fields: null,
      provenance,
      sourceAttempts,
      vin,
      vinDecode: bundle.vinDecode ?? decode,
      recalls: bundle.recalls,
      recallsAvailable: bundle.recallsAvailable,
      complaintCount: bundle.complaintCount,
      fuel: bundle.fuel,
      fuelConflict: null,
      safetySummary: bundle.safetySummary,
      knownIssues,
      dossier: dossierCardView(carDossier),
      unknown,
      listingsForVin: listingsForVin.map((row) => ({
        priceUsd: row.priceUsd,
        miles: row.miles,
        dealer: row.dealer,
        vdp: row.vdp,
        city: row.city,
        state: row.state,
      })),
      agentVerdict: shopper.agentVerdict,
      servTrace: shopper.servTrace,
      proofRecords: shopper.proofRecords,
      llmUsed: false,
      sample: compsSample,
    },
  };
}

/**
 * Decide + challenge, plus one empty-body/timeout re-POST on challenge under
 * production transport. Stays within Netlify maxDuration 60s (challenge timeout 22s).
 */
const CHECK_SERV_CALL_BUDGET = 3;

/** Bound SERV HTTP for one Check. Further SERV HTTP gets a local 429 refusal. */
function boundServFetch(deps: CheckRunDeps): CheckRunDeps {
  const inner = deps.fetch ?? fetch;
  const left = { n: CHECK_SERV_CALL_BUDGET };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const servCall = isServEndpointUrl(url, deps.servBaseUrl);
    if (servCall) {
      if (left.n <= 0) {
        return new Response(JSON.stringify({ error: "check_serv_budget" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      left.n -= 1;
    }
    return inner(input, init);
  };
  return { ...deps, fetch: fetchImpl };
}

async function runCheck__graphModeInner(input: CheckRunInput, deps: CheckRunDeps = {}): Promise<CheckRunResult> {
  const bounded = boundServFetch(deps);
  if (input.kind === "vin") {
    return buildVinDossier(input.vin.trim().toUpperCase(), bounded, input.optionalZip);
  }

  if (input.kind === "paste") {
    const extracted = await extractFromPastedText(input.text, bounded, input.url);
    if (!extracted.ok) {
      if (extracted.blocked) {
        return {
          ok: false,
          status: 422,
          error: "listing_fetch_blocked",
          message: extracted.message,
          blocked: true,
          alternatives: extracted.alternatives,
        };
      }
      return {
        ok: false,
        status: 400,
        error: extracted.error,
        message: extracted.message,
      };
    }
    return buildListingVerdict(extracted.fields, {
      url: input.url,
      optionalZip: input.optionalZip,
      llmUsed: extracted.llmUsed,
      pageText: extracted.parse.llmText,
      deps: bounded,
    });
  }

  const extracted = await extractFromListingUrl(input.url, bounded);
  if (!extracted.ok) {
    if (extracted.blocked) {
      // URL-only evidence first — never bypass the wall.
      const hints = listingUrlHints(input.url);
      if (hints.vin) {
        return buildVinDossier(hints.vin, deps, input.optionalZip);
      }
      // Legitimate Auto.dev VDP / YMM+exact-VDP lookup when the API can match.
      const feed = await tryAutodevVdpFallback(input.url, deps, input.optionalZip);
      if (feed?.ok) return feed;
      return blockedFetchRefusal(input.url, extracted.message);
    }
    return {
      ok: false,
      status: 400,
      error: extracted.error,
      message: extracted.message,
    };
  }

  // Thin page: prefer VIN path when a VIN is on the page or in the URL.
  const hasYmm =
    extracted.fields.year.value != null &&
    Boolean(extracted.fields.make.value) &&
    Boolean(extracted.fields.model.value);
  if (!hasYmm) {
    const vinFallback =
      (extracted.fields.vin.value && isValidVin(extracted.fields.vin.value)
        ? extracted.fields.vin.value
        : null) ?? extractVin(extracted.fetch?.finalUrl ?? input.url);
    if (vinFallback) {
      return buildVinDossier(vinFallback, deps, input.optionalZip);
    }
    const feed = await tryAutodevVdpFallback(input.url, deps, input.optionalZip);
    if (feed?.ok) return feed;
    const thin = blockedFetchRefusal(
      input.url,
      "We fetched the page but could not read a usable year, make, and model.",
    );
    return { ...thin, error: "listing_fetch_thin" };
  }

  return buildListingVerdict(extracted.fields, {
    url: extracted.fetch?.finalUrl ?? input.url,
    optionalZip: input.optionalZip,
    llmUsed: extracted.llmUsed,
    pageText: extracted.parse.llmText,
    deps: bounded,
  });
}

/** Runs in the check graph mode, so shared SERV profiles reach this mode's own graphs (graph-registry.ts). */
export async function runCheck(...args: Parameters<typeof runCheck__graphModeInner>): ReturnType<typeof runCheck__graphModeInner> {
  return withGraphMode("check", () => runCheck__graphModeInner(...args));
}
