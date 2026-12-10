"use client";

import { carListingLink } from "@/domain/listing-link-label";
import { CarDossierPanel } from "@/components/CarDossierPanel";
import { briefTargetProfitUsd } from "@/domain/brief-target-profit";
import Link from "next/link";
import { useState } from "react";
import { ServChat, type ServChatDonePayload } from "@/components/ServChat";
import { ServDecisionJournal } from "@/components/ServDecisionJournal";
import { useAccountLoad } from "@/components/use-account-load";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import { resaleChatCardView } from "@/domain/resale-chat-card";
import { resaleCarReviewNote, resaleReviewRole, resaleScreeningView, screeningReasonFor, screeningShortlistKeys } from "@/domain/resale-review-view";
import { NotShortlistedList, type NotShortlistedItem } from "@/components/NotShortlistedList";
import { ReviewCoverageBlock } from "@/components/ReviewCoverageBlock";
import { formatUsd } from "@/domain/format";
import type { ResaleCandidatePnl } from "@/domain/resale-pnl";
import type { ResaleDecisionJournal } from "@/domain/resale-decision-journal";
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import { SourcesCheckedLine } from "@/components/SourcesCheckedLine";
import { ResaleRadarWatchOffer } from "@/components/ResaleRadarWatchOffer";
import { shownRankingNote } from "@/domain/decide-graph-v4";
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
        statusPoll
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
  const offer = agentVerdict?.offer ?? null;
  // How many eligible cars the review graph judged (all of them, in group rounds and a final, when there were many).
  const review = agentVerdict?.review ?? null;
  const screening = resaleScreeningView(review);
  // The display follows the screening's documented judgment (live Flip 13): the pick and the cars it shortlisted are
  // cards; the cars it left out are listed as not shortlisted, never as attractive alternatives.
  const shortlistKeys = screeningShortlistKeys(review);
  const roleOf = (car: ResaleCandidatePnl) =>
    resaleReviewRole({ vin: car.vin ?? "", isPick: Boolean(car.vin && pickKey === car.vin.toUpperCase()), shortlistKeys });
  const allCars = best ? [best, ...alternatives] : alternatives;
  const cars = allCars.filter((c) => roleOf(c) !== "not_shortlisted");
  const leftOut: NotShortlistedItem[] = allCars
    .filter((c) => roleOf(c) === "not_shortlisted")
    .map((c) => {
      const link = carListingLink(c.listing.vdp);
      return {
        key: c.vin,
        title: `${c.listing.year} ${c.listing.make} ${c.listing.model}${c.listing.trim ? ` ${c.listing.trim}` : ""}`,
        facts: [formatUsd(c.askingUsd), c.listing.miles != null ? `${Math.round(c.listing.miles).toLocaleString("en-US")} mi` : null].filter(Boolean).join(" · "),
        href: link?.href ?? null,
        linkLabel: link?.label ?? null,
      };
    });
  const screenRead = review?.screen?.read ?? null;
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

      {allCars.length === 0 ? (
        <p className="lead">SERV did not choose a flip from live inventory for this chat.</p>
      ) : (
        <>
        <ReviewCoverageBlock note={review?.note} screening={screening} />
        {shortlistKeys ? (
          <p className="hint">
            {cars.length} {cars.length === 1 ? "car" : "cars"} below: {best ? "the pick and " : ""}
            {cars.length - (best ? 1 : 0)} other shortlisted {cars.length - (best ? 1 : 0) === 1 ? "car" : "cars"}
            {leftOut.length ? `; ${leftOut.length} not shortlisted listed separately` : ""}.
          </p>
        ) : null}
        {orderNote ? <p className="hint">{orderNote}</p> : null}
        <div className="listing-grid">
          {/* Every car the decision shows (the pick and its alternatives), the same list as the run page. */}
          {cars.map((car) => {
            const l = car.listing;
            // The car's own feed link, keyed by this car's listing, labelled for what the page is.
            const link = carListingLink(l.vdp);
            const vin = (car.vin ?? "").toUpperCase();
            const pick = agentPicks.find((p) => (p.vin ?? "").toUpperCase() === vin);
            const isPick = Boolean(vin && pickKey === vin);
            const view = resaleChatCardView({
              car,
              pick: isPick
                ? { action: agentVerdict?.verdict ?? null, confidence: agentVerdict?.confidence ?? null, riskNotes: pick?.riskNotes ?? null }
                : null,
              graphOfferUsd: isPick && offer?.source === "graph" ? offer.usd : null,
            });
            const reviewLine = resaleCarReviewNote({ vin, isPick, review, ranking: agentVerdict?.ranking ?? null });
            const screenLine = screeningReasonFor(review, vin);
            return (
              <article key={car.vin || `${l.year}-${l.make}-${l.model}`} className="listing-card">
                <div className="listing-body">
                  <p className="hint resale-card-badge">
                    <strong>{view.badge}</strong>
                  </p>
                  <h3 className="resale-card-title">{view.title}</h3>
                  <p className="hint">{view.vinLine}</p>
                  <p>{view.askLine}</p>
                  <p className="hint">{view.bodyLine}</p>
                  <ul className="refuse">
                    <li>{view.resaleLine}</li>
                    <li>{view.compsLine}</li>
                    <li>{view.purchaseLine}</li>
                    <li>{view.profitLine}</li>
                    <li>{view.targetLine}</li>
                    {view.maxAskLine ? <li>{view.maxAskLine}</li> : null}
                    <li>{view.confidenceLine}</li>
                  </ul>
                  {view.assumedLine ? <p className="hint">{view.assumedLine}</p> : null}
                  {view.titleSourceLine ? <p className="hint">{view.titleSourceLine}</p> : null}
                  {isPick && pick?.why ? <p>{pick.why}</p> : null}
                  {isPick && offer && offer.source === "graph" ? (
                    <p>
                      Suggested offer {formatUsd(offer.usd)} (example, not a seller quote)
                      {offer.reason ? `: ${ensureSentenceEnd(offer.reason)}` : "."} The profit lines above are at this offer.
                    </p>
                  ) : isPick && offer?.note ? (
                    <p className="hint">{offer.note}</p>
                  ) : null}
                  {screenLine ? <p className="hint">{screenLine}</p> : null}
                  {reviewLine ? <p className="hint">{reviewLine}</p> : null}
                  {view.risks.length ? (
                    <ul className="hint">
                      {view.risks.map((risk) => (
                        <li key={risk}>Risk: {risk}</li>
                      ))}
                    </ul>
                  ) : null}
                  {isPick ? <CarDossierPanel dossier={agentVerdict?.dossier} /> : null}
                  <SourcesCheckedLine items={vin ? sourcesByVin[vin] : null} />
                  {link ? (
                    <p>
                      <a href={link.href} target="_blank" rel="noreferrer">
                        {link.label}
                      </a>
                    </p>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
        <NotShortlistedList items={leftOut} read={screenRead} />
        </>
      )}
      {/* Nothing could be searched (listing source unavailable), so there is nothing to watch yet. */}
      {confirmedBrief && result.searchFailedAtProvider !== true ? (
        <ResaleRadarWatchOffer
          sessionId={done.sessionId}
          targetProfitUsd={
            cars.find((c) => c.targetProfitUsd != null)?.targetProfitUsd ?? briefTargetProfitUsd(confirmedBrief)
          }
          pickProfitUsd={best?.profitMidUsd ?? null}
          hasPick={Boolean(best)}
        />
      ) : null}
      <ServDecisionJournal resaleJournal={journal} agentVerdict={agentVerdict} defaultOpen verifyId={runId} />
    </div>
  );
}
