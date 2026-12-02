/**
 * Data the generated loop graphs read from the top level of `request` (generator notes, Dec 1, 2026):
 * F_SEARCH's first script reads only the arrays `inventory`, `attempted_filters` and `check_evidence`; it never
 * reads the tool history. Code fills them by copying tool results in the order they arrived; it judges nothing.
 *
 * F_SHORTLIST judges each car in two graph steps, and a run stops after 50 steps, so more than about 18 cars never
 * reach submission. The batch cap below is timing safety (the platform step budget), not a judgment: cars go to
 * the graph in batches in the neutral order they were first returned by search_listings, the cars the graph picked
 * in one batch are carried into the next one, and the graph's own choice in the last batch is the shortlist.
 */
import type { ResponsesInputItem } from "./agent-tool-loop-protocol";

/** Tools that carry the shopper chat or the finish, not evidence about cars. */
const NON_EVIDENCE_TOOLS = new Set([
  "ask_shopper",
  "record_shopper_facts",
  "submit_brief",
  "submit_picks",
  "submit_nothing_fits",
  "search_listings",
]);

/** Most characters of one check result copied into check_evidence. */
export const CHECK_EVIDENCE_RESULT_MAX_CHARS = 4_000;

import { F_SHORTLIST_ITEM_CAP, R_SEARCH_ITEM_CAP } from "./graph-batch-caps";
import {
  listingMeetsFindHardConstraints,
  type FindEligibilityContext,
  type FindEligibilityListing,
} from "@/domain/find-hard-eligibility";

/**
 * Most cars in one F_SHORTLIST run (v4: one evidence batch then submit, cap 20).
 * Timing safety, not judgment. See F_SHORTLIST_ITEM_CAP.
 */
export const SHORTLIST_GRAPH_MAX_CARS = F_SHORTLIST_ITEM_CAP.cap;

/**
 * Optional one-shot cap (tests or a caller that must shrink a single payload).
 * The live adapter does not apply this: every eligible car is judged in
 * arrival-order batches across requests, carrying the graph's own picks forward.
 */
export const GRAPH_HANDOVER_MAX_BATCHES = 2;
export const SHORTLIST_HANDOVER_MAX_CARS = SHORTLIST_GRAPH_MAX_CARS * GRAPH_HANDOVER_MAX_BATCHES;
export const R_SEARCH_HANDOVER_MAX_CARS = R_SEARCH_ITEM_CAP.cap * GRAPH_HANDOVER_MAX_BATCHES;

/**
 * Most cars F_TRIAGE may name, and therefore the most F_SCREEN receives. F_SCREEN v1
 * loops `selection_state` and `choose_screening_result` per car (plus parse, analyze,
 * enforce, write, validate). A run stops at 50 steps.
 *
 * Live evidence, Preview, Europe/Kirov:
 *   Find#16 (`d41e11f`): 20 cars sent, 48 of 50 steps.
 *   Find#17 (`f1c7145`, run_1ec6e45207c6436eb709, resp_ccde5f61): 12 cars actually
 *   sent (`cars:array:12`), 42 of 50 steps. F_TRIAGE's raw reply named more than 12;
 *   code kept the first 12 in triage order.
 *
 * The earlier budget (3 + 2×12 + 3 ≈ 30) was too optimistic. Cap 10 is timing safety
 * so a run like Find#17 stays near or under 40 steps (12 cars used 42; 6 + 3×10 = 36),
 * the same kind of margin as R_SCREEN's 12 + 2×16 = 44. Stated in the triage request
 * and reply_format. Code does not rank; if triage names more, only the first 10 in
 * triage order are sent, and the request states how many were not sent.
 *
 * Resale stays at R_SEARCH_HANDOVER_MAX_CARS (16): R_SCREEN is budgeted at 12 + 2×16 = 44
 * steps, under the 50-step limit, so it does not need the same cut.
 */
export const FIND_REVIEW_CAPACITY_CARS = 10;
export const RESALE_REVIEW_CAPACITY_CARS = R_SEARCH_HANDOVER_MAX_CARS;

export const REVIEW_CAPACITY_ORDER_RULE =
  "Code does not rank cars and does not choose which filter to tighten. After the brief's hard limits, you refine your own search filters (you choose among sort, a narrower radius, years, a price band, or specific models) until the eligible set fits the review capacity, or you explain that you cannot.";

export type ReviewCapacityInfo = {
  cars_found: number;
  cars_meeting_hard_limits: number;
  review_capacity_cars: number;
  fits: boolean;
  per_batch: number;
  order_rule: string;
  reason: string;
};

