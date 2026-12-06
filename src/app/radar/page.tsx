"use client";

import Link from "next/link";
import type { DecisionProof } from "@/domain/decision-note";
import { CoverageLine } from "@/components/CoverageNote";
import { DecisionNote } from "@/components/DecisionNote";
import { DecisionRecordList } from "@/components/DecisionRecord";
import { PriceBadgeView } from "@/components/PriceBadge";
import { ResaleDecisionJournalView } from "@/components/ResaleDecisionJournal";
import type { DecisionProofRecord } from "@/domain/decision-proof-view";
import type { PriceBadge } from "@/domain/price-badge";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { SignInGate } from "@/components/SignInGate";
import { formatUsd, watchLimitText } from "@/domain/format";
import { buyerDistanceText } from "@/domain/geo";
import { renderStructuredOffer } from "@/domain/structured-offer";
import { criteriaSourceLine, criteriaSourceTechnicalLine, watchCriteriaSummary } from "@/domain/radar-criteria-provenance";
import { buildRadarReportPayload } from "@/domain/radar-report-handoff";
import { buyerSafeResaleJournalText } from "@/domain/resale-journal-copy";
import { honestRadarNotReviewedWhy } from "@/domain/radar-not-reviewed-why";
import type { RadarResaleNumbers, WatchCriteria } from "@/domain/radar-watch";
import type { Mode } from "@/domain/types";

