import { honestRadarNotReviewedWhy } from "@/domain/radar-not-reviewed-why";
import { ASSUMPTIONS } from "@/domain/assumptions";
import { nextDailyRadarRunIso } from "@/domain/plans";
import { filterProofRecordsForOwner } from "@/domain/decision-proof-record";
import { journalFromRadarActivity } from "@/domain/radar-activity-journal";
import {
  countNewRadarAlertsInWindow,
  radarNextRunFor,
  remapLegacyServSkipAlerts,
} from "@/domain/radar-legacy-skip";
import { getKv } from "@/io/kv";
import {
  effectiveRadarLimits,
  pauseWatchesRequiringPlan,
  plansFor,
} from "@/server/plan-book";
import { getRadarTestMode, listAlerts, listRuns, listSearches, radarRunVisibleToOwner, saveAlerts, saveSearches, seenVins } from "@/server/radar-store";
import { seenStorageKey } from "@/domain/radar-watch";
import { isDemoUser, requireVerifiedAccountForRadar } from "@/server/session";
import { isRadarTestModeEnabled, readRadarTestModeState } from "@/server/radar-test-mode";

export const dynamic = "force-dynamic";

export async function GET() {
  const access = await requireVerifiedAccountForRadar();
  if (!access.ok) return access.response;
  const id = access.id;
  const kv = getKv();
  const [rawSearches, rawAlerts, runs, radarTestMode, safety] = await Promise.all([
    listSearches(kv),
    listAlerts(kv),
    listRuns(kv),
    getRadarTestMode(kv),
    // The same safety reader the daily cron and Run now use (live Radar, Dec 1: the cron stopped on the 3-cycle test
    // limit on Nov 29 and 30, but the page never said so and offered Resume and Run now).
    readRadarTestModeState(kv),
  ]);
  const plans = await plansFor(kv, id);
  const paused = pauseWatchesRequiringPlan(rawSearches, id, plans);
  if (paused.changed) {
    await saveSearches(kv, paused.searches);
  }
  const searches = paused.searches;
  const alerts = remapLegacyServSkipAlerts(rawAlerts);
  // Persist remapped statuses once so later reads stay consistent without re-detecting copy.
  if (alerts.some((row, i) => row.status !== rawAlerts[i]?.status)) {
    await saveAlerts(kv, alerts);
  }
  const mine = searches.filter((item) => item.ownerId === id);
  const limits = effectiveRadarLimits(plans);
  const mySearchIds = new Set(mine.map((item) => item.id));
  // Rows of watches the owner has deleted stay stored but are not shown as live items (live Radar, Dec 1: five
  // "Not reviewed … will retry on next Check" rows were from a watch deleted weeks earlier; nothing will retry them).
  const ownRows = alerts.filter((item) => item.ownerId === id);
  const liveRows = ownRows.filter((item) => mySearchIds.has(item.searchId));
  const fromDeletedWatches = ownRows.length - liveRows.length;
  const myAlerts = liveRows.filter((item) => item.status === "new" || item.status === "opened");
  /** SERV radar_review skip only — not buyer/Telegram dismissals (status skipped). */
  const myServSkipped = liveRows.filter((item) => item.status === "serv_skipped");
  const myNotReviewed = liveRows.filter((item) => item.status === "not_reviewed");
  /** Resale watch: profit reaches the target but the review did not confirm it (never an alert). */
  const myCandidates = liveRows.filter((item) => item.status === "candidate").slice(0, 12);
  const myRuns = runs.filter((run) => radarRunVisibleToOwner(run, id, mySearchIds));
  const lastRun = myRuns[0] ?? null;
  const intervalHours = 24;
  const trialStopped = isRadarTestModeEnabled() && safety.stopped;
  const { nextRunAt, nextRunNote } = radarNextRunFor({
    enabledWatches: mine.filter((item) => item.enabled).length,
    trialStopped,
    requiresPlan: !effectiveRadarLimits(plans).paid,
    nextDailyIso: nextDailyRadarRunIso(),
  });

  const lastRunListings = new Map((lastRun?.perSearch ?? []).map((row) => [row.searchId, row.listings]));
  const listingCounts = await Promise.all(
    mine.map(async (search) => {
      const seen = await seenVins(kv, seenStorageKey(search.id, search.criteria));
      // Test-mode checks leave the seen book empty so candidates stay eligible; the last
      // run's listing count still has to show on this page after Run now.
      const fromLastRun = lastRunListings.get(search.id) ?? 0;
      return { searchId: search.id, listingsSeen: Math.max(seen.size, fromLastRun) };
    }),
  );
  const lastCheckedAt = mine.reduce<string | null>((latest, search) => {
    const at = search.lastCheckedAt;
    if (!at) return latest;
    if (!latest || at > latest) return at;
    return latest;
  }, null);

  return Response.json({
    demo: isDemoUser(id),
    isAdmin: access.isAdmin,
    radarTestMode,
    searches: mine,
    alerts: myAlerts,
    /** SERV radar_review skip — Reviewed — skipped (not buyer dismissals). */
    skippedReviews: myServSkipped,
    /** Decision map existed but this VIN had neither alert nor skip. */
    // "will retry on next Check" is only true while a check is scheduled.
    notReviewed: myNotReviewed.map((row) => ({
      ...row,
      why: honestRadarNotReviewedWhy(row.why, Boolean(nextRunAt)),
    })),
    candidates: myCandidates,
    lastRunAt: lastRun?.finishedAt ?? lastCheckedAt ?? null,
    nextRunAt,
    nextRunNote,
    fromDeletedWatches,
    trialStopped,
    trialStopMessage: trialStopped ? safety.message : null,
    intervalHours,
    listingCounts,
    /** Paid plan watch cap (0 when no plan). Free radar removed. */
    watchLimit: limits.watchLimit,
    planId: limits.paid ? limits.id : null,
    planName: limits.paid ? limits.name : null,
    planIntervalHours: limits.paid ? limits.intervalHours : null,
    requiresPlan: !limits.paid,
    maxServPerSearch: ASSUMPTIONS.radarMaxServPerSearch,
    emailConfigured: false,
    emailNote: "Email alerts are not configured in this deployment. New matches appear on this page only.",
    activity: lastRun
      ? (() => {
          const servActivity = (lastRun.servActivity ?? []).filter((row) => {
            if (mySearchIds.has(row.searchId)) return true;
            // Shared radar_guard is stamped with the first search id in the cycle —
            // still show it to every owner who had a search in this run.
            if (
              row.profile === "radar_guard" &&
              (lastRun.ownerIds ?? []).includes(id) &&
              (lastRun.searchIds ?? []).some((searchId) => mySearchIds.has(searchId))
            ) {
              return true;
            }
            return false;
          });
          const minePerSearch = (lastRun.perSearch ?? []).filter((row) => mySearchIds.has(row.searchId));
          const ownerListings =
            minePerSearch.length > 0
              ? minePerSearch.reduce((sum, row) => sum + row.listings, 0)
              : lastRun.listings;
          // Derive from remapped alert rows (or SERV alert decisions) — never prefer
          // perSearch.alertsSent, which counted legacy SERV-skip rows as alerts.
          const hasDecisionLabels = servActivity.some(
            (row) => row.decision === "alert" || row.decision === "skip",
          );
          const servAlerted = hasDecisionLabels
            ? servActivity.filter((row) => row.decision === "alert").length
            : servActivity.filter((row) => row.alerted).length;
          const remappedInWindow = countNewRadarAlertsInWindow(alerts, {
            ownerId: id,
            searchIds: mySearchIds,
            startedAt: lastRun.startedAt,
          });
          // When SERV labeled decisions exist, trust those; otherwise remapped window rows.
          const ownerAlerts = hasDecisionLabels ? servAlerted : remappedInWindow;
          // Keep Flip explanation notes only once, and only when they apply to this owner.
          const ownerNotes = Array.from(
            new Set(
              (lastRun.notes ?? []).filter((note) => {
                if (/Flip explanation unavailable/i.test(note)) {
                  return mine.some((search) => search.mode === "flip");
                }
                return true;
              }),
            ),
          );
          return {
            runId: lastRun.id,
            startedAt: lastRun.startedAt,
            finishedAt: lastRun.finishedAt,
            alertsSent: ownerAlerts,
            listings: ownerListings,
            servActivity,
            decisionJournal: journalFromRadarActivity(servActivity, {
              notes: ownerNotes,
              startedAt: lastRun.startedAt,
              filterBreakdown: lastRun.filterBreakdown ?? null,
            }),
            proofRecords: filterProofRecordsForOwner(lastRun.proofRecords, {
              ownerId: id,
              searchIds: mySearchIds,
            }),
            notes: ownerNotes,
          };
        })()
      : null,
  });
}
