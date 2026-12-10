"use client";

import Link from "next/link";
import { useState } from "react";
import { ServChat, type ServChatDonePayload } from "@/components/ServChat";
import { ServDecisionJournal } from "@/components/ServDecisionJournal";
import { FindCarCardView } from "@/components/FindCarCardView";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import type { BestDealResult } from "@/domain/find-best-deal";
import { formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import type { PriceBadge } from "@/domain/price-badge";
import { buildFindCarCards, storedFindCarCard, type FindCarCard, type FindCardPoolRow, type FindCardSourceItem } from "@/domain/find-car-card";
import { shownRankingNote } from "@/domain/decide-graph-v4";
import { parseSearchCounts, searchCountsLine } from "@/domain/search-outcome";

/**
 * Find intake is one SERV chat window. Results reuse existing card/report shapes
 * from the chat API payload (bestDeal / pickAgentVerdict / confirmedBrief).
 */
export function FindChatFlow({ initialNote = null }: { initialNote?: string | null }) {
  const [done, setDone] = useState<ServChatDonePayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!done) {
    return (
      <ServChat
        endpoint="/api/find/chat"
        initialMessage={initialNote}
        placeholder="Describe the car you need and your budget…"
        onDone={setDone}
        onError={setError}
        statusPoll
      />
    );
  }

  const result = done.result;
  const bestDeal = (result.bestDeal ?? null) as BestDealResult | null;
  const verdict = (result.pickAgentVerdict ?? null) as AgentVerdict | null;
  const confirmedBrief = (result.confirmedBrief ?? null) as ShopperBrief | null;
  const creditNote = typeof result.creditNote === "string" ? result.creditNote : null;
  const honesty = typeof result.honesty === "string" ? result.honesty : null;
  const runId = typeof result.runId === "string" ? result.runId : null;
  const offerPool = (Array.isArray(result.offerPool) ? result.offerPool : []) as FindCardPoolRow[];
  const ranked = bestDeal?.ranked ?? [];
  // The run's own counts (searches, cars seen, cars that passed the hard limits), the same line the run page shows.
  const searchCounts = parseSearchCounts(result.searchCounts);
  const searchLine = searchCounts ? searchCountsLine(searchCounts) : null;
  const orderNote = shownRankingNote(
    verdict?.ranking,
    ranked.slice(0, 8).map((c) => c.vin ?? "").filter(Boolean),
  );
  // The server's cards (the same ones the run page shows). Results saved before Find 21 are built here with the same
  // builder from the same fields.
  const storedCards = Array.isArray(result.cards) ? result.cards.map(storedFindCarCard).filter((c): c is FindCarCard => Boolean(c)) : [];
  const cards =
    storedCards.length > 0
      ? storedCards
      : buildFindCarCards({
          bestDeal,
          verdict,
          offerPool,
          sourcesCheckedByVin: (result.sourcesCheckedByVin ?? {}) as Record<string, FindCardSourceItem[]>,
          priceBadgeByVin: (result.priceBadgeByVin ?? {}) as Record<string, PriceBadge>,
        });

  return (
    <div className="find-results" id="find-results">
      {honesty ? <p className="lead">{honesty}</p> : null}
      {creditNote ? <p className="hint">{creditNote}</p> : null}
      {error ? (
        <p className="warn" role="alert">
          {error}
        </p>
      ) : null}

      {confirmedBrief ? (
        <section className="onboarding-note" aria-label="Confirmed search brief">
          <h2>Confirmed brief</h2>
          <pre className="hint" style={{ whiteSpace: "pre-wrap", fontFamily: "inherit" }}>
            {formatShopperBriefForPeople(confirmedBrief, { confirmed: true })}
          </pre>
        </section>
      ) : null}

      {searchLine && !honesty?.includes(searchLine) ? <p className="hint">{searchLine}</p> : null}

      {runId ? (
        <p className="btn-row">
          <Link className="quiet" href={`/run/${runId}`}>
            {ranked.length > 0 ? "Open match report" : "Open the run page (what was searched)"}
          </Link>
        </p>
      ) : null}

      {ranked.length === 0 ? (
        <p className="lead">SERV did not choose a car from live inventory for this chat.</p>
      ) : (
        <>
        {orderNote ? <p className="hint">{orderNote}</p> : null}
        <div className="find-results-grid listing-grid">
          {cards.map((card) => (
            <FindCarCardView key={card.key} card={card} />
          ))}
        </div>
        </>
      )}

      <ServDecisionJournal agentVerdict={verdict} defaultOpen verifyId={runId} />
    </div>
  );
}