export function reviewCapacityNote(input: {
  eligibleCount: number;
  capacity: number;
  perBatch: number;
}): string {
  const batches = input.perBatch > 0 ? Math.round(input.capacity / input.perBatch) : 0;
  if (input.eligibleCount <= 0) {
    return `The latest search returned no cars that meet the brief's hard limits. Search again with different filters. This note is about the latest search only, not every car earlier searches found.`;
  }
  if (input.eligibleCount <= input.capacity) {
    return `${input.eligibleCount} car${input.eligibleCount === 1 ? "" : "s"} from the latest search meet the brief's hard limits, which fits the review capacity of ${input.capacity} (${batches} batches of ${input.perBatch}). The review can finish this set in time. Earlier searches' cars are not in this review field. Code does not rank them.`;
  }
  return `${input.eligibleCount} cars from the latest search meet the brief's hard limits. The later review can finish ${input.capacity} in time (${batches} batches of ${input.perBatch}). This count is the latest search only, not the union of earlier searches. A later triage desk, not this one, chooses which cars get that review when the field is larger. Code does not rank or drop cars.`;
}

export function reviewCapacityInfo(input: {
  foundCount?: number;
  eligibleCount: number;
  capacity: number;
  perBatch: number;
}): ReviewCapacityInfo {
  return {
    cars_found: input.foundCount ?? input.eligibleCount,
    cars_meeting_hard_limits: input.eligibleCount,
    review_capacity_cars: input.capacity,
    fits: input.eligibleCount > 0 && input.eligibleCount <= input.capacity,
    per_batch: input.perBatch,
    order_rule: REVIEW_CAPACITY_ORDER_RULE,
    reason: reviewCapacityNote(input),
  };
}

export function attachReviewCapacity<T>(result: T, info: ReviewCapacityInfo): T {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), review_capacity: info } as T;
}

/**
 * F_SEARCH / R_SEARCH first scripts read `attempted_filters` (and inventory / check_evidence).
 * They do not read a top-level `review_capacity` field. Put the same facts in that array
 * so the graph sees whether the eligible set fits the review, including when inventory
 * is capped for the 50-step budget.
 */
export function reviewCapacityAttemptedFilter(
  info: ReviewCapacityInfo,
  inventoryCap?: Record<string, unknown> | null,
): Record<string, unknown> {
  return {
    kind: "review_capacity",
    ...info,
    ...(inventoryCap ? { search_inventory_cap: inventoryCap } : {}),
  };
}

/** The neutral order cars are batched in; stated in every batched request. */
export const SHORTLIST_BATCH_ORDER_RULE =
  "Cars are batched in the order search_listings first returned them (earliest search first, provider order within a search). Code does not rank them. The cars you picked in earlier batches are carried into this batch.";

/** Same arrival order as the shortlist batches; used when R_SEARCH inventory is split for the 50-step budget. */
export const R_SEARCH_BATCH_ORDER_RULE =
  "Cars are handed over in the order search_listings first returned them (earliest search first, provider order within a search). Code does not rank them. This cap is the graph's 50-step budget, not a judgment. The cars you picked in earlier batches are carried into this batch.";

export function rSearchBatchReason(cap: number, final: boolean): string {
  return `R_SEARCH v3 spends three steps per car and a run stops at 50 steps, so at most ${cap} cars go into one handover.${final ? " This is the last batch: your choice here is the result." : " Pick the cars worth reviewing from this batch with submit_picks; they are carried into the next batch, where you choose again."}`;
}

export type InventoryBatchCopy = { orderRule: string; reason: (cap: number, final: boolean) => string };

export const R_SEARCH_BATCH_COPY: InventoryBatchCopy = {
  orderRule: R_SEARCH_BATCH_ORDER_RULE,
  reason: rSearchBatchReason,
};

