import type { DossierCardView } from "@/domain/car-dossier";

/**
 * What we know about this car and where it came from: the key facts with their sources, what the seller says
 * (their words, quoted, not verified), any place the seller's words disagree with our data, and what was not
 * checked. Reads the same dossier the decision was made from.
 */
export function CarDossierPanel({ dossier }: { dossier: DossierCardView | null | undefined }) {
  if (!dossier) return null;
  const { keyFacts, sellerSaid, conflicts, notChecked } = dossier;
  const noAnswer = dossier.noAnswer ?? [];
  if (keyFacts.length === 0 && sellerSaid.length === 0 && conflicts.length === 0 && notChecked.length === 0 && noAnswer.length === 0) return null;
  return (
    <section className="car-dossier" aria-label="What we checked on this car">
      <p className="hint">
        <strong>What we checked on this car</strong>
      </p>
      {keyFacts.length > 0 ? (
        <ul className="car-dossier-facts">
          {keyFacts.map((fact) => (
            <li key={fact.label}>
              {fact.label}: <strong>{fact.value}</strong> <span className="hint">({fact.source})</span>
            </li>
          ))}
        </ul>
      ) : null}
      {conflicts.length > 0 ? (
        <ul className="car-dossier-conflicts">
          {conflicts.map((line) => (
            <li key={line}>
              <strong>Does not match:</strong> {line}
            </li>
          ))}
        </ul>
      ) : null}
      {sellerSaid.length > 0 ? (
        <>
          <p className="hint">The seller says (their words, not verified):</p>
          <ul className="car-dossier-seller">
            {sellerSaid.map((claim) => (
              <li key={claim.quote}>
                {claim.concern ? <strong>Possible risk: </strong> : null}
                {claim.statement} <span className="hint">“{claim.quote}”</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {noAnswer.length > 0 ? <p className="hint">Looked up, but the source did not answer (not a clean result): {noAnswer.join(" · ")}.</p> : null}
      {notChecked.length > 0 ? <p className="hint">Not checked: {notChecked.join(" · ")}.</p> : null}
    </section>
  );
}
