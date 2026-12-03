/**
 * Flip screening (live Flip 10, owner t755u): the model sees EVERY eligible car of the search in ONE call, as a
 * compact table, and chooses the shortlist the review graph decides on — freely, with a written reason for each car
 * and a note on why the rest were left out. The decide graph (v4) takes at most five cars per call (fixed slots), so
 * it cannot read a whole market; this step can (BASE_MODEL, 1M context).
 *
 * Code decides nothing here. It builds the table from computed facts (no ranking, no filtering beyond the hard
 * limits already applied), and it validates the answer: every key must be one of the table's cars. A key that is
 * not is ignored and reported, never replaced. A screen with no valid key fails, and the caller says so.
 */
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import { applyConfirmedProfitTargetLimit, confirmedProfitTargetMissReason, profitAtOffer, type ConfirmedProfitTargetDrop } from "@/domain/resale-chat-card";
import { runServ, type ServDeps, type ServResult } from "@/server/serv/run";
import { configuredGraphId } from "@/server/serv/graph-registry";
import { R_SCREEN_ITEM_CAP } from "@/server/serv/graph-batch-caps";

/** The screen asks for 5 to 10 cars; the schema caps the list at this many. */
export const RESALE_SCREEN_MAX_SHORTLIST = 10;
/** Above this many eligible cars the table is cut (in the search agent's order) and the note says how many. */
export const RESALE_SCREEN_MAX_ROWS = 1_500;

/** Rows in one R_SCREEN graph run (2 steps per car; 20 cars need 52 steps). Timing safety, not judgment. */
export const RESALE_SCREEN_GRAPH_MAX_ROWS = R_SCREEN_ITEM_CAP.cap;

/** The table cap for this call: the graph's step budget when R_SCREEN is configured, else the model-path cap. */
export function resaleScreenRowCap(env: Record<string, string | undefined> = process.env): number {
  return configuredGraphId("R_SCREEN", env) ? RESALE_SCREEN_GRAPH_MAX_ROWS : RESALE_SCREEN_MAX_ROWS;
}

export const RESALE_SCREEN_COLUMNS = [
  "key (VIN)",
  "year",
  "make",
  "model",
  "trim",
  "ask_usd",
  "miles",
  "distance_mi",
  "profit_low_at_ask_usd",
  "profit_mid_at_ask_usd",
  "profit_high_at_ask_usd",
  "similar_cars_compared",
  "accidents",
  "owners",
  "title",
  "drivetrain",
  "body_class (VIN decode)",
  "curb_weight_lb (VIN decode)",
  "wheelbase_in (VIN decode)",
  "seats (VIN decode)",
  "weight_class (VIN decode)",
] as const;

const cell = (v: string | number | null | undefined): string => {
  if (v == null || v === "") return "?";
  return String(v).replace(/[|\n\r]+/g, " ").trim() || "?";
};

/** One line per car, the columns above, "?" for unknown. Copied facts only. */
export function resaleScreenLine(r: ResaleCandidatePnl): string {
  const l = r.listing;
  const id = l.vehicleIdentity ?? null;
  const size = id?.size ?? null;
  // Profit at the asking price, the same basis the decide graph reads (not the profit math's assumed discount).
  const atAsk = profitAtOffer(r, r.askingUsd);
  return [
    r.vin.toUpperCase(),
    l.year,
    l.make,
    l.model,
    l.trim,
    r.askingUsd,
    l.miles,
    l.distanceMiles == null ? null : Math.round(l.distanceMiles),
    atAsk.profitLowUsd,
    atAsk.profitMidUsd,
    atAsk.profitHighUsd,
    r.compCount,
    l.accidentCount,
    l.ownerCount,
    l.titleBrand ?? null,
    l.drivetrain,
    id?.bodyClass ?? null,
    size?.curbWeightLb ?? null,
    size?.wheelbaseIn ?? null,
    size?.seats ?? null,
    size?.gvwrClass ?? null,
  ]
    .map(cell)
    .join("|");
}

