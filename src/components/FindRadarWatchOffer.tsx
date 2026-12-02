"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { watchCriteriaFromRunClarifications } from "@/domain/run-watch-criteria";

/**
 * "Watch with Deal Radar" on a Find run permalink.
 * The chat already had this button; the run page was missing it (not an admin-only gate).
 */
export function FindRadarWatchOffer(props: { runId: string; clarifications: readonly string[] }) {
  const criteria = watchCriteriaFromRunClarifications(props.clarifications);
  const [dealRadar, setDealRadar] = useState(false);
  const [state, setState] = useState<
    | { phase: "idle" }
    | { phase: "saving" }
    | { phase: "saved"; message: string }
    | { phase: "error"; message: string; redirect?: string }
  >({ phase: "idle" });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/product-flags")
      .then((response) => response.json())
      .then((body: { flags?: { dealRadar?: boolean } }) => {
        if (!cancelled) setDealRadar(body.flags?.dealRadar === true);
      })
      .catch(() => {
        if (!cancelled) setDealRadar(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!dealRadar || !criteria) return null;
  const watch = criteria;

  async function save() {
    setState({ phase: "saving" });
    const res = await fetch("/api/radar/searches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Find watch",
        mode: "personal",
        criteria: {
          priceMax: watch.priceMax,
          zip: watch.zip,
          radiusMiles: watch.radiusMiles,
          criteriaParseSource: "form",
          criteriaResponseId: null,
          criteriaOrigin: "find",
          originSearchId: props.runId,
        },
      }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as
      | { ok?: boolean; message?: string; redirect?: string }
      | null;
    if (res?.ok && body?.ok !== false) {
      setState({ phase: "saved", message: body?.message ?? "Deal Radar is watching this search." });
    } else {
      setState({
        phase: "error",
        message: body?.message ?? "Could not save the watch.",
        redirect: body?.redirect,
      });
    }
  }

  return (
    <section className="onboarding-note find-radar-offer" aria-labelledby="find-radar-offer-heading">
      <h2 id="find-radar-offer-heading">Watch with Deal Radar</h2>
      <p className="hint">
        Deal Radar will watch for new listings under ${criteria.priceMax.toLocaleString("en-US")} within{" "}
        {criteria.radiusMiles != null ? `${criteria.radiusMiles} miles of ` : ""}
        ZIP {criteria.zip}, using the same brief as this search.
      </p>
      {state.phase === "saved" ? (
        <p role="status">
          {state.message} <Link href="/radar">Open Deal Radar</Link>
        </p>
      ) : (
        <p className="btn-row">
          <button className="action" type="button" onClick={save} disabled={state.phase === "saving"}>
            {state.phase === "saving" ? "Saving watch…" : "Watch with Deal Radar"}
          </button>
        </p>
      )}
      {state.phase === "error" ? (
        <p className="warn" role="alert">
          {state.message} {state.redirect ? <Link href={state.redirect}>See plans</Link> : null}
        </p>
      ) : null}
    </section>
  );
}
