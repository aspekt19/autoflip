/**
 * One way to save a Deal Radar watch: the watch form (POST /api/radar/searches) and the Resale
 * result's "Watch with Deal Radar" offer both end here, so plan limits, the test-mode pause and the
 * criteria shape are the same for every watch.
 */
import { randomUUID } from "node:crypto";
import { findEligibilityContextFrom } from "@/domain/find-hard-eligibility";
import type { SavedSearch, WatchCriteria } from "@/domain/radar-watch";
import type { ShopperBrief } from "@/domain/shopper-brief";
import type { Kv } from "@/io/kv";
import { allowance } from "@/server/plan-book";
import { normalizeCriteria } from "@/server/radar-normalize-criteria";
import { getRadarTestMode, listSearches, saveSearches } from "@/server/radar-store";
import { RADAR_RESALE_DEFAULT_TARGET_USD } from "@/server/radar-resale";

export type CreateRadarWatchResult =
  | { ok: true; search: SavedSearch; created: boolean }
  | { ok: false; status: number; body: Record<string, unknown> };

export async function createRadarWatch(
  kv: Kv,
  input: {
    ownerId: string;
    name: string;
    mode: "personal" | "flip";
    criteria: WatchCriteria;
    radiusMiles: number | null;
    /** Reuse the owner's watch with the same origin search instead of saving a duplicate. */
    dedupeByOrigin?: boolean;
  },
): Promise<CreateRadarWatchResult> {
  const radarTestMode = await getRadarTestMode(kv);
  if (radarTestMode.status !== "armed") {
    return {
      ok: false,
      status: 423,
      body: {
        error: "radar_test_paused",
        message: "Deal Radar is globally paused after the one test notification. An admin must re-arm the next test notification first.",
      },
    };
  }
  const searches = await listSearches(kv);
  const mine = searches.filter((item) => item.ownerId === input.ownerId);
  const criteria = normalizeCriteria(input.criteria, input.mode, input.radiusMiles);
  if (input.dedupeByOrigin && criteria.originSearchId) {
    const existing = mine.find((item) => item.mode === input.mode && item.criteria.originSearchId === criteria.originSearchId);
    if (existing) {
      const updated: SavedSearch = { ...existing, criteria: { ...existing.criteria, minProfitUsd: criteria.minProfitUsd } };
      await saveSearches(kv, searches.map((item) => (item.id === existing.id ? updated : item)));
      return { ok: true, search: updated, created: false };
    }
  }
  const totalEnabled = mine.filter((item) => item.enabled).length;
  const allowed = await allowance(kv, input.ownerId, totalEnabled);
  if (!allowed.ok) {
    return {
      ok: false,
      status: 402,
      body: {
        error: allowed.code === "plan_required" ? "plan_required" : "plan_limit",
        message: allowed.message,
        redirect: "/pricing?from=watch",
      },
    };
  }
  const watchLimit = allowed.limits.watchLimit;
  if (mine.length >= watchLimit) {
    return {
      ok: false,
      status: 403,
      body: {
        error: "limit",
        message: `This plan can save up to ${watchLimit} watched searches (Find or Resale).`,
        redirect: "/pricing?from=watch",
      },
    };
  }
  const search: SavedSearch = {
    id: randomUUID(),
    ownerId: input.ownerId,
    name: (input.name || "Saved search").slice(0, 80),
    mode: input.mode,
    criteria,
    createdAt: new Date().toISOString(),
    enabled: true,
    preset: false,
    lastCheckedAt: null,
    pauseReason: null,
  };
  searches.push(search);
  await saveSearches(kv, searches);
  return { ok: true, search, created: true };
}

/**
 * Watch criteria for a Resale brief the shopper confirmed: the same budget, location and hard
 * limits the chat used, plus the minimum profit. Built on the server from the saved session.
 */
export function resaleWatchCriteriaFromBrief(
  brief: ShopperBrief,
  input: { sessionId: string; minProfitUsd?: number | null },
): { ok: true; criteria: WatchCriteria; radiusMiles: number | null; name: string } | { ok: false; message: string } {
  const ctx = findEligibilityContextFrom({ brief });
  const budget = ctx.budgetUsd;
  if (budget == null || budget <= 1) return { ok: false, message: "This Resale brief has no budget, so there is nothing to watch." };
  const zip = brief.zip?.trim() || "";
  if (!zip) return { ok: false, message: "This Resale brief has no ZIP code. Deal Radar needs a location to watch." };
  const target =
    typeof input.minProfitUsd === "number" && Number.isFinite(input.minProfitUsd) && input.minProfitUsd > 0
      ? Math.round(input.minProfitUsd)
      : RADAR_RESALE_DEFAULT_TARGET_USD;
  const radius = ctx.maxRadiusMi != null && ctx.maxRadiusMi > 0 ? Math.round(ctx.maxRadiusMi) : 50;
  const makes = ctx.preferredMakes ?? [];
  const make = makes.length === 1 && !ctx.openToOtherMakes ? makes[0] : undefined;
  const body = ctx.bodyStyle?.trim() || undefined;
  const criteria: WatchCriteria = {
    priceMax: Math.round(budget),
    zip,
    radiusMiles: radius,
    bodyStyle: body,
    yearMin: ctx.yearMin ?? undefined,
    yearMax: ctx.yearMax ?? undefined,
    milesMax: ctx.milesMax ?? undefined,
    make,
    minProfitUsd: target,
    repairAbility: "unknown",
    freeText: brief.summary?.slice(0, 500) || undefined,
    notes: brief.summary?.slice(0, 500) || undefined,
    criteriaParseSource: "serv",
    criteriaResponseId: null,
    criteriaOrigin: "resale",
    originSearchId: input.sessionId,
    resaleBrief: brief,
  };
  const name = `Resale: ${body ? `${body} ` : ""}under $${Math.round(budget).toLocaleString("en-US")} · profit ≥ $${target.toLocaleString("en-US")}`;
  return { ok: true, criteria, radiusMiles: radius, name };
}