export const SEARCH_LISTINGS_HANDOVER_CAP = R_SEARCH_ITEM_CAP.cap;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return text ?? null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)} [cut at ${max} characters]` : text;
}

export type LoopEvidence = {
  inventory: Array<Record<string, unknown>>;
  attempted_filters: Array<Record<string, unknown>>;
  check_evidence: Array<{ tool: string; arguments: unknown; result: string }>;
};


/**
 * Scripts that look up a car by `key` or `asking_price` still see the same listing: copy `vin`/`price`
 * under those names when the row already has them. Invent nothing.
 */
export function withListingKey(row: Record<string, unknown>): Record<string, unknown> {
  const vin = typeof row.vin === "string" ? row.vin.trim().toUpperCase() : "";
  const key = typeof row.key === "string" ? row.key.trim().toUpperCase() : "";
  const id = vin || key;
  if (!id) return row;
  const out: Record<string, unknown> = { ...row };
  if (!vin) out.vin = id;
  if (!key) out.key = id;
  const price = out.asking_price ?? out.price ?? out.priceUsd ?? out.asking_price_usd;
  if (out.asking_price == null && typeof price === "number" && Number.isFinite(price)) out.asking_price = price;
  if (out.priceUsd == null && typeof out.price === "number" && Number.isFinite(out.price)) out.priceUsd = out.price;
  return out;
}

function vinOf(row: Record<string, unknown>): string {
  return typeof row.vin === "string" ? row.vin.trim().toUpperCase() : "";
}

function numField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}


/**
 * Cars that belong in the review field: the latest search_listings result, in that
 * call's arrival order. Earlier broader searches stay in the run journal / "cars seen"
 * counts, but they are not in this field — otherwise a successful narrow search can
 * never fit review capacity (live Find #2, Dec 2 2026: the graph narrowed, then the
 * union of earlier 50-mile pages grew to 612 eligible cars).
 * `null` / `undefined` means no latest search is recorded (fall back to every known listing).
 * An empty array means the latest search returned no VINs.
 */
export function listingsForReview<T>(
  listingsByVin: ReadonlyMap<string, T>,
  latestSearchVins: readonly string[] | null | undefined,
): T[] {
  if (latestSearchVins == null) return [...listingsByVin.values()];
  const out: T[] = [];
  const seen = new Set<string>();
  for (const raw of latestSearchVins) {
    const vin = raw.trim().toUpperCase();
    if (!vin || seen.has(vin)) continue;
    const row = listingsByVin.get(vin);
    if (row == null) continue;
    seen.add(vin);
    out.push(row);
  }
  return out;
}

function countRows(map: Map<string, number>): Array<{ key: string; count: number }> {
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Even buckets for a factual distribution; not a preference or ranking. */
export function priceBandOf(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return "unknown";
  if (usd < 10_000) return "0-9999";
  if (usd < 15_000) return "10000-14999";
  if (usd < 20_000) return "15000-19999";
  if (usd < 25_000) return "20000-24999";
  if (usd < 30_000) return "25000-29999";
  if (usd < 40_000) return "30000-39999";
  return "40000+";
}

export function milesBandOf(miles: number | null | undefined): string {
  if (miles == null || !Number.isFinite(miles)) return "unknown";
  if (miles < 30_000) return "0-29999";
  if (miles < 60_000) return "30000-59999";
  if (miles < 90_000) return "60000-89999";
  return "90000+";
}

export function distanceBandOf(miles: number | null | undefined): string {
  if (miles == null || !Number.isFinite(miles)) return "unknown";
  if (miles <= 10) return "0-10";
  if (miles <= 25) return "11-25";
  if (miles <= 50) return "26-50";
  return "51+";
}

export const MARKET_SUMMARY_ORDER_RULE =
  "These counts describe the latest search after the brief's hard limits, in alphabetical or numeric order. They are a distribution, not a ranking. earlier_unique_cars_seen is how many unique cars earlier searches also found; those cars are not in this review field unless they also came back in the latest search.";

export type MarketSummary = {
  kind: "market_summary";
  cars_in_latest_search: number;
  cars_meeting_hard_limits: number;
  review_capacity_cars: number;
  fits: boolean;
  earlier_unique_cars_seen: number;
  by_make: Array<{ make: string; count: number }>;
  by_model: Array<{ make: string; model: string; count: number }>;
  by_year: Array<{ year: number | "unknown"; count: number }>;
  by_price_band: Array<{ band: string; count: number }>;
  by_miles_band: Array<{ band: string; count: number }>;
  by_distance_band: Array<{ band: string; count: number }>;
  order_rule: string;
};

function listingField(row: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] != null) return row[key];
  }
  return null;
}

/** Factual market shape of the latest eligible set, for F_SEARCH / R_SEARCH first scripts. */
export function marketSummaryFromListings(input: {
  latestEligible: ReadonlyArray<Record<string, unknown>>;
  latestSearchCount: number;
  earlierUniqueSeen: number;
  capacity: number;
}): MarketSummary {
  const byMake = new Map<string, number>();
  const byModel = new Map<string, number>();
  const byYear = new Map<string, number>();
  const byPrice = new Map<string, number>();
  const byMiles = new Map<string, number>();
  const byDistance = new Map<string, number>();
  for (const row of input.latestEligible) {
    const make = strField(listingField(row, ["make"])) ?? "unknown";
    const model = strField(listingField(row, ["model"])) ?? "unknown";
    const year = numField(listingField(row, ["year"]));
    const price = numField(listingField(row, ["priceUsd", "price", "asking_price"]));
    const miles = numField(listingField(row, ["miles"]));
    const distance = numField(listingField(row, ["distanceMiles"]));
    bump(byMake, make);
    bump(byModel, `${make}	${model}`);
    bump(byYear, year != null ? String(year) : "unknown");
    bump(byPrice, priceBandOf(price));
    bump(byMiles, milesBandOf(miles));
    bump(byDistance, distanceBandOf(distance));
  }
  const eligible = input.latestEligible.length;
  return {
    kind: "market_summary",
    cars_in_latest_search: input.latestSearchCount,
    cars_meeting_hard_limits: eligible,
    review_capacity_cars: input.capacity,
    fits: eligible > 0 && eligible <= input.capacity,
    earlier_unique_cars_seen: input.earlierUniqueSeen,
    by_make: countRows(byMake).map(({ key, count }) => ({ make: key, count })),
    by_model: countRows(byModel).map(({ key, count }) => {
      const [make, model] = key.split("	");
      return { make: make || "unknown", model: model || "unknown", count };
    }),
    by_year: countRows(byYear).map(({ key, count }) => ({
      year: key === "unknown" ? "unknown" : Number(key),
      count,
    })),
    by_price_band: countRows(byPrice).map(({ key, count }) => ({ band: key, count })),
    by_miles_band: countRows(byMiles).map(({ key, count }) => ({ band: key, count })),
    by_distance_band: countRows(byDistance).map(({ key, count }) => ({ band: key, count })),
    order_rule: MARKET_SUMMARY_ORDER_RULE,
  };
}

/** Copy known facts from a search row (and optional loop facts) so hard-limit checks can run. Invents nothing. */
export function inventoryRowAsEligibility(
  row: Record<string, unknown>,
  facts?: FindEligibilityListing | null,
): FindEligibilityListing {
  return {
    vin: strField(row.vin) ?? facts?.vin ?? null,
    year: numField(row.year) ?? facts?.year ?? null,
    make: strField(row.make) ?? facts?.make ?? null,
    model: strField(row.model) ?? facts?.model ?? null,
    bodyStyle: strField(row.bodyStyle) ?? facts?.bodyStyle ?? null,
    style: strField(row.style) ?? facts?.style ?? null,
    priceUsd: numField(row.priceUsd) ?? numField(row.price) ?? numField(row.asking_price) ?? facts?.priceUsd ?? null,
    miles: numField(row.miles) ?? facts?.miles ?? null,
    distanceMiles: numField(row.distanceMiles) ?? facts?.distanceMiles ?? null,
    accidentCount: numField(row.accidentCount) ?? facts?.accidentCount ?? null,
    titleBrand: strField(row.titleBrand) ?? facts?.titleBrand ?? null,
    usageType: strField(row.usageType) ?? facts?.usageType ?? null,
    dealer: strField(row.dealer) ?? facts?.dealer ?? null,
    trim: strField(row.trim) ?? facts?.trim ?? null,
    vehicleIdentity: (row.vehicleIdentity as FindEligibilityListing["vehicleIdentity"]) ?? facts?.vehicleIdentity,
  };
}

export const GRAPH_HANDOVER_ORDER_RULE =
  "After the brief's hard limits (budget, miles, radius, year, body, title and accident limits when those are confirmed), cars are judged in the order search_listings first returned them, in batches that fit one graph run. Later batches run on later requests and carry the graph's own picks forward. Code does not rank or drop eligible cars to fit a one-request cap.";

export function graphHandoverNote(input: {
  eligibleCount: number;
  inThisRun: number;
  omitted: number;
  maxCars: number;
  batches: number;
  perBatch: number;
}): string {
  if (input.omitted > 0 && input.maxCars > 0 && input.eligibleCount > input.maxCars) {
    return `${input.eligibleCount} cars met the brief's hard limits. This request includes the next ${input.inThisRun} in arrival order (${input.batches} batches of ${input.perBatch}); ${input.omitted} further eligible cars will be judged in later requests, and earlier picks are carried forward. Code does not rank them.`;
  }
  return `${input.eligibleCount} car${input.eligibleCount === 1 ? "" : "s"} met the brief's hard limits. They are judged in arrival-order batches of ${input.perBatch} (the graph's 50-step limit). If more remain after this request, later requests continue and carry the graph's picks forward. Code does not rank them.`;
}

