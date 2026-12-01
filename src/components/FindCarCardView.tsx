import { CarDossierPanel } from "@/components/CarDossierPanel";
import { PriceBadgeView } from "@/components/PriceBadge";
import { SourcesCheckedLine } from "@/components/SourcesCheckedLine";
import { clipAtSentenceBoundary } from "@/domain/buyer-text";
import type { FindCarCard } from "@/domain/find-car-card";

/**
 * One Find car, the same in the chat and on the run page (live Find 21): verified facts first, the decider's line,
 * then the search agent's own note with every verified fact it contradicts listed beside it.
 */
export function FindCarCardView({ card, heading }: { card: FindCarCard; heading?: string | null }) {
  return (
    <article className="listing-card" data-vin={card.vin ?? undefined}>
      <div className="listing-body">
        {heading ? <p className="hint">{heading}</p> : null}
        <h3>{card.title}</h3>
        {card.rankLabel ? <p className="hint find-card-rank">{card.rankLabel}</p> : null}
        {card.chosenByCode ? <p className="hint">{card.chosenByCode}</p> : null}
        {card.recallWarning ? <p className="warn">{card.recallWarning}</p> : null}
        {card.trimNote ? <p className="hint">{card.trimNote}</p> : null}
        <p>{card.factsLine}</p>
        <p className="hint">{card.bodyLine}</p>
        {card.place ? <p className="hint">{card.place}</p> : null}
        {card.note ? <ExpandableReason text={card.note} /> : null}
        <ConflictList lines={card.noteConflicts} />
        {card.decision ? (
          <p>
            <strong>{card.decision.action}</strong>
            {card.decision.confidence ? ` · ${card.decision.confidence} confidence` : ""}
          </p>
        ) : null}
        {card.dossier ? <CarDossierPanel dossier={card.dossier} /> : null}
        {card.priceBadge ? <PriceBadgeView badge={card.priceBadge} /> : null}
        {card.offer ? (
          <p className="hint">
            {card.offer.source === "graph" ? "Review graph's example offer" : "Search agent's suggested offer"}: {card.offer.text}
          </p>
        ) : null}
        {card.agentNote ? (
          <details className="agent-note">
            <summary className="hint">Search agent's note (written while searching, before the checks above)</summary>
            <p>{card.agentNote.text}</p>
            <ConflictList lines={card.agentNote.conflicts} />
          </details>
        ) : null}
        <SourcesCheckedLine items={card.sources} />
        {card.link ? (
          <p>
            <a href={card.link.href} target="_blank" rel="noreferrer">
              {card.link.label}
            </a>
          </p>
        ) : null}
      </div>
    </article>
  );
}

function ConflictList({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <ul className="warn prose-conflicts" aria-label="Where this note disagrees with our checks">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

/** Show the full reason when it fits; otherwise clip at a sentence and let the buyer expand it. */
export function ExpandableReason({ text }: { text: string }) {
  const { text: preview, clipped } = clipAtSentenceBoundary(text, 1200);
  if (!clipped) return <p>{text}</p>;
  return (
    <details>
      <summary>{preview}</summary>
      <p>{text}</p>
    </details>
  );
}
