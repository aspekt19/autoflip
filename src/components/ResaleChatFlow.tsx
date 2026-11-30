"use client";

import { listingLinkLabel } from "@/domain/listing-link-label";
import { CarDossierPanel } from "@/components/CarDossierPanel";
import { briefTargetProfitUsd } from "@/domain/brief-target-profit";
import Link from "next/link";
import { useState } from "react";
import { ServChat, type ServChatDonePayload } from "@/components/ServChat";
import { ServDecisionJournal } from "@/components/ServDecisionJournal";
import { useAccountLoad } from "@/components/use-account-load";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import { profitAtOffer, resaleChatCardView } from "@/domain/resale-chat-card";
import { formatUsd } from "@/domain/format";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import { SourcesCheckedLine } from "@/components/SourcesCheckedLine";
import { ResaleRadarWatchOffer } from "@/components/ResaleRadarWatchOffer";
import { shownRankingNote, UNRANKED_CAR_NOTE } from "@/domain/decide-graph-v4";
import { GROUP_ONLY_CAR_NOTE, NOT_REVIEWED_CAR_NOTE } from "@/domain/graph-review-plan";
import { ensureSentenceEnd } from "@/domain/buyer-text";

export function ResaleChatFlow() {
  const account = useAccountLoad();
  const loading = account.phase === "loading";
  const signedIn = account.phase === "loaded" && account.body?.authenticated === true;
  const authConfigured = account.body?.auth?.configured !== false;
  const [done, setDone] = useState<ServChatDonePayload | null>(null);

  if (loading) {
    return (
      <div className="panel" aria-busy="true">
        <p className="hint">Checking your sign-in…</p>
      </div>
    );
  }
  if (!signedIn) {
    return (
      <div className="panel sign-in-gate" role="region" aria-label="Sign in required">
        <h2>Sign in to continue</h2>
        <p className="lead">Resale searches live dealer inventory for flips. A free account keeps usage tied to you.</p>
        {authConfigured ? (
          <p className="btn-row">
            <Link className="action" href={`/login?callbackUrl=${encodeURIComponent("/resale")}`}>
              Sign in
            </Link>
          </p>
        ) : (
          <p className="warn" role="alert">
            Sign-in is not available in this environment right now.
          </p>
        )}
      </div>
    );
  }

  if (!done) {
    return (
      <ServChat
        endpoint="/api/resale/chat"
        placeholder="Describe the flip you want and your budget…"
        onDone={setDone}
      />
    );
  }

  const result = done.result;
  const best = (result.best ?? null) as ResaleCandidatePnl | null;
  const alternatives = (Array.isArray(result.alternatives) ? result.alternatives : []) as ResaleCandidatePnl[];
  const message = typeof result.message === "string" ? result.message : null;
  const creditNote = typeof result.creditNote === "string" ? result.creditNote : null;
  const confirmedBrief = (result.confirmedBrief ?? null) as ShopperBrief | null;
  const runId = typeof result.runId === "string" ? result.runId : null;
  const journal = (result.journal ?? null) as ResaleDecisionJournal | null;
  const agentVerdict = (result.agentVerdict ?? null) as AgentVerdict | null;
  const pickKey = agentVerdict?.pick?.key?.toUpperCase() ?? null;
  const agentPicks = Array.isArray(
    (result.agentVerdict as { picks?: unknown } | null | undefined)?.picks,
  )
    ? ((result.agentVerdict as { picks: Array<{ vin?: string; why?: string; riskNotes?: string | null }> })
        .picks)
    : [];
  const sourcesByVin = (result.sourcesCheckedByVin ?? {}) as Record<
    string,
    Array<{ source?: string; status?: string; label?: string }>
  >;
  const cars = best ? [best, ...alternatives] : alternatives;
  // The review graph's ranking (v4): its place and reason for each car it compared.
  const rankByVin = new Map((agentVerdict?.ranking ?? []).map((e) => [e.key.toUpperCase(), e] as const));
  const offer = agentVerdict?.offer ?? null;
  // How many eligible cars the review graph judged (all of them, in group rounds and a final, when there were many).
  const review = agentVerdict?.review ?? null;
  const reviewedSet = new Set((review?.reviewedKeys ?? []).map((k) => k.toUpperCase()));
  const finalistSet = new Set((review?.finalistKeys ?? []).map((k) => k.toUpperCase()));
  const orderNote = shownRankingNote(
    agentVerdict?.ranking,
    cars.map((c) => c.vin ?? "").filter(Boolean),
  );

  return (
    <div className="find-results" id="resale-results">
      {message ? <p className="lead">{message}</p> : null}
      {creditNote ? <p className="hint">{creditNote}</p> : null}

      {confirmedBrief ? (
        <section className="onboarding-note" aria-label="Confirmed search brief">
          <h2>Confirmed brief</h2>
          <pre className="hint" style={{ whiteSpace: "pre-wrap", fontFamily: "inherit" }}>
            {formatShopperBriefForPeople(confirmedBrief, { confirmed: true })}
          </pre>
        </section>
      ) : null}

      {runId ? (
        <p className="btn-row">
          <Link className="quiet" href={`/run/${runId}`}>
            Open match report
          </Link>
        </p>
      ) : null}

      {cars.length === 0 ? (
        <p className="lead">SERV did not choose a flip from live inventory for this chat.</p>
      ) : (
        <>
        {review ? <p className="hint">{review.note}</p> : null}
        {orderNote ? <p className="hint">{orderNote}</p> : null}
        <div className="listing-grid">
          {/* Every car the decision shows (the pick and its alternatives), the same list as the run page. */}
          {cars.map((car) => {
            const l = car.listing;
            const vdp = typeof l.vdp === "string" && l.vdp.trim() ? l.vdp.trim() : null;
            const vin = (car.vin ?? "").toUpperCase();
            const pick = agentPicks.find((p) => (p.vin ?? "").toUpperCase() === vin);
            const isPick = Boolean(vin && pickKey === vin);
            const view = resaleChatCardView({
              car,
              pick: isPick
                ? { action: agentVerdict?.verdict ?? null, confidence: agentVerdict?.confidence ?? null, riskNotes: pick?.riskNotes ?? null }
                : null,
            });
            return (
              <article key={car.vin || `${l.year}-${l.make}-${l.model}`} className="listing-card">
                <div className="listing-body">
                  <p className="hint resale-card-badge">
                    <strong>{view.badge}</strong>
                  </p>
                  <h3 className="resale-card-title">{view.title}</h3>
                  <p>{view.askLine}</p>
                  <p className="hint">{view.bodyLine}</p>
                  <ul className="refuse">
                    <li>{view.resaleLine}</li>
                    <li>{view.compsLine}</li>
                    <li>{view.purchaseLine}</li>
                    {view.maxAskLine ? <li>{view.maxAskLine}</li> : null}
                    <li>{view.profitLine}</li>
                    <li>{view.targetLine}</li>
                    <li>{view.confidenceLine}</li>
                  </ul>
                  {isPick && pick?.why ? <p>{pick.why}</p> : null}
                  {isPick && offer && offer.source === "graph" ? (
                    <p>
                      Suggested offer {formatUsd(offer.usd)} (example, not a seller quote)
                      {offer.reason ? `: ${ensureSentenceEnd(offer.reason)}` : "."}{" "}
                      {(() => {
                        const at = profitAtOffer(car, offer.usd);
                        return at.profitMidUsd != null
                          ? `At this offer, profit after costs is about ${formatUsd(at.profitLowUsd ?? at.profitMidUsd)} to ${formatUsd(at.profitHighUsd ?? at.profitMidUsd)} (mid ${formatUsd(at.profitMidUsd)}). ${at.target.sentence}`
                          : "Profit at this offer is unknown: the resale value could not be estimated.";
                      })()}
                    </p>
                  ) : isPick && offer?.note ? (
                    <p className="hint">{offer.note}</p>
                  ) : null}
                  {!isPick && rankByVin.get(vin) ? (
                    <p className="hint">
                      Ranked #{rankByVin.get(vin)!.rank} by the review
                      {rankByVin.get(vin)!.reason ? `: ${ensureSentenceEnd(rankByVin.get(vin)!.reason!)}` : "."}
                    </p>
                  ) : !isPick && review && !reviewedSet.has(vin) ? (
                    <p className="hint">{NOT_REVIEWED_CAR_NOTE}</p>
                  ) : !isPick && finalistSet.size > 0 && !finalistSet.has(vin) ? (
                    <p className="hint">{GROUP_ONLY_CAR_NOTE}</p>
                  ) : !isPick && rankByVin.size > 0 ? (
                    <p className="hint">{UNRANKED_CAR_NOTE}</p>
                  ) : null}
                  {view.risks.length ? (
                    <ul className="hint">
                      {view.risks.map((risk) => (
                        <li key={risk}>Risk: {risk}</li>
                      ))}
                    </ul>
                  ) : null}
                  {isPick ? <CarDossierPanel dossier={agentVerdict?.dossier} /> : null}
                  <SourcesCheckedLine items={vin ? sourcesByVin[vin] : null} />
                  {vdp && /^https?:\/\//i.test(vdp) ? (
                    <p>
                      <a href={vdp} target="_blank" rel="noreferrer">
                        {listingLinkLabel(vdp)}
                      </a>
                    </p>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
        </>
      )}
      {confirmedBrief ? (
        <ResaleRadarWatchOffer
          sessionId={done.sessionId}
          targetProfitUsd={
            cars.find((c) => c.targetProfitUsd != null)?.targetProfitUsd ?? briefTargetProfitUsd(confirmedBrief)
          }
          pickProfitUsd={best?.profitMidUsd ?? null}
        />
      ) : null}
      <ServDecisionJournal resaleJournal={journal} agentVerdict={agentVerdict} defaultOpen verifyId={runId} />
    </div>
  );
}