export type GraphHandover = {
  cars: Array<Record<string, unknown>>;
  foundCount: number;
  eligibleCount: number;
  omittedCount: number;
  info: {
    cars_found: number;
    cars_meeting_hard_limits: number;
    cars_in_this_run: number;
    cars_meeting_limits_not_in_this_run: number;
    order_rule: string;
    reason: string;
  } | null;
};

/**
 * Objective brief limits first, then a hard cap in arrival order so F_SHORTLIST / R_SEARCH
 * finish in one or two batches. Code does not rank or prefer a make or model.
 */
export function boundGraphHandover(
  inventory: ReadonlyArray<Record<string, unknown>>,
  opts?: {
    eligibility?: FindEligibilityContext | null;
    factsByVin?: ReadonlyMap<string, FindEligibilityListing>;
    maxCars?: number;
    perBatch?: number;
  },
): GraphHandover {
  const perBatch = opts?.perBatch ?? SHORTLIST_GRAPH_MAX_CARS;
  // A finite maxCars is only for tests or a caller that must shrink a one-shot payload.
  // The live adapter omits it so every eligible car is judged across request hops.
  const maxCars = opts?.maxCars;
  const foundCount = inventory.length;
  const factsByVin = new Map<string, FindEligibilityListing>();
  if (opts?.factsByVin) {
    for (const [vin, facts] of opts.factsByVin) {
      const id = vin.trim().toUpperCase();
      if (id) factsByVin.set(id, facts);
    }
  }
  const eligible = opts?.eligibility
    ? inventory.filter((row) =>
        listingMeetsFindHardConstraints(
          inventoryRowAsEligibility(row, factsByVin.get(vinOf(row))),
          opts.eligibility!,
        ),
      )
    : [...inventory];
  const cars = typeof maxCars === "number" && maxCars > 0 ? eligible.slice(0, maxCars) : [...eligible];
  const omittedCount = Math.max(0, eligible.length - cars.length);
  const info =
    omittedCount > 0 || foundCount !== cars.length || eligible.length > perBatch
      ? {
          cars_found: foundCount,
          cars_meeting_hard_limits: eligible.length,
          cars_in_this_run: cars.length,
          cars_meeting_limits_not_in_this_run: omittedCount,
          order_rule: GRAPH_HANDOVER_ORDER_RULE,
          reason: graphHandoverNote({
            eligibleCount: eligible.length,
            inThisRun: cars.length,
            omitted: omittedCount,
            maxCars: typeof maxCars === "number" && maxCars > 0 ? maxCars : 0,
            batches: GRAPH_HANDOVER_MAX_BATCHES,
            perBatch,
          }),
        }
      : null;
  return { cars, foundCount, eligibleCount: eligible.length, omittedCount, info };
}

