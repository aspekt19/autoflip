import { splitCardSources } from "@/domain/find-car-card";
import { sourceStatusWord } from "@/domain/normalized-vehicle";

/**
 * Shared per-source attempt checklist used by Find, Resale, Check, and /run.
 * Code records attempts only — statuses are never a content judgment.
 */
export type SourcesCheckedItem = {
  label?: string | null;
  source?: string | null;
  status?: string | null;
  /** Recalls and complaints answered differently: each half prints with its own status (live Find 24). */
  parts?: { recalls?: string | null; complaints?: string | null } | null;
};

export function formatSourcesCheckedItems(items: readonly SourcesCheckedItem[]): string {
  return splitCardSources(items)
    .map((s) => {
      const label = (s.label ?? s.source ?? "Source").toString();
      const status = sourceStatusWord((s.status ?? "not_attempted").toString());
      return `${label} (${status})`;
    })
    .join(" · ");
}

export function SourcesCheckedLine({
  items,
  className = "hint",
}: {
  items: readonly SourcesCheckedItem[] | null | undefined;
  className?: string;
}) {
  if (!items || items.length === 0) return null;
  return <p className={className}>Sources: {formatSourcesCheckedItems(items)}</p>;
}
