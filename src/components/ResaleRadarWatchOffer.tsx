"use client";

import Link from "next/link";
import { useState } from "react";
import { formatUsd } from "@/domain/format";

/**
 * "Watch with Deal Radar" under a Resale result: saves a Resale watch from this session's
 * confirmed brief with a minimum profit. Each Radar run checks new listings the same way.
 */
export function ResaleRadarWatchOffer(props: {
  sessionId: string;
  /** The profit target used in this search (default for the watch). */
  targetProfitUsd: number | null;
  /** Code-computed profit of the published pick, when there is one. */
  pickProfitUsd: number | null;
  /** A car was published (its profit may still be unknown). */
  hasPick: boolean;
}) {
  const fallbackTarget = props.targetProfitUsd && props.targetProfitUsd > 0 ? props.targetProfitUsd : 1500;
  const [target, setTarget] = useState(String(Math.round(fallbackTarget)));
  const [state, setState] = useState<
    { phase: "idle" } | { phase: "saving" } | { phase: "saved"; message: string } | { phase: "error"; message: string; redirect?: string; paused?: boolean }
  >({ phase: "idle" });
  // What this result says about the target, from the pick itself (live Flip 16: "No car reached $1,500 profit"
  // sat next to an Inspect-first pick whose profit was unknown, not below the target).
  const targetText = props.targetProfitUsd && props.targetProfitUsd > 0 ? formatUsd(props.targetProfitUsd) : "your minimum";
  const resultLine = !props.hasPick
    ? "No car was published this time. "
    : props.pickProfitUsd == null
      ? `The pick's profit could not be calculated, so whether it reaches ${targetText} is unknown. `
      : props.targetProfitUsd && props.pickProfitUsd < props.targetProfitUsd
        ? `The pick's calculated profit is below ${targetText}. `
        : "";

  async function save() {
    const value = Number(target.replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(value) || value < 100) {
      setState({ phase: "error", message: "Enter a minimum profit of at least $100." });
      return;
    }
    setState({ phase: "saving" });
    const res = await fetch("/api/resale/chat/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: props.sessionId, minProfitUsd: value }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { ok?: boolean; error?: string; message?: string; redirect?: string } | null;
    if (res?.ok && body?.ok) setState({ phase: "saved", message: body.message ?? "Deal Radar is watching." });
    else if (res?.status === 423 || body?.error === "radar_test_paused") {
      setState({
        phase: "error",
        paused: true,
        message: `${body?.message ?? "Deal Radar is paused."} Your watch was not saved.`,
      });
    } else setState({ phase: "error", message: body?.message ?? (res ? "Could not save the watch." : "The request did not reach the server. Try again."), redirect: body?.redirect });
  }

  return (
    <section className="onboarding-note resale-radar-offer" aria-labelledby="resale-radar-offer-heading">
      <h2 id="resale-radar-offer-heading">Watch with Deal Radar</h2>
      <p className="hint">
        {resultLine}
        Deal Radar checks new listings with this same brief and alerts you only when the review confirms a car whose
        calculated profit reaches your minimum. Cars with an unknown or low-confidence profit are never sent as alerts.
      </p>
      {state.phase === "error" ? (
        <p className="warn-box" role="alert">
          <strong>{state.paused ? "Deal Radar is paused." : "Could not start the watch."}</strong> {state.message}{" "}
          {state.redirect ? <Link href={state.redirect}>See plans</Link> : null}
        </p>
      ) : null}
      {state.phase === "saved" ? (
        <p role="status">
          {state.message} <Link href="/radar">Open Deal Radar</Link>
        </p>
      ) : (
        <p className="btn-row">
          <label>
            Minimum profit ($){" "}
            <input
              inputMode="numeric"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              aria-label="Minimum profit in dollars"
              style={{ width: "7rem" }}
            />
          </label>
          <button className="action" type="button" onClick={save} disabled={state.phase === "saving"}>
            {state.phase === "saving" ? "Saving…" : "Start watching"}
          </button>
        </p>
      )}
    </section>
  );
}