/** After hard limits only — the count the search graph is told, not a ranking. */
export function eligibleCountOf(
  inventory: ReadonlyArray<Record<string, unknown>>,
  eligibility?: FindEligibilityContext | null,
): number {
  return boundGraphHandover(inventory, { eligibility }).eligibleCount;
}

/** inventory / attempted_filters / check_evidence from every tool call so far, in arrival order. */
export function loopEvidenceFromItems(items: readonly ResponsesInputItem[]): LoopEvidence {
  const outputs = new Map<string, unknown>();
  for (const item of items) {
    if (item.type === "function_call_output" && typeof item.call_id === "string") outputs.set(item.call_id, item.output);
  }
  const inventory: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const attempted: Array<Record<string, unknown>> = [];
  const checks: LoopEvidence["check_evidence"] = [];
  for (const item of items) {
    if (item.type !== "function_call" || typeof item.name !== "string") continue;
    const callId = typeof item.call_id === "string" ? item.call_id : "";
    if (!outputs.has(callId)) continue;
    const args = parseJson(item.arguments);
    const raw = outputs.get(callId);
    const result = parseJson(raw);
    if (item.name === "search_listings") {
      const rows = isRecord(result) ? (Array.isArray(result.listings) ? result.listings : Array.isArray(result.cars) ? result.cars : []) : [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const filled = withListingKey(row);
        const vin = vinOf(filled);
        if (!vin || seen.has(vin)) continue;
        seen.add(vin);
        inventory.push(filled);
      }
      attempted.push({
        filters: args,
        returned: isRecord(result) && typeof result.returned === "number" ? result.returned : rows.length,
        provider_count: isRecord(result) && typeof result.count === "number" ? result.count : null,
        truncated: isRecord(result) && typeof result.truncated === "boolean" ? result.truncated : null,
        next_page: isRecord(result) && typeof result.nextPage === "number" ? result.nextPage : null,
        error: isRecord(result) && typeof result.error === "string" ? result.error : null,
      });
      continue;
    }
    if (NON_EVIDENCE_TOOLS.has(item.name)) continue;
    checks.push({
      tool: item.name,
      arguments: args,
      result: cut(typeof raw === "string" ? raw : JSON.stringify(raw ?? null), CHECK_EVIDENCE_RESULT_MAX_CHARS),
    });
  }
  return { inventory, attempted_filters: attempted, check_evidence: checks };
}

