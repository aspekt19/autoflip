import { PRICE_RATING_HOW, priceBadgeHeadline, type PriceBadge } from "@/domain/price-badge";

export function PriceBadgeView({ badge }: { badge: PriceBadge }) {
  const head = priceBadgeHeadline(badge);
  return (
    <p className={`price-badge ${head.detail ? "fair" : badge.tone}`}>
      <strong>{head.strong}</strong>
      {head.detail ? <span> · {head.detail}</span> : badge.deltaLabel ? <span> · {badge.deltaLabel}</span> : null}
      {badge.sampleNote ? <span className="hint"> · {badge.sampleNote}</span> : null}
    </p>
  );
}

export function PriceRatingHow() {
  return (
    <details className="decision">
      <summary className="prose-title">How we rate prices</summary>
      <p>{PRICE_RATING_HOW}</p>
    </details>
  );
}