/** One car as a named object, same facts as the table line. Graph scripts read `cars` as an array, not a TSV string. */
export function resaleScreenCarObject(r: ResaleCandidatePnl): Record<string, string | number | null> {
  const l = r.listing;
  const id = l.vehicleIdentity ?? null;
  const size = id?.size ?? null;
  const atAsk = profitAtOffer(r, r.askingUsd);
  const num = (v: number | null | undefined): number | null => (v == null || !Number.isFinite(v) ? null : v);
  return {
    key: r.vin.toUpperCase(),
    year: num(l.year),
    make: l.make ?? null,
    model: l.model ?? null,
    trim: l.trim ?? null,
    ask_usd: num(r.askingUsd),
    miles: num(l.miles),
    distance_mi: l.distanceMiles == null ? null : Math.round(l.distanceMiles),
    profit_low_at_ask_usd: num(atAsk.profitLowUsd),
    profit_mid_at_ask_usd: num(atAsk.profitMidUsd),
    profit_high_at_ask_usd: num(atAsk.profitHighUsd),
    similar_cars_compared: num(r.compCount),
    accidents: num(l.accidentCount),
    owners: num(l.ownerCount),
    title: l.titleBrand ?? null,
    drivetrain: l.drivetrain ?? null,
    body_class: id?.bodyClass ?? null,
    curb_weight_lb: num(size?.curbWeightLb),
    wheelbase_in: num(size?.wheelbaseIn),
    seats: num(size?.seats),
    weight_class: size?.gvwrClass ?? null,
  };
}

/** The confirmed brief's facts for the screen, copied from the brief and search input. Null means not set. */
export type ResaleScreenBrief = {
  reseller_words: string | null;
  budget_usd: number | null;
  zip: string | null;
  radius_mi: number | null;
  /** The reseller's own profit floor; null when they set none (no target to reach). */
  profit_target_usd: number | null;
  as_is: boolean;
  repair_ability: string | null;
  sell_within_days: number | null;
};

export type ResaleScreenPick = { key: string; reason: string };

export type ResaleScreenOutcome =
  | {
      ok: true;
      /** Cars in the table the model read. */
      read: number;
      eligible: number;
      shortlist: ResaleScreenPick[];
      others: string;
      /** Keys the model returned that are not in the table (ignored, never replaced). */
      ignoredKeys: string[];
      /** Cars the graph shortlisted that code dropped for the confirmed profit-target hard limit. */
      droppedForTarget: ConfirmedProfitTargetDrop[];
      responseId: string | null;
      model: string;
      durationMs: number;
    }
  | {
      ok: false;
      read: number;
      eligible: number;
      reason: string;
      responseId: string | null;
      model: string | null;
      durationMs: number;
      /** Set when the graph's shortlist was usable but every car's known high-end profit is below the confirmed target. */
      limit?: "profit_target";
      droppedForTarget?: ConfirmedProfitTargetDrop[];
    };

export type ResaleScreenRunner = (
  input: { user: string },
  deps: ServDeps,
) => Promise<ServResult>;

/**
 * R_SCREEN v2 is a no-tool text graph: it reads `shopper` (plain-language brief) and `cars`,
 * and replies in reply_format. Resale#8 already finished without an evidence pause. The shared
 * evidence-round helper (graph-evidence-round.ts) is not wired here; a new screen graph would
 * be required before this desk can request VIN / recall / comps checks itself.
 */
export function buildResaleScreenInput(
  rows: readonly ResaleCandidatePnl[],
  shopperWords: string | null,
  cap: number = resaleScreenRowCap(),
  batch?: {
    cars_total: number;
    cars_not_yet_shown_after_this_batch: number;
    carried_from_earlier_batches: string[];
    final_batch: boolean;
  } | null,
  evidence?: { rows: readonly unknown[]; note: string } | null,
  brief?: ResaleScreenBrief | null,
) {
  const table = rows.slice(0, cap);
  const user: Record<string, unknown> = {
    task: "Choose the shortlist for the final decision (5 to 10 cars, or all when fewer), each with a reason; then say why the others were left out.",
    shopper: shopperWords ?? "No shopper text was given.",
    columns: RESALE_SCREEN_COLUMNS.join("|"),
    table: table.map(resaleScreenLine).join("\n"),
    cars: configuredGraphId("R_SCREEN")
      ? table.map(resaleScreenCarObject)
      : table.map(resaleScreenLine).join("\n"),
    // The confirmed brief's structured facts (R_TRIAGE gets the same brief): without them the graph judged every
    // car against a profit target it was never given (live Resale run_81d82c7cb1374d3e8ebd, resp_5ac1b7c0).
    confirmed_brief: JSON.stringify(brief ?? null),
    profit_target_usd: brief?.profit_target_usd ?? null,
    unknown: "? means unknown: no reported accident is not proof of a clean history.",
    // One copy of the evidence, under the field the R_SCREEN prompt names (a second copy doubled a 331 KB request).
    check_evidence: evidence?.rows ?? [],
    evidence_note:
      evidence?.note ??
      "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.",
  };
  if (batch) {
    user.screen_batch = {
      ...batch,
      cars_in_batch: table.length,
      order_rule: "Cars are batched in the search agent's arrival order. Code does not rank them.",
      reason: batch.final_batch
        ? `R_SCREEN spends two steps per car and a run stops at 50 steps, so at most ${cap} cars go into one run. This is the last batch: your shortlist here is the result.`
        : `R_SCREEN spends two steps per car and a run stops at 50 steps, so at most ${cap} cars go into one run. Your shortlist is carried into the next batch, where you choose again.`,
    };
  }
  return { table, user: JSON.stringify(user) };
}