/** Where batching stands: batch number (0-based), how many cars in arrival order were already shown, and the VINs
 * the graph picked in the previous batch. */
export type ShortlistBatchState = { index: number; offset: number; carried: string[] };

export const FIRST_SHORTLIST_BATCH: ShortlistBatchState = { index: 0, offset: 0, carried: [] };

export type ShortlistBatch = {
  cars: Array<Record<string, unknown>>;
  /** Shown in the request so the graph knows it sees part of the field (null when everything fits one run). */
  info: {
    batch: number;
    cars_total: number;
    cars_in_batch: number;
    cars_not_yet_shown_after_this_batch: number;
    carried_from_earlier_batches: string[];
    final_batch: boolean;
    order_rule: string;
    reason: string;
  } | null;
  final: boolean;
  /** Offset after this batch (where the next batch starts). */
  nextOffset: number;
};

/**
 * The cars of one batch: the carried picks, then the next cars in arrival order, up to the cap. With no more cars
 * than the cap the whole inventory is one run and nothing is added to the request.
 */
export function shortlistBatch(
  inventory: ReadonlyArray<Record<string, unknown>>,
  state: ShortlistBatchState,
  cap = SHORTLIST_GRAPH_MAX_CARS,
  copy?: InventoryBatchCopy,
): ShortlistBatch {
  if (state.index === 0 && inventory.length <= cap) {
    return { cars: [...inventory], info: null, final: true, nextOffset: inventory.length };
  }
  const byVin = new Map(inventory.map((row) => [vinOf(row), row]));
  const carried = state.carried.map((vin) => vin.trim().toUpperCase()).filter((vin) => byVin.has(vin)).slice(0, cap - 1);
  const carriedSet = new Set(carried);
  const fresh: Array<Record<string, unknown>> = [];
  let offset = Math.max(0, state.offset);
  while (offset < inventory.length && fresh.length < cap - carried.length) {
    const row = inventory[offset]!;
    offset += 1;
    if (!carriedSet.has(vinOf(row))) fresh.push(row);
  }
  const cars = [...carried.map((vin) => byVin.get(vin)!), ...fresh];
  const final = offset >= inventory.length;
  return {
    cars,
    final,
    nextOffset: offset,
    info: {
      batch: state.index + 1,
      cars_total: inventory.length,
      cars_in_batch: cars.length,
      cars_not_yet_shown_after_this_batch: inventory.length - offset,
      carried_from_earlier_batches: carried,
      final_batch: final,
      order_rule: copy?.orderRule ?? SHORTLIST_BATCH_ORDER_RULE,
      reason:
        copy?.reason(cap, final) ??
        `More cars passed the search than one shortlist run can judge: a run has 50 steps and F_SHORTLIST v2 spends four steps per car plus eight fixed steps, so at most ${cap} cars go into one run.${final ? " This is the last batch: your choice here is the shortlist." : " Pick the cars worth keeping from this batch with submit_picks; they are carried into the next batch, where you choose again."}`,
    },
  };
}

/**
 * Keys a search graph needs on a listing row to decide what to search next or what to hand over.
 * Dossier text (`record`), URLs, and other bulky fields are not required at search time — later
 * review graphs get those from the code-held inventory, not from search history.
 */
const SEARCH_HISTORY_LISTING_KEYS = [
  "vin",
  "year",
  "make",
  "model",
  "trim",
  "price",
  "price_usd",
  "miles",
  "distance",
  "distanceMiles",
  "distance_mi",
  "radiusCheck",
  "city",
  "state",
  "drivetrain",
  "transmission",
  "fuel",
  "bodyStyle",
  "askingUsd",
  "profitLowUsd",
  "profitMidUsd",
  "profitHighUsd",
  "resaleMidUsd",
  "clearsTarget",
] as const;

const SEARCH_HISTORY_PNL_KEYS = [
  "vin",
  "askingUsd",
  "negotiatedOfferUsd",
  "salesTaxUsd",
  "salesTaxKnown",
  "titleFeeUsd",
  "reconUsd",
  "resaleLowUsd",
  "resaleMidUsd",
  "resaleHighUsd",
  "profitLowUsd",
  "profitMidUsd",
  "profitHighUsd",
  "rankingProfitMidUsd",
  "estimatedDaysToSell",
  "confidence",
  "clearsTarget",
] as const;

