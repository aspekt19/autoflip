/**
 * Remap pre-serv_skipped Radar alerts whose stored copy was a SERV skip
 * but status stayed "new" / "opened".
 */

import type { WatchAlert } from "./radar-watch";

/** Why text patterns from the pre-fix path that meant SERV said skip. */
export function looksLikeLegacyServSkip(why: string): boolean {
  const text = why.trim();
  if (/^Reviewed — skipped:/i.test(text)) return true;
  if (/Review note \(does not cancel this alert\)/i.test(text)) return true;
  return false;
}

/**
 * Pre-rule alerts that were raised on the code price rating alone because SERV was not available (live Radar, Dec 1:
 * "SERV was not available for this run; this alert uses the code price rating only"). SERV decides alerts; such a row
 * is a car SERV did not review, never an alert.
 */
export function looksLikeLegacyCodeOnlyAlert(why: string): boolean {
  return /uses the code price rating only/i.test(why);
}

/**
 * Read-time status normalization: keep buyer dismissals as skipped;
 * promote legacy SERV-skip wording to serv_skipped.
 */
export function remapLegacyServSkipAlert<T extends Pick<WatchAlert, "status" | "why">>(
  alert: T,
): T {
  if (alert.status === "skipped" || alert.status === "serv_skipped" || alert.status === "not_reviewed") {
    return alert;
  }
  if ((alert.status === "new" || alert.status === "opened") && looksLikeLegacyServSkip(alert.why)) {
    return { ...alert, status: "serv_skipped" };
  }
  if ((alert.status === "new" || alert.status === "opened") && looksLikeLegacyCodeOnlyAlert(alert.why)) {
    return { ...alert, status: "not_reviewed" };
  }
  return alert;
}

/**
 * When the next daily check will run for this owner, or why none will (live Radar, Dec 1: "Next run" showed a time
 * while the only watch was paused and the test safety stop was on).
 */
export function radarNextRunFor(input: {
  enabledWatches: number;
  trialStopped: boolean;
  requiresPlan: boolean;
  nextDailyIso: string;
}): { nextRunAt: string | null; nextRunNote: string | null } {
  if (input.trialStopped) return { nextRunAt: null, nextRunNote: "Not scheduled: test monitoring is stopped." };
  if (input.requiresPlan) return { nextRunAt: null, nextRunNote: "Not scheduled: no active Radar plan." };
  if (input.enabledWatches === 0) return { nextRunAt: null, nextRunNote: "Not scheduled: every watch is paused." };
  return { nextRunAt: input.nextDailyIso, nextRunNote: null };
}

export function remapLegacyServSkipAlerts<T extends Pick<WatchAlert, "status" | "why">>(
  alerts: T[],
): T[] {
  return alerts.map(remapLegacyServSkipAlert);
}

/**
 * Last-run "new alerts" count after legacy SERV-skip remap.
 * Prefer this over stored perSearch.alertsSent, which counted pre-fix skip rows as alerts.
 */
export function countNewRadarAlertsInWindow<
  T extends Pick<WatchAlert, "ownerId" | "searchId" | "status" | "createdAt">,
>(
  alerts: T[],
  input: { ownerId: string; searchIds: Set<string>; startedAt: string },
): number {
  return alerts.filter(
    (alert) =>
      alert.ownerId === input.ownerId &&
      input.searchIds.has(alert.searchId) &&
      (alert.status === "new" || alert.status === "opened") &&
      alert.createdAt >= input.startedAt,
  ).length;
}
