"use client";

import { ReviewCoverageBlock } from "@/components/ReviewCoverageBlock";
import { NotShortlistedList } from "@/components/NotShortlistedList";
import Link from "next/link";
import { useEffect } from "react";
import type { RunView } from "@/domain/run-view";
import { runReportModel } from "@/domain/run-view";
import { pickHeading } from "@/domain/run-view";
import { accidentHistoryBuyerLine, NO_ACCIDENT_ALTERNATIVE_TEXT } from "@/domain/accident-hard-constraint";
import { formatNumber, formatUsd } from "@/domain/format";
import { buyerDistanceText } from "@/domain/geo";
import { FindRadarWatchOffer } from "./FindRadarWatchOffer";
import { RunClarificationForm } from "./RunClarificationForm";
import { SourcesCheckedLine } from "./SourcesCheckedLine";
import { FindCarCardView } from "./FindCarCardView";

function newSearchHref(kind: RunView["kind"]): string {
  if (kind === "resale") return "/resale";
  if (kind === "check") return "/check";
  return "/find";
}

export function RunReport({ run }: { run: RunView }) {
  const model = runReportModel(run);
  useEffect(() => {
    document.getElementById("main")?.scrollIntoView({ block: "start" });
  }, [run.id]);
  return (
    <article className="run-report">
      <p className="kicker">{model.kicker}</p>
      <h1>{model.title}</h1>
      <p className="hint">{model.phaseLine}</p>
      {model.verdictLine ? <p className="verdict-level badge">{model.verdictLine}</p> : null}
      {model.buyerMessage ? <p>{model.buyerMessage}</p> : null}
      {model.searchLine ? <p>{model.searchLine}</p> : null}
      {model.confidenceLine ? <p>{model.confidenceLine}</p> : null}
      {model.failureLines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <p className="hint">{model.chargeLine}</p>
      {model.note ? <p>{model.note}</p> : null}
      {model.clarifications.length > 0 ? (
        <ul>
          {model.clarifications.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      {model.limits.length > 0 ? (
        <ul>
          {model.limits.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      {model.listings.length > 0 ? <ReviewCoverageBlock note={model.reviewNote} screening={model.screening} /> : null}
      {model.journal.length > 0 ? (
        <details className="agent-decision-trail onboarding-note serv-decision-journal" open>
          <summary>
            <strong>How this decision was made</strong>
          </summary>
          <ol>
            {model.journal.map((step, index) => (
              <li key={`${step.title}-${index}`}>
                <strong>{step.title}</strong> {step.sentence}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      {model.sources.length > 0 ? (
        <section>
          <h2>Sources</h2>
          <ul>
            {model.sources.map((source) => (
              <li key={source}>{source}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {model.listings.length > 0 ? (
        <div className="run-listings">
          {model.listings.map((car) => {
            const guidance = pickHeading(run, Boolean(car.picked), car.alternativeLabel);
            const historyLine = car.alternativeLabel
              ? NO_ACCIDENT_ALTERNATIVE_TEXT
              : accidentHistoryBuyerLine(car.accidentCount);
            if (car.card) {
              // The same card the chat showed for this car (live Find 21: the two views disagreed).
              return (
                <div key={car.vin} className="run-car" data-vin={car.vin}>
                  {guidance ? <p className="run-pick-label">{guidance}</p> : null}
                  {car.alternativeLabel ? <p className="hint">{NO_ACCIDENT_ALTERNATIVE_TEXT}</p> : null}
                  {car.reviewLine ? <p className="hint run-review-line">{car.reviewLine}</p> : null}
                  <FindCarCardView card={car.card} />
                </div>
              );
            }
            return (
              <article key={car.vin} className="run-car" data-vin={car.vin}>
                {guidance ? <p className="run-pick-label">{guidance}</p> : null}
                <h2 className="run-car-title">{car.title}</h2>
                {car.summary ? <p>{car.summary}</p> : null}
                {car.reviewLine ? <p className="hint run-review-line">{car.reviewLine}</p> : null}
                <p className="support">
                  {car.priceUsd == null ? "Price not listed" : formatUsd(car.priceUsd)}
                  {car.miles == null ? "" : ` · ${formatNumber(car.miles)} miles`}
                  {` · ${buyerDistanceText({ distanceMiles: car.distanceMiles, radiusCheck: car.radiusCheck })}`}
                  {historyLine ? ` · ${historyLine}` : ""}
                  {car.drivetrain ? ` · ${car.drivetrain}` : car.drivetrainUnknown ? " · Drivetrain not listed" : ""}
                  {car.place ? ` · ${car.place}` : ""}
                  {car.dealer ? ` · ${car.dealer}` : ""}
                </p>
                {car.listingHref && car.linkLabel ? (
                  <p>
                    <a href={car.listingHref}>{car.linkLabel}</a>
                  </p>
                ) : null}
                <SourcesCheckedLine items={car.sourcesChecked} />
              </article>
            );
          })}
        </div>
      ) : null}
      <NotShortlistedList
        items={model.notShortlisted.map((c) => ({ key: c.vin, title: c.title, facts: c.facts, href: c.listingHref, linkLabel: c.linkLabel }))}
        read={model.screeningRead}
      />
      <div className="run-report-footer">
        <p className="btn-row">
          <Link className="quiet" href={newSearchHref(run.kind)}>
            New search
          </Link>
          <a className="quiet" href={model.permalink}>
            Open this search
          </a>
        </p>
        {model.viewerIsOwner && run.kind === "find" ? <FindRadarWatchOffer runId={run.id} clarifications={model.clarifications} /> : null}
        {model.viewerIsOwner ? <RunClarificationForm runId={run.id} /> : null}
      </div>
      {/* Closed by default, like the chat's Technical details (live Find 22 screenshot showed it open). */}
      <details className="onboarding-note technical-details">
        <summary>Reference codes</summary>
        {model.technicalIds.length === 0 ? <p className="hint">No response id was recorded.</p> : null}
        {model.technicalIds.map((id) => (
          <p key={id} className="response-id">
            {id}
          </p>
        ))}
        {model.usageLines.map((line) => (
          <p key={line} className="hint">
            {line}
          </p>
        ))}
      </details>
    </article>
  );
}