/** Top-level search_listings fields the graph needs to avoid a repeat search and to read counts. */
const SEARCH_HISTORY_KEEP_TOP = [
  "query",
  "searched",
  "filters",
  "hardKeys",
  "relaxableKeys",
  "fingerprint",
  "callIndex",
  "duplicateSearch",
  "totalReturned",
  "placeholderPriceRowsIgnored",
  "funnel",
  "funnelWouldKeep",
  "productFiltersWouldDrop",
  "returned",
  "count",
  "providerRawCount",
  "truncated",
  "nextPage",
  "cached",
  "error",
  "message",
  "budgetOnlyDroppedFilters",
  "budgetOnlyNote",
  "relaxHints",
  "searchStrategy",
  "inventoryCount",
  "compCount",
  "providerPriceMaxUsd",
  "compsPriceRange",
] as const;

function pickKnownKeys(row: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!isRecord(row)) return null;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (row[key] !== undefined) out[key] = row[key];
  }
  return Object.keys(out).length ? out : null;
}

export function compactListingHistoryRow(row: unknown): Record<string, unknown> | null {
  return pickKnownKeys(row, SEARCH_HISTORY_LISTING_KEYS);
}

function compactFlipPnlHistoryRow(row: unknown): Record<string, unknown> | null {
  return pickKnownKeys(row, SEARCH_HISTORY_PNL_KEYS);
}

function compactCoverage(value: unknown): unknown {
  if (!isRecord(value)) return value;
  // Keep the coverage note: it is how SERV decides whether more searches are still needed.
  return { ...value };
}

function compactListingRows(rows: unknown[], cap: number): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (out.length >= cap) break;
    const compact = compactListingHistoryRow(row);
    if (compact) out.push(compact);
  }
  return out;
}

function vinOfHistoryRow(row: Record<string, unknown>): string {
  for (const key of ["vin", "id", "car_id", "key"] as const) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim().toUpperCase();
  }
  return "";
}

/**
 * Compact a search_listings (or get_flip_pnl) tool result before a resume or a new-run history
 * sees it. The loop journal keeps the full list; this only shrinks what the graph is sent.
 *
 * `listings` and `cars` become the same first `cap` compact rows (no dossier text or listing URLs).
 * `flipPnl` is capped to those VINs and drops the per-row honesty essay. Counts (`returned`,
 * `count`, `truncated`) stay as they were. A `handover_cap` note says how many cars were left out.
 * Arrival order is preserved. Nothing is invented. Later review graphs still see the full
 * code-held inventory.
 */
/** Max characters of one summarized tool_history result on a new F_SEARCH / R_SEARCH run. */
export const SEARCH_TOOL_HISTORY_SUMMARY_MAX_CHARS = 600;

/**
 * A bounded history row for a new search-graph run: already-tried filters and counts only,
 * not listing tables. Resale#5's third new run was 113,889 characters of raw/compact history
 * and SERV returned an unbilled 502; resumes of a few thousand characters had been fine.
 */
export function summarizeSearchToolHistoryResult(tool: string, output: string): string {
  try {
    const parsed = JSON.parse(output) as unknown;
    if (isRecord(parsed)) {
      const listings = Array.isArray(parsed.listings)
        ? parsed.listings
        : Array.isArray(parsed.cars)
          ? parsed.cars
          : null;
      const summary: Record<string, unknown> = {};
      for (const key of ["ok", "returned", "count", "truncated", "cached", "error", "message"]) {
        if (parsed[key] !== undefined) summary[key] = parsed[key];
      }
      if (isRecord(parsed.handover_cap) && typeof parsed.handover_cap.cars_total === "number") {
        summary.cars_in_result = parsed.handover_cap.cars_total;
      } else if (listings) {
        summary.cars_in_result = listings.length;
      }
      if (parsed.coverage !== undefined) summary.coverage = compactCoverage(parsed.coverage);
      if (Array.isArray(parsed.flipPnl)) summary.flip_pnl_rows = parsed.flipPnl.length;
      if (Object.keys(summary).length) return JSON.stringify(summary);
    }
  } catch {
    /* not JSON — cut below */
  }
  if (output.length <= SEARCH_TOOL_HISTORY_SUMMARY_MAX_CHARS) return output;
  return `${output.slice(0, SEARCH_TOOL_HISTORY_SUMMARY_MAX_CHARS)} [cut at ${SEARCH_TOOL_HISTORY_SUMMARY_MAX_CHARS} characters]`;
}

