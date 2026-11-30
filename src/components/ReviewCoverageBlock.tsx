import type { ResaleScreeningViewModel } from "@/domain/resale-review-view";

/**
 * How the cars were chosen, in the main body of the chat and the run page alike: the review's coverage note, then the
 * screening model's own documented choice (each shortlisted car with its reason, and its note on the rest).
 */
export function ReviewCoverageBlock({ note, screening }: { note: string | null | undefined; screening: ResaleScreeningViewModel | null | undefined }) {
  if (!note && !screening) return null;
  return (
    <section className="onboarding-note" aria-label="How the cars were chosen">
      <h2>How the cars were chosen</h2>
      {note ? <p>{note}</p> : null}
      {screening && screening.picks.length ? (
        <>
          <p className="hint">The screening model&apos;s shortlist and its reason for each car:</p>
          <ol className="refuse">
            {screening.picks.map((p) => (
              <li key={p.key}>
                <strong>{p.car ?? p.key}</strong>: {p.reason}
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {(screening?.setAside ?? []).map((s) => (
        <p key={s.key} className="run-set-aside">
          {s.line}
        </p>
      ))}
      {(screening?.numberChecks ?? []).map((line) => (
        <p key={line} className="run-number-check">
          {line}
        </p>
      ))}
      {screening?.others ? <p className="hint">{screening.others}</p> : null}
      {screening?.ignored ? <p className="hint">{screening.ignored}</p> : null}
    </section>
  );
}