function RadarInner() {
  const params = useSearchParams();
  const [busyVin, setBusyVin] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  const [searches, setSearches] = useState<
    Array<{
      id: string;
      name: string;
      mode: string;
      criteria: WatchCriteria;
      enabled: boolean;
      preset: boolean;
      lastCheckedAt: string | null;
      pauseReason?: "requires_plan" | null;
    }>
  >([]);
  const [alerts, setAlerts] = useState<
    Array<{
      id: string;
      vin: string;
      why: string;
      createdAt: string;
      mode: string;
      priceUsd: number;
      miles: number | null;
      distanceMiles?: number | null;
      radiusCheck?: "unverified" | "known" | null;
      openingOffer?: number | null;
      walkAway?: number | null;
      year: number;
      make: string;
      model: string;
      checks?: DecisionProof[];
      proofRecords?: DecisionProofRecord[];
      coverage?: string;
      coverageLevel?: "low" | "medium" | "high";
      badge?: PriceBadge;
      listingUrl?: string | null;
      resale?: RadarResaleNumbers | null;
    }>
  >([]);
  const [skippedReviews, setSkippedReviews] = useState<typeof alerts>([]);
  const [notReviewed, setNotReviewed] = useState<typeof alerts>([]);
  const [candidates, setCandidates] = useState<typeof alerts>([]);
  const [watchNote, setWatchNote] = useState<string | null>(null);
  const [telegramNote, setTelegramNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [credits, setCredits] = useState<number | null>(null);
  const [feedReady, setFeedReady] = useState(false);
  const [savedReportId, setSavedReportId] = useState<string | null>(null);
  const [lastRunAt, setLastRunAt] = useState<string | null>(null);
  const [nextRunAt, setNextRunAt] = useState<string | null>(null);
  const [nextRunNote, setNextRunNote] = useState<string | null>(null);
  const [fromDeletedWatches, setFromDeletedWatches] = useState(0);
  const [listingCounts, setListingCounts] = useState<Array<{ searchId: string; listingsSeen: number }>>([]);
  const [watchLimit, setWatchLimit] = useState(0);
  const [requiresPlan, setRequiresPlan] = useState(false);
  const [trialStopMessage, setTrialStopMessage] = useState<string | null>(null);
  const [planName, setPlanName] = useState<string | null>(null);
  const [feedError, setFeedError] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminBusy, setAdminBusy] = useState(false);
  const [emailNote, setEmailNote] = useState<string | null>(null);
  const [activity, setActivity] = useState<{
    runId: string;
    startedAt: string;
    finishedAt: string;
    alertsSent: number;
    listings: number;
    servActivity: Array<{
      at: string;
      vin: string;
      profile: string;
      modelReported: string;
      responseId: string | null;
      decision: string | null;
      note: string | null;
      alerted: boolean;
      latencyMs: number;
    }>;
    decisionJournal?: ResaleDecisionJournal;
    proofRecords?: DecisionProofRecord[];
    notes: string[];
  } | null>(null);
  const [checkProofRecords, setCheckProofRecords] = useState<DecisionProofRecord[]>([]);
  const confirmId = params.get("confirm");

  async function loadFeed() {
    const response = await fetch("/api/radar/feed").catch(() => null);
    if (!response?.ok) {
      setFeedError(true);
      return;
    }
    setFeedError(false);
    const body = (await response.json()) as {
      demo?: boolean;
      searches?: typeof searches;
      alerts?: typeof alerts;
      skippedReviews?: typeof alerts;
      notReviewed?: typeof alerts;
      candidates?: typeof alerts;
      lastRunAt?: string | null;
      nextRunAt?: string | null;
      nextRunNote?: string | null;
      fromDeletedWatches?: number;
      listingCounts?: typeof listingCounts;
      watchLimit?: number;
      requiresPlan?: boolean;
      trialStopped?: boolean;
      trialStopMessage?: string | null;
      planName?: string | null;
      isAdmin?: boolean;
      emailNote?: string;
      activity?: typeof activity;
    };
    setDemo(Boolean(body.demo));
    setSearches(body.searches ?? []);
    setAlerts(body.alerts ?? []);
    setSkippedReviews(body.skippedReviews ?? []);
    setNotReviewed(body.notReviewed ?? []);
    setCandidates(body.candidates ?? []);
    setLastRunAt(body.lastRunAt ?? null);
    setNextRunAt(body.nextRunAt ?? null);
    setNextRunNote(body.nextRunNote ?? null);
    setFromDeletedWatches(typeof body.fromDeletedWatches === "number" ? body.fromDeletedWatches : 0);
    setListingCounts(body.listingCounts ?? []);
    if (typeof body.watchLimit === "number") setWatchLimit(body.watchLimit);
    setRequiresPlan(body.requiresPlan === true);
    setTrialStopMessage(body.trialStopped === true ? body.trialStopMessage || "Deal Radar is paused after its first test notification." : null);
    setPlanName(typeof body.planName === "string" ? body.planName : null);
    setIsAdmin(body.isAdmin === true);
    setEmailNote(body.emailNote ?? null);
    setActivity(body.activity ?? null);
    setFeedReady(true);
  }

  useEffect(() => {
    void loadFeed();
    fetch("/api/account")
      .then((response) => response.json())
      .then((body: { credits?: number }) => {
        if (typeof body.credits === "number") setCredits(body.credits);
      })
      .catch(() => setCredits(null));
  }, []);

  // Resume Radar full-report after credit purchase (mirrors Find af-pending-analysis).
  const radarResume = useRef(false);
  useEffect(() => {
    if (radarResume.current || credits === null || credits < 1) return;
    try {
      const raw = sessionStorage.getItem("af-radar-pending");
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        mode?: Mode;
        vin?: string;
        askingPriceUsd?: number;
        miles?: number;
      };
      if (!saved?.vin) return;
      radarResume.current = true;
      void openReport(
        { vin: saved.vin, priceUsd: saved.askingPriceUsd ?? null, miles: saved.miles ?? null },
        saved.mode === "flip" ? "flip" : "personal",
      );
    } catch {
      /* ignore corrupt pending payload */
    }
  }, [credits]);

  useEffect(() => {
    if (!feedReady) return;
    const id = window.location.hash.replace(/^#/, "");
    if (id.startsWith("alert-")) document.getElementById(id)?.scrollIntoView({ block: "center" });
  }, [feedReady, alerts]);

  const confirmAlert = alerts.find((item) => item.id === confirmId) ?? null;

  useEffect(() => {
    if (!confirmAlert) {
      setSavedReportId(null);
      return;
    }
    fetch(`/api/report/by-vin?vin=${encodeURIComponent(confirmAlert.vin)}`)
      .then(async (response) => {
        const body = (await response.json()) as { id?: string | null };
        setSavedReportId(body.id ?? null);
      })
      .catch(() => setSavedReportId(null));
  }, [confirmAlert]);

  type ReportTarget = {
    vin: string;
    priceUsd?: number | null;
    miles?: number | null;
  };

  async function openReport(target: ReportTarget, reportMode: Mode = "personal") {
    setBusyVin(target.vin);
    setWatchNote(null);
    const payload = buildRadarReportPayload({
      vin: target.vin,
      mode: reportMode,
      zip: null,
      priceUsd: target.priceUsd,
      miles: target.miles,
    });
    try {
      const response = await fetch("/api/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await response.json()) as { id?: string; message?: string; error?: string };
      if (response.status === 403 && body.error === "credits_required") {
        try {
          sessionStorage.setItem("af-radar-pending", JSON.stringify(payload));
        } catch {
          /* ignore */
        }
        window.location.href = "/credits?need=1&return=%2Fradar";
        return;
      }
      if (!response.ok || !body.id) {
        setWatchNote(body.message || "The report could not be built.");
        return;
      }
      try {
        sessionStorage.removeItem("af-radar-pending");
      } catch {
        /* ignore */
      }
      window.location.href = `/report/${body.id}`;
    } catch {
      setWatchNote("The report request did not finish.");
    } finally {
      setBusyVin(null);
    }
  }

  async function checkNow() {
    if (!demo && searches.length === 0) {
      setWatchNote("Watch a Find or Resale search first. A check with nothing saved does not look up listings.");
      return;
    }
    setChecking(true);
    setWatchNote(null);
    // Drop the previous run's journal before the new check finishes so a stale
    // role=status / warn line (e.g. http_error) is not still live-announced.
    setActivity(null);
    try {
      const response = await fetch("/api/radar/check", { method: "POST" });
      const body = (await response.json()) as {
        message?: string;
        alertsSent?: number;
        proofRecords?: DecisionProofRecord[];
      };
      setWatchNote(
        body.message ||
          (response.ok ? `Check finished. ${body.alertsSent ?? 0} new alerts.` : "The check did not run."),
      );
      if (Array.isArray(body.proofRecords)) setCheckProofRecords(body.proofRecords);
      await loadFeed();
    } catch {
      setWatchNote("The check did not finish.");
      setCheckProofRecords([]);
    } finally {
      setChecking(false);
    }
  }

  /** Admin only: re-arm (or stop) the Radar test. After arming, "Run now" runs one cycle under the test caps. */
  async function adminRadar(action: "arm" | "stop") {
    setAdminBusy(true);
    setWatchNote(null);
    try {
      const response = await fetch("/api/admin/radar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = (await response.json().catch(() => null)) as { message?: string } | null;
      setWatchNote(
        response.ok
          ? action === "arm"
            ? "Radar test re-armed. Run now will run one cycle; the three-cycle and one-notification limits apply."
            : "Radar test stopped."
          : body?.message || "The admin action did not run.",
      );
      await loadFeed();
    } catch {
      setWatchNote("The admin action did not finish.");
    } finally {
      setAdminBusy(false);
    }
  }

  async function skipAlert(alertId: string) {
    await fetch("/api/radar/skip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId }),
    });
    await loadFeed();
  }

  async function toggleSearch(searchId: string, enabled: boolean) {
    setWatchNote(null);
    const response = await fetch(`/api/radar/searches/${encodeURIComponent(searchId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    if (!response.ok) {
      setWatchNote(body?.message || "Could not update that watch.");
      return;
    }
    await loadFeed();
  }

  async function deleteSearch(searchId: string) {
    setWatchNote(null);
    const response = await fetch(`/api/radar/searches/${encodeURIComponent(searchId)}`, { method: "DELETE" });
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    if (!response.ok) {
      setWatchNote(body?.message || "Could not delete that watch.");
      return;
    }
    await loadFeed();
  }

  async function connectTelegram() {
    setTelegramNote(null);
    const response = await fetch("/api/telegram/link", { method: "POST" });
    const body = (await response.json()) as { configured?: boolean; url?: string; message?: string };
    if (response.status === 401) {
      window.location.href = `/login?callbackUrl=${encodeURIComponent("/radar")}`;
      return;
    }
    if (!body.configured || !body.url) {
      setTelegramNote(body.message || "Telegram is not configured. Alerts stay in this app.");
      return;
    }
    window.open(body.url, "_blank", "noopener,noreferrer");
  }

  return (
    <>
        {demo ? <p className="kicker">Guided preview</p> : null}
        {planName ? (
          <p className="hint">
            Plan: {planName} (up to {watchLimitText(watchLimit)})
          </p>
        ) : null}
        {trialStopMessage ? <p className="warn-box">{trialStopMessage}</p> : null}
        {requiresPlan ? (
          <p className="warn-box">
            No active Radar plan. Existing watches stay saved but are paused until you subscribe.{" "}
            <Link href="/pricing?from=watch">Choose Radar or Radar Pro</Link>
          </p>
        ) : null}
        <ul className="refuse">
          <li>
            Last run finished:{" "}
            {lastRunAt ? `${new Date(lastRunAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC` : "No run yet"}
            {activity?.startedAt
              ? ` · started ${new Date(activity.startedAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC`
              : ""}
          </li>
          <li>Next run: {nextRunAt ? `${new Date(nextRunAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC` : nextRunNote ?? "Not scheduled"}</li>
          {fromDeletedWatches > 0 ? (
            <li>
              {fromDeletedWatches} older {fromDeletedWatches === 1 ? "item" : "items"} from deleted watches {fromDeletedWatches === 1 ? "is" : "are"} not shown.
            </li>
          ) : null}
          <li>
            Open alerts on this page: {alerts.length}
            {activity
              ? ` · New from last check: ${activity.alertsSent}`
              : " · New from last check: — (no run yet)"}
            {skippedReviews.length > 0 ? ` · ${skippedReviews.length} reviewed — skipped` : ""}
            {notReviewed.length > 0 ? ` · ${notReviewed.length} waiting on a review` : ""}
          </li>
        </ul>
        {emailNote ? <p className="hint">{emailNote}</p> : null}
        <p className="hint">
          {trialStopMessage ? "Test monitoring is stopped. Existing alerts remain available." : "Checks daily. Run now checks the saved watches immediately."} In-app alerts stay here; optionally connect
          @autoflip_radar_bot (Lemonless Radar) for Telegram copies.
        </p>
        <div className="hero-actions">
          <button className="action" type="button" onClick={checkNow} disabled={Boolean(trialStopMessage) || checking || !feedReady || (!demo && searches.length === 0)}>
            {trialStopMessage ? "Radar paused" : checking ? "Checking…" : !feedReady ? "Loading…" : !demo && searches.length === 0 ? "Watch a search first" : "Run now"}
          </button>
          {isAdmin ? (
            <>
              <button className="quiet" type="button" onClick={() => void adminRadar("arm")} disabled={adminBusy || checking}>
                Admin: re-arm test
              </button>
              <button className="quiet" type="button" onClick={() => void adminRadar("stop")} disabled={adminBusy || checking}>
                Admin: stop test
              </button>
            </>
          ) : null}
          <button className="quiet" type="button" onClick={() => void connectTelegram()}>
            Connect Telegram
          </button>
        </div>
        {watchNote ? <p className="warn">{watchNote}</p> : null}
        {telegramNote ? <p className="warn-box">{telegramNote}</p> : null}
        <h2>Subscribed searches</h2>
        {feedError && !feedReady ? (
          <p className="warn" role="alert">Your radars could not be loaded. Reload the page to try again.</p>
        ) : !feedReady ? (
          <p className="hint" role="status">Loading your radars…</p>
        ) : searches.length === 0 ? (
          <article className="warn-box">
            <h3>No radars yet</h3>
            <p>
              Set criteria in Find (for me) or Resale (for resale), run a search, then choose Watch with Deal Radar. A paid
              Radar or Radar Pro plan is required{watchLimit > 0 ? ` (up to ${watchLimitText(watchLimit)} watches)` : ""}.
            </p>
            <p className="btn-row">
              <Link className="action" href="/find">
                Find a car
              </Link>
              <Link className="quiet" href="/resale">
                Resale
              </Link>
            </p>
          </article>
        ) : null}
        <div className="radar-list">
          {searches.map((search) => {
            const seen = listingCounts.find((row) => row.searchId === search.id)?.listingsSeen ?? 0;
            const summary = watchCriteriaSummary(search.criteria, search.mode === "flip" ? "flip" : "personal");
            const parseInput = {
              parse: search.criteria.criteriaParseSource
                ? {
                    source: search.criteria.criteriaParseSource,
                    responseId: search.criteria.criteriaResponseId ?? null,
                  }
                : { source: "form" as const, responseId: null },
              origin: search.criteria.criteriaOrigin ?? null,
              originSearchId: search.criteria.originSearchId ?? null,
              freeText: search.criteria.freeText ?? search.criteria.notes ?? null,
            };
            const parseLabel = criteriaSourceLine(parseInput);
            const parseTechnical = criteriaSourceTechnicalLine(parseInput);
            return (
              <article className="radar-row" key={search.id}>
                <div>
                  <span className="file-chip">{search.mode === "flip" ? "For resale" : "For me"}</span>
                  {search.enabled ? null : (
                    <span className="file-chip">
                      {search.pauseReason === "requires_plan" ? "Paused — requires plan" : "Paused"}
                    </span>
                  )}
                  {search.preset ? <span className="file-chip">Starter</span> : null}
                </div>
                <div />
                <div>
                  <h3 className="car-title">{search.name}</h3>
                  <p>{summary}</p>
                  <p className="hint">{parseLabel}</p>
                  {parseTechnical ? (
                    <details className="onboarding-note">
                      <summary>Technical details</summary>
                      <p className="hint">{parseTechnical}</p>
                    </details>
                  ) : null}
                  <p className="hint">
                    Listings seen: {seen}
                    {" · "}
                    Last check:{" "}
                    {search.lastCheckedAt
                      ? `${new Date(search.lastCheckedAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC`
                      : "No run yet"}
                    {" · "}
                    Next check:{" "}
                    {!search.enabled
                      ? "Not scheduled while paused"
                      : nextRunAt
                        ? `${new Date(nextRunAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC`
                        : nextRunNote ?? "Not scheduled"}
                  </p>
                </div>
                <div className="row-actions">
                  <button
                    className="quiet"
                    type="button"
                    onClick={() => void toggleSearch(search.id, !search.enabled)}
                    disabled={Boolean(trialStopMessage)}
                  >
                    {search.enabled ? "Pause" : "Resume"}
                  </button>
                  <button className="quiet" type="button" onClick={() => void deleteSearch(search.id)}>
                    Delete
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        {confirmAlert ? (
          <article className="warn-box" id="confirm-analysis">
            <h2>Full analysis — 1 credit</h2>
            <p>
              {confirmAlert.year} {confirmAlert.make} {confirmAlert.model}. A full analysis uses 1 credit only after you confirm. Viewing the alert does not.
            </p>
            {savedReportId ? (
              <p>
                <Link className="action" href={`/report/${savedReportId}`}>
                  Open full report
                </Link>
              </p>
            ) : (
              <button
                className="action"
                type="button"
                onClick={() =>
                  openReport(
                    { vin: confirmAlert.vin, priceUsd: confirmAlert.priceUsd, miles: confirmAlert.miles },
                    confirmAlert.mode === "flip" ? "flip" : "personal",
                  )
                }
                disabled={busyVin === confirmAlert.vin}
              >
                {busyVin === confirmAlert.vin ? "Working…" : "Confirm — 1 credit"}
              </button>
            )}
          </article>
        ) : null}
        <h2>Activity (last run)</h2>
        {!activity ? (
          <p>No run yet.</p>
        ) : (
          <article className="warn-box">
            <details className="onboarding-note">
              <summary>Technical details</summary>
              <p className="hint">Run {activity.runId}</p>
            </details>
            <p>
              Started {new Date(activity.startedAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC
              {" · "}
              finished {new Date(activity.finishedAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC
              {" · "}
              listings {activity.listings} · alerts {activity.alertsSent}
            </p>
            <ResaleDecisionJournalView journal={activity.decisionJournal} defaultOpen />
            <DecisionRecordList
              records={activity.proofRecords?.length ? activity.proofRecords : checkProofRecords}
            />
            {activity.servActivity.length === 0 &&
            !activity.notes.some((note) => /Radar triage graph/i.test(note)) ? (
              <p className="hint">No review ran on this check. There were no new matches that passed the hard watch limits, or nothing new was left to review.</p>
            ) : null}
            {activity.notes.length > 0 ? (
              <ul className="refuse">
                {activity.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
          </article>
        )}
        <h2>Alerts</h2>
        {alerts.length === 0 ? <p>No new matches yet. Cars that pass a review will show up here after a scheduled check.</p> : null}
        <div className="radar-list">
          {alerts.map((alert) => {
            const codeOnly = /uses the code price rating only/i.test(alert.why);
            return (
            <article className="radar-row" key={alert.id} id={`alert-${alert.id}`}>
              <div>
                <div className="score">{formatUsd(alert.priceUsd)}</div>
                <span className="file-chip">{alert.mode === "flip" ? "For resale" : "For me"}</span>
                {codeOnly ? <span className="file-chip">Price rating only</span> : null}
              </div>
              <div />
              <div>
                <h2 className="car-title">
                  {alert.year} {alert.make} {alert.model}
                </h2>
                {alert.badge ? <PriceBadgeView badge={alert.badge} /> : null}
                <p className="hint">
                  {buyerDistanceText({
                    distanceMiles: alert.distanceMiles,
                    radiusCheck: alert.radiusCheck,
                  })}
                  {alert.openingOffer !== undefined || alert.walkAway !== undefined
                    ? ` · ${renderStructuredOffer({
                        openingOffer: alert.openingOffer ?? null,
                        walkAway: alert.walkAway ?? null,
                      })}`
                    : ""}
                </p>
                {alert.resale?.profitMidUsd != null ? (
                  <p>
                    <strong>Profit target met. </strong>
                    About {formatUsd(alert.resale.profitMidUsd)} calculated profit (target {formatUsd(alert.resale.targetProfitUsd)}) ·
                    {" "}Confidence: {alert.resale.confidence}
                  </p>
                ) : null}
                <p><strong>Why this car. </strong>{buyerSafeResaleJournalText(alert.why)}</p>
                {alert.listingUrl ? (
                  <p className="hint">
                    <a href={alert.listingUrl} target="_blank" rel="noreferrer noopener">Dealer listing</a>
                  </p>
                ) : null}
                {codeOnly ? (
                  <p className="hint">This alert uses the price rating only. A full review did not finish for this car.</p>
                ) : null}
                {alert.coverage && alert.coverageLevel ? (
                  <CoverageLine confidence={alert.coverageLevel} sentence={alert.coverage} />
                ) : (
                  <p className="hint">{alert.coverage ?? "Coverage was not recorded for this alert."}</p>
                )}
                <DecisionNote scene={alert.mode === "flip" ? "flip" : "personal_alert"} proofs={alert.checks ?? []} />
                <DecisionRecordList records={alert.proofRecords} />
                <p className="hint">{new Date(alert.createdAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC · {alert.vin}</p>
              </div>
              <div className="row-actions">
                <button
                  className="action"
                  type="button"
                  onClick={() =>
                    openReport(
                      { vin: alert.vin, priceUsd: alert.priceUsd, miles: alert.miles },
                      alert.mode === "flip" ? "flip" : "personal",
                    )
                  }
                  disabled={busyVin === alert.vin}
                >
                  {busyVin === alert.vin ? "Working…" : "Analyze — 1 credit"}
                </button>
                <button className="quiet" type="button" onClick={() => skipAlert(alert.id)}>
                  Skip
                </button>
              </div>
            </article>
            );
          })}
        </div>
        {candidates.length > 0 ? (
          <section className="onboarding-note" aria-labelledby="radar-candidates-heading">
            <h2 id="radar-candidates-heading">Candidates to check ({candidates.length})</h2>
            <p className="hint">
              The calculated profit on these cars reaches your target, but the review did not confirm them (for example a
              low-confidence estimate or a price warning). They are not alerts and were not sent to Telegram.
            </p>
            <div className="radar-list">
              {candidates.map((row) => (
                <article className="radar-row" key={row.id} id={`alert-${row.id}`}>
                  <div>
                    <div className="score">{formatUsd(row.priceUsd)}</div>
                    <span className="file-chip">Candidate to check</span>
                  </div>
                  <div />
                  <div>
                    <h3 className="car-title">
                      {row.year} {row.make} {row.model}
                    </h3>
                    <p>{buyerSafeResaleJournalText(row.why)}</p>
                    {row.listingUrl ? (
                      <p className="hint">
                        <a href={row.listingUrl} target="_blank" rel="noreferrer noopener">Dealer listing</a>
                      </p>
                    ) : null}
                    <p className="hint">{new Date(row.createdAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC · {row.vin}</p>
                  </div>
                  <div className="row-actions">
                    <button
                      className="action"
                      type="button"
                      onClick={() => openReport({ vin: row.vin, priceUsd: row.priceUsd, miles: row.miles }, "flip")}
                      disabled={busyVin === row.vin}
                    >
                      {busyVin === row.vin ? "Working…" : "Analyze — 1 credit"}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {skippedReviews.length > 0 ? (
          <section className="onboarding-note" aria-labelledby="radar-serv-skipped-heading">
            <h2 id="radar-serv-skipped-heading">
              Reviewed — skipped ({skippedReviews.length})
            </h2>
            <p className="hint">
              These cars were reviewed and skipped. They are not alerts. You can still open a full report. There is no dismiss button here.
            </p>
            <div className="radar-list">
              {skippedReviews.map((row) => (
                <article className="radar-row" key={row.id}>
                  <div>
                    <div className="score">{formatUsd(row.priceUsd)}</div>
                    <span className="file-chip">Reviewed — skipped</span>
                    <span className="file-chip">{row.mode === "flip" ? "For resale" : "For me"}</span>
                  </div>
                  <div />
                  <div>
                    <h3 className="car-title">
                      {row.year} {row.make} {row.model}
                    </h3>
                    <p>{buyerSafeResaleJournalText(row.why)}</p>
                    <p className="hint">{new Date(row.createdAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC · {row.vin}</p>
                  </div>
                  <div className="row-actions">
                    <button
                      className="action"
                      type="button"
                      onClick={() =>
                        openReport(
                          { vin: row.vin, priceUsd: row.priceUsd, miles: row.miles },
                          row.mode === "flip" ? "flip" : "personal",
                        )
                      }
                      disabled={busyVin === row.vin}
                    >
                      {busyVin === row.vin ? "Working…" : "Analyze — 1 credit"}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {notReviewed.length > 0 ? (
          <section className="onboarding-note" aria-labelledby="radar-not-reviewed-heading">
            <h2 id="radar-not-reviewed-heading">
              Not reviewed ({notReviewed.length})
            </h2>
            <p className="hint">
              {nextRunAt
                ? "These cars were not reviewed on the last check. They will be tried again next time. They are not alerts."
                : "These cars were not reviewed on a previous check. They are not alerts."}
            </p>
            <div className="radar-list">
              {notReviewed.map((row) => ({ ...row, why: honestRadarNotReviewedWhy(row.why, Boolean(nextRunAt)) })).map((row) => (
                <article className="radar-row" key={row.id}>
                  <div>
                    <div className="score">{formatUsd(row.priceUsd)}</div>
                    <span className="file-chip">Not reviewed</span>
                    <span className="file-chip">{row.mode === "flip" ? "For resale" : "For me"}</span>
                  </div>
                  <div />
                  <div>
                    <h3 className="car-title">
                      {row.year} {row.make} {row.model}
                    </h3>
                    <p>{buyerSafeResaleJournalText(row.why)}</p>
                    <p className="hint">{new Date(row.createdAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC · {row.vin}</p>
                  </div>
                  <div className="row-actions">
                    <button
                      className="action"
                      type="button"
                      onClick={() =>
                        openReport(
                          { vin: row.vin, priceUsd: row.priceUsd, miles: row.miles },
                          row.mode === "flip" ? "flip" : "personal",
                        )
                      }
                      disabled={busyVin === row.vin}
                    >
                      {busyVin === row.vin ? "Working…" : "Analyze — 1 credit"}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {credits === null || credits === 0 ? (
          <p className="hint">
            <Link href="/credits">Buy credits</Link> for a full report.
          </p>
        ) : null}
    </>
  );
}

export default function RadarPage() {
  return (
    <Suspense
      fallback={
        <div className="sub">
            <div className="sheet-page site-frame">
            <p className="eyebrow">Loading Deal Radar…</p>
          </div>
        </div>
      }
    >
      <div className="sub">
        <div className="sheet-page site-frame">
          <p className="kicker">Subscriptions</p>
          <h1>Deal Radar</h1>
          <p className="lead">
            Deal Radar is paid-only. Watches cover Find (for me) or Resale (for resale) under your plan cap. Criteria are not
            edited here — start a search, then choose Watch with Deal Radar. Opening a full report costs 1 report
            credit.
          </p>
          <p className="hint">
            <Link href="/activity">Activity log</Link>
            {" · "}
            <Link href="/pricing">Pricing</Link>
          </p>
          <SignInGate callbackPath="/radar">
            <RadarInner />
          </SignInGate>
        </div>
      </div>
    </Suspense>
  );
}