export function compactSearchListingsToolResult(output: string, cap = SEARCH_LISTINGS_HANDOVER_CAP): string {
  try {
    const parsed = JSON.parse(output) as unknown;
    if (!isRecord(parsed)) return output;
    const listingSource = Array.isArray(parsed.listings)
      ? (parsed.listings as unknown[])
      : Array.isArray(parsed.cars)
        ? (parsed.cars as unknown[])
        : null;
    const hasFlipPnl = Array.isArray(parsed.flipPnl);
    const hasCards = Array.isArray(parsed.cards);
    if (!listingSource && !hasFlipPnl && !hasCards) return output;

    const next: Record<string, unknown> = {};
    for (const key of SEARCH_HISTORY_KEEP_TOP) {
      if (parsed[key] !== undefined) next[key] = parsed[key];
    }
    if (parsed.coverage !== undefined) next.coverage = compactCoverage(parsed.coverage);

    if (listingSource) {
      const compactRows = compactListingRows(listingSource, cap);
      // One car table only — sending `listings` and `cars` as copies doubled the payload.
      next.listings = compactRows;
      if (listingSource.length > compactRows.length) {
        next.handover_cap = {
          cars_total: listingSource.length,
          cars_in_this_handover: compactRows.length,
          cars_not_in_this_handover: listingSource.length - compactRows.length,
          order_rule: "First-seen order from this call. The cap is the 50-step budget, not a ranking.",
        };
      }
      const keptVins = new Set(compactRows.map(vinOfHistoryRow).filter(Boolean));
      if (hasFlipPnl) {
        const compactPnl: Array<Record<string, unknown>> = [];
        for (const row of parsed.flipPnl as unknown[]) {
          const compact = compactFlipPnlHistoryRow(row);
          if (!compact) continue;
          const vin = vinOfHistoryRow(compact);
          if (keptVins.size && vin && !keptVins.has(vin)) continue;
          compactPnl.push(compact);
          if (compactPnl.length >= cap) break;
        }
        next.flipPnl = compactPnl;
      }
    } else if (hasFlipPnl) {
      next.flipPnl = (parsed.flipPnl as unknown[])
        .map(compactFlipPnlHistoryRow)
        .filter((row): row is Record<string, unknown> => row != null)
        .slice(0, cap);
    }
    if (hasCards) {
      next.cards = (parsed.cards as unknown[])
        .map(compactFlipPnlHistoryRow)
        .filter((row): row is Record<string, unknown> => row != null);
    }
    return JSON.stringify(next);
  } catch {
    return output;
  }
}

/** Resume and new-run history use the same compact search_listings payload. */
export function capSearchListingsHandover(output: string, cap = SEARCH_LISTINGS_HANDOVER_CAP): string {
  return compactSearchListingsToolResult(output, cap);
}

/** Compact already-found inventory sent to F_SEARCH / R_SEARCH (same fields as a history row). */
export function compactSearchInventoryRows(rows: readonly unknown[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const compact = compactListingHistoryRow(row);
    if (compact) out.push(compact);
  }
  return out;
}

/** Shrink a get_flip_pnl result: keep the numbers, drop the repeated honesty essay on each card. */
export function compactFlipPnlToolResult(output: string): string {
  return compactSearchListingsToolResult(output, Number.MAX_SAFE_INTEGER);
}

/** VINs the graph picked in a submit_picks call (none for submit_nothing_fits or unreadable arguments). */
export function pickedVins(args: unknown): string[] {
  const parsed = parseJson(args);
  if (!isRecord(parsed) || !Array.isArray(parsed.picks)) return [];
  const out: string[] = [];
  for (const pick of parsed.picks) {
    if (isRecord(pick) && typeof pick.vin === "string" && pick.vin.trim()) out.push(pick.vin.trim().toUpperCase());
  }
  return out;
}

/**
 * A function_call name the graph emitted that is not one of the run's declared tools is mapped to a declared tool
 * only from the declared names themselves: exact case-insensitive match, or the same name after its first word
 * (retrieve_vin_decode -> get_vin_decode) when exactly one declared tool matches. No alias list; otherwise unchanged.
 */
export function declaredToolName(name: string, declared: readonly string[]): string {
  if (declared.includes(name)) return name;
  const lower = name.trim().toLowerCase();
  const exact = declared.filter((tool) => tool.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  const tail = (value: string) => {
    const at = value.indexOf("_");
    return at > 0 ? value.slice(at + 1).toLowerCase() : "";
  };
  const want = tail(lower);
  if (!want) return name;
  const matches = declared.filter((tool) => tail(tool) === want);
  return matches.length === 1 ? matches[0]! : name;
}
