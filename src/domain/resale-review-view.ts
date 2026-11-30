/**
 * What the shopper reads about how the cars were chosen, from the review's actual structure (live Flip 11): the
 * screening model's documented choice (its reason per shortlisted car and its note on the rest), then the review
 * graph's rounds and ranking. One function per line, used by the chat card and the run page alike, so the two
 * never disagree. Pure: nothing here decides anything.
 */
import type { ResaleScreenSummary } from "./agent-verdict-schema";
import { GROUP_ONLY_CAR_NOTE, NOT_REVIEWED_CAR_NOTE } from "./graph-review-plan";
import { UNRANKED_CAR_NOTE } from "./decide-graph-v4";

export type ResaleReviewForView = {
  note?: string | null;
  reviewedKeys?: readonly string[] | null;
  finalistKeys?: readonly string[] | null;
  screen?: ResaleScreenSummary | null;
};
export type RankForView = { key: string; rank: number; reason: string | null };

const up = (k: string | null | undefined) => (k ?? "").trim().toUpperCase();
const sentence = (t: string) => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

/** The screening's reason for one car, when the screening shortlisted it. */
export function screeningReasonFor(review: ResaleReviewForView | null | undefined, vin: string): string | null {
  const screen = review?.screen;
  if (!screen || !screen.ok) return null;
  const hit = screen.shortlist.find((p) => up(p.key) === up(vin));
  return hit ? `Shortlisted by the screening model: ${sentence(hit.reason)}` : null;
}

/** The per-car line on how the review treated a car that is not the pick (null when there is nothing to say). */
export function resaleCarReviewNote(input: {
  vin: string;
  isPick: boolean;
  review: ResaleReviewForView | null | undefined;
  ranking?: readonly RankForView[] | null;
}): string | null {
  const vin = up(input.vin);
  const review = input.review ?? null;
  const ranking = input.ranking ?? [];
  if (input.isPick) return null;
  const rank = ranking.find((e) => up(e.key) === vin);
  if (rank) return `Ranked #${rank.rank} by the review graph${rank.reason ? `: ${sentence(rank.reason)}` : "."}`;
  const reviewed = new Set((review?.reviewedKeys ?? []).map(up));
  const finalists = new Set((review?.finalistKeys ?? []).map(up));
  const screen = review?.screen ?? null;
  if (screen && screen.ok) {
    const shortlisted = screen.shortlist.some((p) => up(p.key) === vin);
    if (!shortlisted) {
      return `Not shortlisted by the screening model, which read all ${screen.read} eligible cars in one call and chose ${screen.shortlist.length}; its note on the cars it left out is shown with the review.`;
    }
    if (!reviewed.has(vin)) return "Shortlisted by the screening model, then set aside before the review graph (see the review note).";
    if (finalists.size > 0 && !finalists.has(vin)) return GROUP_ONLY_CAR_NOTE;
    return ranking.length ? "Shortlisted and compared by the review graph; not in its ranked top cars." : null;
  }
  if (review && !reviewed.has(vin)) return NOT_REVIEWED_CAR_NOTE;
  if (finalists.size > 0 && !finalists.has(vin)) return GROUP_ONLY_CAR_NOTE;
  return ranking.length ? UNRANKED_CAR_NOTE : null;
}

/** The screening block shown with the review note: what it chose and why, and why it left the rest out. */
export type ResaleScreeningViewModel = {
  picks: Array<{ key: string; car: string | null; reason: string }>;
  others: string | null;
  ignored: string | null;
};

export function resaleScreeningView(review: ResaleReviewForView | null | undefined): ResaleScreeningViewModel | null {
  const screen = review?.screen;
  if (!screen || !screen.ok) return null;
  return {
    picks: screen.shortlist.map((p) => ({ key: up(p.key), car: p.car?.trim() || null, reason: sentence(p.reason) })),
    others: screen.others?.trim() ? `Why the others were left out (the screening model's note): ${sentence(screen.others)}` : null,
    ignored: screen.ignoredKeys.length ? `${screen.ignoredKeys.length} id${screen.ignoredKeys.length === 1 ? "" : "s"} the screening named ${screen.ignoredKeys.length === 1 ? "is" : "are"} not among the eligible cars and ${screen.ignoredKeys.length === 1 ? "was" : "were"} ignored.` : null,
  };
}
