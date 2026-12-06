/**
 * What the shopper reads about how the cars were chosen, from the review's actual structure (live Flip 11): the
 * screening model's documented choice (its reason per shortlisted car and its note on the rest), then the review
 * graph's rounds and ranking. One function per line, used by the chat card and the run page alike, so the two
 * never disagree. Pure: nothing here decides anything.
 */
import type { ResaleScreenSummary } from "./agent-verdict-schema";
import { GROUP_ONLY_CAR_NOTE, NOT_REVIEWED_CAR_NOTE, setAsideWhen } from "./graph-review-plan";
import { UNRANKED_CAR_NOTE } from "./decide-graph-v4";

export type ResaleReviewForView = {
  note?: string | null;
  reviewedKeys?: readonly string[] | null;
  finalistKeys?: readonly string[] | null;
  screen?: ResaleScreenSummary | null;
  /** Shortlisted cars set aside before the review graph, with the exact late fact and its source (live Flip 13). */
  setAside?: readonly ResaleSetAsideForView[] | null;
  /** Dollar figures in the screening and graph prose that contradict the computed figures (live Flip 14). */
  numberChecks?: { retry?: string | null; lines?: ReadonlyArray<{ line: string }> | null } | null;
  /** Every graph round, with what the graph wrote in it (older runs carry none). */
  rounds?: ReadonlyArray<{
    kind: string;
    level: number;
    keys: readonly string[];
    status: string;
    written?: { why: string | null; ranking: ReadonlyArray<{ key: string; rank: number; reason: string | null }> | null } | null;
  }> | null;
};
export type ResaleSetAsideForView = { key: string; car?: string | null; reason: string; fact?: string | null; source?: string | null; stage?: "after_shortlist" | "between_rounds" | null };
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

/**
 * What the graph wrote about a car in the last group round it was in: its own ranking line for the car, or else its
 * reason for that group's choice. Quoted as stored; null when the run kept nothing written.
 */
export function groupRoundWriting(review: ResaleReviewForView | null | undefined, vin: string): string | null {
  const rounds = (review?.rounds ?? []).filter((r) => r.kind === "group" && r.status === "ok" && r.keys.some((k) => up(k) === up(vin)));
  const round = rounds.sort((a, b) => b.level - a.level)[0];
  const written = round?.written;
  if (!written) return null;
  const entry = (written.ranking ?? []).find((e) => up(e.key) === up(vin));
  if (entry?.reason) return `The graph's own line for it in that round, ranked #${entry.rank}: ${sentence(entry.reason)}`;
  return written.why ? `The graph's reason for that round's choice: ${sentence(written.why)}` : null;
}

function groupOnlyNote(review: ResaleReviewForView | null, vin: string): string {
  const writing = groupRoundWriting(review, vin);
  return writing ? `${GROUP_ONLY_CAR_NOTE} ${writing}` : GROUP_ONLY_CAR_NOTE;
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
    if (!reviewed.has(vin)) {
      const s = (review?.setAside ?? []).find((x) => up(x.key) === vin);
      return s ? setAsideLine(s) : "Shortlisted by the screening model, then set aside before the review graph (see the review note).";
    }
    if (finalists.size > 0 && !finalists.has(vin)) return groupOnlyNote(review, vin);
    return ranking.length ? "Shortlisted and compared by the review graph; not in its ranked top cars." : null;
  }
  if (review && !reviewed.has(vin)) return NOT_REVIEWED_CAR_NOTE;
  if (finalists.size > 0 && !finalists.has(vin)) return groupOnlyNote(review, vin);
  return ranking.length ? UNRANKED_CAR_NOTE : null;
}

/**
 * How the review placed one car, from the screening's own output (live Flip 13): the pick, a car it shortlisted, or a
 * car it left out. Null when no screening ran (the old graph-coverage lines apply). Display only: the order and the
 * grouping follow the model's documented judgment; code never re-ranks a left-out car by profit.
 */
export type ResaleReviewRole = "pick" | "shortlisted" | "not_shortlisted";

export function resaleReviewRole(input: { vin: string; isPick: boolean; shortlistKeys: readonly string[] | null | undefined }): ResaleReviewRole | null {
  if (input.isPick) return "pick";
  if (!input.shortlistKeys) return null;
  return input.shortlistKeys.some((k) => up(k) === up(input.vin)) ? "shortlisted" : "not_shortlisted";
}

/**
 * The cars the screening model chose (null when no screening chose one). A car it chose that code then removed under
 * the confirmed profit-target limit is still one it chose: it is listed with its set-aside line, not under "Not
 * shortlisted" (live Resale run_18c0…: the card said the screening chose 7, code dropped 1, and "Not shortlisted"
 * showed that same car, "1 of 7", beside "none left out").
 */
export function screeningShortlistKeys(review: ResaleReviewForView | null | undefined): string[] | null {
  const screen = review?.screen;
  if (!screen || !screen.ok) return null;
  const chosen = screen.shortlist.map((p) => up(p.key));
  const dropped = (screen.droppedForTarget ?? []).map((d) => up(d.key)).filter((k) => !chosen.includes(k));
  return [...chosen, ...dropped];
}

/** Shown cars in the review's order: the pick, graph-ranked cars by rank, other shortlisted cars, then the rest. */
export function orderByReview<T extends { vin: string }>(
  rows: readonly T[],
  review: ResaleReviewForView | null | undefined,
  ranking?: readonly RankForView[] | null,
): T[] {
  const keys = screeningShortlistKeys(review);
  const rank = new Map((ranking ?? []).map((e) => [up(e.key), e.rank] as const));
  const place = (r: T) => {
    const v = up(r.vin);
    if (rank.has(v)) return rank.get(v)!;
    if (keys) {
      const i = keys.indexOf(v);
      return i >= 0 ? 1_000 + i : 1_000_000;
    }
    return 1_000;
  };
  return rows.map((r, i) => ({ r, i })).sort((a, b) => place(a.r) - place(b.r) || a.i - b.i).map((x) => x.r);
}

