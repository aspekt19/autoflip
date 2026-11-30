export type NotShortlistedItem = { key: string; title: string; facts: string; href: string | null; linkLabel: string | null };

/**
 * Cars the screening model read and left out, shown as such (live Flip 13): no profit or target headline, never as
 * alternatives. Why they were left out is the model's own note, shown once in "How the cars were chosen".
 */
export function NotShortlistedList({ items, read }: { items: readonly NotShortlistedItem[]; read: number | null }) {
  if (!items.length) return null;
  return (
    <details className="onboarding-note not-shortlisted">
      <summary>
        <strong>
          Not shortlisted by the screening model ({items.length} shown{read != null ? ` of the ${read} cars it read` : ""})
        </strong>
      </summary>
      <p className="hint">
        The screening model left these out; its note on why is under &ldquo;How the cars were chosen&rdquo;. They are not
        alternatives and the review graph did not compare them.
      </p>
      <ul>
        {items.map((c) => (
          <li key={c.key}>
            {c.title} · {c.facts}
            {c.href && c.linkLabel ? (
              <>
                {" "}
                · <a href={c.href} target="_blank" rel="noreferrer">{c.linkLabel}</a>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