const servResponseId = (res: ServResult): string | null => {
  const id = (res.proof?.openserv as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
};

export async function runResaleScreen(input: {
  rows: readonly ResaleCandidatePnl[];
  shopperWords: string | null;
  servKey: string;
  servBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  run?: ResaleScreenRunner;
  evidence?: { rows: readonly unknown[]; note: string } | null;
  brief?: ResaleScreenBrief | null;
}): Promise<ResaleScreenOutcome> {
  const started = Date.now();
  const cap = resaleScreenRowCap();
  const eligible = input.rows.length;
  const run = input.run ?? ((body, deps) => runServ("resale_screen", body, deps));
  const deps = { apiKey: input.servKey, baseUrl: input.servBaseUrl, fetch: input.fetchImpl, timeoutMs: input.timeoutMs };
  // When the R_SCREEN graph is on, a field larger than the step-budget cap is sent in arrival-order batches,
  // carrying the graph's shortlist into the next batch. The model path keeps one call (cap 1,500).
  let offset = 0;
  let carried: ResaleCandidatePnl[] = [];
  let last: { table: ResaleCandidatePnl[]; res: ServResult } | null = null;
  const byVin = new Map(input.rows.map((row) => [row.vin.toUpperCase(), row]));
  while (true) {
    const room = Math.max(1, cap - carried.length);
    const fresh = input.rows.slice(offset, offset + room);
    offset += fresh.length;
    const batchRows = [...carried, ...fresh];
    const remaining = input.rows.length - offset;
    const batchInfo =
      input.rows.length > cap
        ? {
            cars_total: input.rows.length,
            cars_not_yet_shown_after_this_batch: remaining,
            carried_from_earlier_batches: carried.map((row) => row.vin.toUpperCase()),
            final_batch: remaining === 0,
          }
        : null;
    const { table, user } = buildResaleScreenInput(batchRows, input.shopperWords, cap, batchInfo, input.evidence, input.brief);
    let res: ServResult;
    try {
      res = await run({ user }, deps);
    } catch (error) {
      return { ok: false, read: table.length, eligible, reason: `the screening call failed (${error instanceof Error ? error.message : "error"})`, responseId: null, model: null, durationMs: Date.now() - started };
    }
    last = { table, res };
    if (!res.ok || remaining === 0) break;
    // Parse this batch only to carry keys; the last batch's full parse below is the published result.
    let parsed: { shortlist?: unknown };
    try {
      parsed = JSON.parse(res.text) as typeof parsed;
    } catch {
      break;
    }
    const allowed = new Set(table.map((r) => r.vin.toUpperCase()));
    const next: ResaleCandidatePnl[] = [];
    for (const item of Array.isArray(parsed.shortlist) ? parsed.shortlist : []) {
      const key = String((item as { key?: unknown })?.key ?? "").trim().toUpperCase().replace(/^VIN:/, "");
      const row = byVin.get(key);
      if (row && allowed.has(key) && !next.some((r) => r.vin.toUpperCase() === key)) next.push(row);
      if (next.length >= cap - 1) break;
    }
    carried = next;
  }
  if (!last) return { ok: false, read: 0, eligible, reason: "the screening call did not run", responseId: null, model: null, durationMs: Date.now() - started };
  const { table, res } = last;
  const durationMs = Date.now() - started;
  if (!res.ok) {
    const why = res.transportErrorClass === "timeout" ? `it timed out after ${(durationMs / 1000).toFixed(1)} s (limit ${(input.timeoutMs / 1000).toFixed(1)} s)` : `${res.error}${res.status ? ` (HTTP ${res.status})` : ""}`;
    return { ok: false, read: table.length, eligible, reason: `the screening call did not answer: ${why}`, responseId: servResponseId(res), model: null, durationMs };
  }
  let parsed: { shortlist?: unknown; others?: unknown };
  try {
    parsed = JSON.parse(res.text) as typeof parsed;
  } catch {
    return { ok: false, read: table.length, eligible, reason: "the screening answer could not be read", responseId: servResponseId(res), model: res.model, durationMs };
  }
  const allowed = new Set(table.map((r) => r.vin.toUpperCase()));
  const seen = new Set<string>();
  const shortlist: ResaleScreenPick[] = [];
  const ignoredKeys: string[] = [];
  for (const item of Array.isArray(parsed.shortlist) ? parsed.shortlist : []) {
    const key = String((item as { key?: unknown })?.key ?? "").trim().toUpperCase().replace(/^VIN:/, "");
    const reason = String((item as { reason?: unknown })?.reason ?? "").trim();
    if (!allowed.has(key)) {
      if (key) ignoredKeys.push(key);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    shortlist.push({ key, reason: reason || "No reason given." });
    if (shortlist.length >= RESALE_SCREEN_MAX_SHORTLIST) break;
  }
  if (!shortlist.length) {
    return {
      ok: false,
      read: table.length,
      eligible,
      reason: ignoredKeys.length ? `none of the ${ignoredKeys.length} cars the screening named is in the table` : "the screening named no car",
      responseId: servResponseId(res),
      model: res.model,
      durationMs,
    };
  }
  const targetUsd = input.brief?.profit_target_usd ?? null;
  const limited = applyConfirmedProfitTargetLimit(shortlist, (key) => byVin.get(key), targetUsd);
  if (!limited.kept.length && limited.dropped.length) {
    return {
      ok: false,
      read: table.length,
      eligible,
      reason: confirmedProfitTargetMissReason(limited.dropped[0]!.targetUsd, limited.dropped),
      responseId: servResponseId(res),
      model: res.model,
      durationMs,
      limit: "profit_target",
      droppedForTarget: limited.dropped,
    };
  }
  return {
    ok: true,
    read: table.length,
    eligible,
    shortlist: limited.kept,
    others: typeof parsed.others === "string" ? parsed.others.trim() : "",
    ignoredKeys,
    droppedForTarget: limited.dropped,
    responseId: servResponseId(res),
    model: res.model,
    durationMs,
  };
}

/** The screening in plain words for the review note and the trail. */
export function resaleScreenTargetMiss(s: ResaleScreenOutcome | null | undefined): s is Extract<ResaleScreenOutcome, { ok: false }> & { limit: "profit_target"; droppedForTarget: ConfirmedProfitTargetDrop[] } {
  return Boolean(s && !s.ok && s.limit === "profit_target" && (s.droppedForTarget?.length ?? 0) > 0);
}

export function resaleScreenNote(s: ResaleScreenOutcome): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const drops = s.droppedForTarget ?? [];
  const dropNote =
    drops.length === 0
      ? ""
      : ` Code dropped ${drops.length} shortlisted car${drops.length === 1 ? "" : "s"} under the confirmed profit-target hard limit: ${drops.map((d) => `${d.key} ${d.line[0].toLowerCase()}${d.line.slice(1)}`).join(" ")}`;
  if (!s.ok) {
    if (s.limit === "profit_target") return `${s.reason}${dropNote} The screening read ${s.read} eligible cars in ${secs(s.durationMs)}.`;
    return `The screening model was given all ${s.read} eligible cars in one call but gave no usable shortlist: ${s.reason}.`;
  }
  const cut = s.eligible > s.read ? ` (the table holds ${s.read} cars, so ${s.eligible - s.read} of the ${s.eligible} eligible cars were not in it)` : "";
  const ignored = s.ignoredKeys.length ? ` ${s.ignoredKeys.length} id${s.ignoredKeys.length === 1 ? "" : "s"} it named ${s.ignoredKeys.length === 1 ? "is" : "are"} not in the table and ${s.ignoredKeys.length === 1 ? "was" : "were"} ignored.` : "";
  return `The screening model read all ${s.read} eligible cars in one call${cut} and chose ${s.shortlist.length + drops.length} for the final decision, each with its own reason, in ${secs(s.durationMs)}.${ignored}${dropNote}`;
}