/** The most cars the page lists besides the pick when no screening shortlist says otherwise. */
export const RESALE_SHOWN_ALTERNATIVES = 8;

/**
 * The cars listed besides the pick: every car the screening shortlisted (a shortlisted car is never cut by the
 * display cap, so the page's count of shortlisted cars is the screening's own count), then others up to the cap.
 * Shortlisted cars keep their order and come first.
 */
export function alternativesToShow<T extends { vin: string }>(rows: readonly T[], shortlistKeys: readonly string[] | null | undefined): T[] {
  if (!shortlistKeys) return rows.slice(0, RESALE_SHOWN_ALTERNATIVES);
  const keys = new Set(shortlistKeys.map(up));
  const inList = rows.filter((r) => keys.has(up(r.vin)));
  const rest = rows.filter((r) => !keys.has(up(r.vin)));
  return [...inList, ...rest].slice(0, Math.max(RESALE_SHOWN_ALTERNATIVES, inList.length));
}

/** The screening block shown with the review note: what it chose and why, and why it left the rest out. */
export type ResaleScreeningViewModel = {
  picks: Array<{ key: string; car: string | null; reason: string }>;
  others: string | null;
  ignored: string | null;
  /** Shortlisted cars set aside before the graph, each named with its fact and source (absent on older runs). */
  setAside?: Array<{ key: string; car: string | null; line: string }>;
  /** Quoted dollar figures that contradict the computed figures, each with both numbers (absent when none). */
  numberChecks?: string[];
};

/** The number-check lines shown with the review: each mismatch with both numbers, plus the retry when one ran. */
export function numberCheckLines(review: ResaleReviewForView | null | undefined): string[] {
  const c = review?.numberChecks;
  if (!c) return [];
  const lines = (c.lines ?? []).map((l) => l.line).filter((l): l is string => typeof l === "string" && l.trim().length > 0);
  const retry =
    c.retry === "used"
      ? lines.length
        ? "A quoted figure did not match our computed figure, so the review graph was asked once more; its second answer is used and still has these mismatches:"
        : "A quoted figure did not match our computed figure, so the review graph was asked once more; every figure in its second answer matches."
      : c.retry === "failed"
        ? "A quoted figure did not match our computed figure; the review graph was asked once more but did not answer, so the first answer stands."
        : null;
  return [...(retry ? [retry] : []), ...lines];
}

/** One line naming a set-aside car, the hard limit it broke, and the exact fact and its source when recorded. */
export function setAsideLine(s: ResaleSetAsideForView): string {
  const fact = s.fact?.trim() ? `: ${s.fact.trim().replace(/[.]$/, "")}${s.source?.trim() ? ` (source: ${s.source.trim()})` : ""}` : "";
  return sentence(`Set aside ${setAsideWhen(s.stage ?? "after_shortlist")}: ${s.car?.trim() || s.key}, ${s.reason}${fact}`);
}

export function resaleScreeningView(review: ResaleReviewForView | null | undefined): ResaleScreeningViewModel | null {
  const screen = review?.screen;
  const numberChecks = numberCheckLines(review);
  const carOf = (key: string) => (screen && screen.ok ? screen.shortlist.find((p) => up(p.key) === up(key))?.car?.trim() : null) || null;
  const targetDrops = (screen?.droppedForTarget ?? []).map((d) => ({
    key: up(d.key),
    car: carOf(d.key),
    line: sentence(d.line),
  }));
  if (!screen || !screen.ok) {
    if (!targetDrops.length && !numberChecks.length) return null;
    const setAside = [
      ...targetDrops.map((d) => ({ ...d, car: d.car || review?.setAside?.find((s) => up(s.key) === d.key)?.car?.trim() || null })),
      ...(review?.setAside ?? []).filter((s) => !targetDrops.some((d) => d.key === up(s.key))).map((s) => ({ key: up(s.key), car: s.car?.trim() || null, line: setAsideLine(s) })),
    ];
    return {
      picks: [],
      others: null,
      ignored: null,
      ...(setAside.length ? { setAside } : {}),
      ...(numberChecks.length ? { numberChecks } : {}),
    };
  }
  const setAside = [
    ...targetDrops.map((d) => ({ ...d, car: d.car || carOf(d.key) })),
    ...(review?.setAside ?? [])
      .filter((s) => !targetDrops.some((d) => d.key === up(s.key)))
      .map((s) => ({ key: up(s.key), car: s.car?.trim() || carOf(s.key), line: setAsideLine({ ...s, car: s.car?.trim() || carOf(s.key) }) })),
  ];
  return {
    ...(setAside.length ? { setAside } : {}),
    ...(numberChecks.length ? { numberChecks } : {}),
    picks: screen.shortlist.map((p) => ({ key: up(p.key), car: p.car?.trim() || null, reason: sentence(p.reason) })),
    others: screen.others?.trim() ? `Why the others were left out (the screening model's note): ${sentence(screen.others)}` : null,
    ignored: screen.ignoredKeys.length ? `${screen.ignoredKeys.length} id${screen.ignoredKeys.length === 1 ? "" : "s"} the screening named ${screen.ignoredKeys.length === 1 ? "is" : "are"} not among the eligible cars and ${screen.ignoredKeys.length === 1 ? "was" : "were"} ignored.` : null,
  };
}
