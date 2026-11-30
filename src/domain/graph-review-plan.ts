/**
 * Review every eligible car with a five-slot decide graph: a knockout in as many rounds as the cars need.
 *
 * The graph compares at most five cars per call (slots car_1..car_5). When more cars passed the hard limits, they are
 * dealt into groups of at most five, each group is one graph call (all groups of a round run in parallel), and the
 * winners go on to the next round until five or fewer remain for the final call of the same graph. The final call's
 * answer (pick, action, confidence, second, third, offer) is the decision. Code only splits, times and counts; the
 * graph chooses in every round.
 *
 * Split rule (general, no makes or models): the cars keep the search agent's order and are dealt round-robin, so the
 * agent's strongest candidates land in different groups instead of knocking each other out early.
 *
 * Rounds needed: 1 for up to 5 cars, 2 for up to 25, 3 for up to 125. Each round gets an equal share of the time left
 * (at most the graph timeout). When the time left cannot give every round its minimum, the review covers the most
 * cars that fit in fewer rounds (125 → 25 → 5), and the note says how many were left out and why.
 *
 * A round that fails (timeout, HTTP error, empty or unusable answer) is retried once when the time left still covers
 * the retry and every later round; the trail says so either way.
 */

export const GRAPH_SLOTS_PER_CALL = 5;
/** Three rounds of five-car calls: 25 groups → 5 second-round groups → 1 final. */
export const GRAPH_REVIEW_MAX_CARS = GRAPH_SLOTS_PER_CALL ** 3;

/** Sequential graph rounds needed to bring `n` cars down to one decision. */
export function roundsFor(n: number): number {
  let rounds = 1;
  let capacity = GRAPH_SLOTS_PER_CALL;
  while (n > capacity) {
    rounds += 1;
    capacity *= GRAPH_SLOTS_PER_CALL;
  }
  return rounds;
}

/** Deal rows round-robin into groups of at most five. */
export function dealGroups<T>(rows: readonly T[]): T[][] {
  if (rows.length <= GRAPH_SLOTS_PER_CALL) return rows.length ? [[...rows]] : [];
  const count = Math.ceil(rows.length / GRAPH_SLOTS_PER_CALL);
  const groups: T[][] = Array.from({ length: count }, () => []);
  rows.forEach((row, index) => groups[index % count]!.push(row));
  return groups;
}

export type GraphReviewPlan<T> = {
  groups: T[][];
  beyondCap: T[];
};

/** The first round's groups and the cars past the cap. */
export function planGraphReview<T>(rows: readonly T[], maxCars: number = GRAPH_REVIEW_MAX_CARS): GraphReviewPlan<T> {
  const cap = Math.max(GRAPH_SLOTS_PER_CALL, Math.min(maxCars, GRAPH_REVIEW_MAX_CARS));
  return { groups: dealGroups(rows.slice(0, cap)), beyondCap: rows.slice(cap) };
}

export type GraphReviewRound = {
  /** "group" rounds pick a winner of their cars; the "final" (or the only) round is the decision. */
  kind: "group" | "final" | "single";
  /** 1 = first round; 2 = second round … (the final round has the highest level). */
  level: number;
  /** 1-based group number within its level (null for the final or single round). */
  index: number | null;
  keys: string[];
  status: "ok" | "failed";
  /** The response id of the answer used (the retry's when there was one). */
  responseId: string | null;
  /** Every response id this round produced, first attempt first. */
  responseIds: string[];
  attempts: number;
  pickKey: string | null;
  /** Plain reason for a failed round (timed out after …, HTTP …, unusable answer). */
  reason: string | null;
  /** Why the first attempt failed when the round was retried. */
  firstFailure: string | null;
  /** Wall time of the round, every attempt included (ms). */
  durationMs: number | null;
  /** Each attempt's time limit and wall time, first attempt first (ms). */
  attemptTimes: Array<{ timeoutMs: number; durationMs: number }>;
};

export type GraphReviewCoverage = {
  /** Cars that passed every hard limit. */
  eligible: number;
  /** Cars a first-round (or the only) graph call actually judged; a failed group's cars are not counted. */
  reviewed: number;
  /** First-round groups. */
  groups: number;
  /** Sequential rounds the review used, the final included. */
  levels: number;
  finalists: number;
  beyondCap: number;
  /** Set when the time left could not cover the rounds all eligible cars need (fewer cars were reviewed). */
  timeLimited: boolean;
  rounds: GraphReviewRound[];
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ORDINAL = ["", "first", "second", "third", "fourth"];
const roundName = (level: number) => `${ORDINAL[level] ?? `round-${level}`}-round`;

function roundLabel(r: GraphReviewRound): string {
  if (r.kind !== "group") return "The final round";
  return r.level === 1 ? `Group ${r.index}` : `${roundName(r.level)[0]!.toUpperCase()}${roundName(r.level).slice(1)} group ${r.index}`;
}

/** The headline the page and the trail show: "The review graph reviewed N of M eligible cars…". */
export function graphReviewNote(c: GraphReviewCoverage): string {
  const head = `The review graph reviewed ${c.reviewed} of ${plural(c.eligible, "eligible car")}`;
  const parts: string[] = [];
  const groupRounds = c.rounds.filter((r) => r.kind === "group" || (r.kind === "final" && r.index !== null));
  const levels = [...new Set(groupRounds.map((r) => r.level))].sort((a, b) => a - b);
  const decidedInGroup = c.rounds.some((r) => r.kind === "final" && r.index !== null);
  if (levels.length) {
    const desc: string[] = [`${plural(c.groups, "group round")} of up to ${GRAPH_SLOTS_PER_CALL} cars`];
    for (const level of levels.slice(1)) {
      const at = groupRounds.filter((r) => r.level === level);
      const from = groupRounds.filter((r) => r.level === level - 1 && r.status === "ok").length;
      desc.push(`${plural(at.length, `${roundName(level)} group`)} between the ${from} ${level - 1 === 1 ? "group" : `${roundName(level - 1)}`} winners`);
    }
    const last = levels.at(-1)!;
    parts.push(
      `${head}: ${desc.join(", ")}` +
        (decidedInGroup
          ? `; only one ${last === 1 ? "group" : `${roundName(last)} group`} returned a winner, so its answer is the decision.`
          : c.finalists > 0
            ? `, then a final round between the ${c.finalists} ${last === 1 ? "group" : roundName(last)} winners.`
            : "."),
    );
  } else if (c.timeLimited && c.eligible > c.reviewed) {
    parts.push(`${head}: not enough time was left in this request for group rounds, so only the first ${c.reviewed} in the search agent's order were compared.`);
  } else if (c.eligible > c.reviewed && c.beyondCap === 0) {
    parts.push(`${head} in one round; the graph compares at most ${GRAPH_SLOTS_PER_CALL} cars per round.`);
  } else {
    parts.push(`${head} in one round.`);
  }
  for (const r of c.rounds) {
    if (r.status === "failed") {
      const what = r.kind === "group" ? `${roundLabel(r)} (${plural(r.keys.length, "car")}) was not reviewed` : `${roundLabel(r)} did not answer`;
      parts.push(`${what}: ${r.reason ?? "the graph did not answer"}${r.attempts > 1 ? " (also on the retry)" : ""}.`);
    } else if (r.firstFailure) {
      parts.push(`${roundLabel(r)} failed at first (${r.firstFailure}) and answered on the retry.`);
    }
  }
  if (c.beyondCap > 0 && !(c.timeLimited && !levels.length)) {
    const reviewedCap = c.eligible - c.beyondCap;
    parts.push(
      c.timeLimited
        ? `${plural(c.beyondCap, "car was", "cars were")} past the ${reviewedCap} cars this request had time to review in ${plural(roundsFor(reviewedCap), "round")} and ${c.beyondCap === 1 ? "is" : "are"} not reviewed; they follow the search agent's order.`
        : `${plural(c.beyondCap, "car was", "cars were")} past the cap of ${GRAPH_REVIEW_MAX_CARS} reviewed cars per search and ${c.beyondCap === 1 ? "is" : "are"} not reviewed; they follow the search agent's order.`,
    );
  }
  return parts.join(" ");
}

/** What one graph call returned, as the knockout needs it. */
export type KnockoutCall<R> = {
  ok: boolean;
  pickKey: string | null;
  reason: string | null;
  responseId: string | null;
  /** False when a retry cannot change the outcome (the input failed its own schema check). */
  retryable: boolean;
  result: R;
};

export type KnockoutOutcome<T, R> = {
  /** The deciding call (the final, or the only group that returned a winner); null when no round could decide. */
  final: KnockoutCall<R> | null;
  /** The last call made when no round could decide (for its response id and raw answer). */
  lastFailure: KnockoutCall<R> | null;
  finalRows: T[];
  coverage: GraphReviewCoverage;
};

/**
 * Run the knockout. `runRound` is one graph call on at most five rows; it applies every check on the answer and
 * reports a rejected or failed answer as `ok: false`. Times are in ms.
 */
export async function runGraphKnockout<T, R>(input: {
  rows: readonly T[];
  keyOf: (row: T) => string;
  runRound: (rows: T[], timeoutMs: number) => Promise<KnockoutCall<R>>;
  timeLeftMs: () => number;
  safetyMs: number;
  minRoundMs: number;
  maxRoundMs: number;
  /** False: one round on the first five cars (the note says the graph compares five per round). */
  reviewAll: boolean;
  maxCars?: number;
  /** Clock for round times (tests). */
  now?: () => number;
}): Promise<KnockoutOutcome<T, R>> {
  const { keyOf, minRoundMs, maxRoundMs, safetyMs } = input;
  const share = (roundsLeft: number) => Math.min(maxRoundMs, Math.floor((input.timeLeftMs() - safetyMs) / roundsLeft));
  const rounds: GraphReviewRound[] = [];
  const reviewed = new Set<string>();
  let lastFailure: KnockoutCall<R> | null = null;

  // How many cars the time left can review: the most that fit in rounds that each get their minimum.
  let cap = input.reviewAll ? Math.min(input.rows.length, input.maxCars ?? GRAPH_REVIEW_MAX_CARS, GRAPH_REVIEW_MAX_CARS) : GRAPH_SLOTS_PER_CALL;
  const wanted = cap;
  while (cap > GRAPH_SLOTS_PER_CALL && share(roundsFor(cap)) < minRoundMs) cap = GRAPH_SLOTS_PER_CALL ** (roundsFor(cap) - 1);
  const timeLimited = input.reviewAll && cap < wanted;
  const pool = input.rows.slice(0, cap);
  const beyondCap = input.reviewAll ? input.rows.length - pool.length : 0;

  /** One call, retried once when it failed and the time left still covers the retry and `laterRounds` more rounds. */
  const now = input.now ?? Date.now;
  const timed = async (rows: T[], timeoutMs: number, times: GraphReviewRound["attemptTimes"]) => {
    const started = now();
    const res = await input.runRound(rows, timeoutMs);
    times.push({ timeoutMs, durationMs: Math.max(0, now() - started) });
    return res;
  };
  const call = async (rows: T[], timeoutMs: number, laterRounds: number) => {
    const times: GraphReviewRound["attemptTimes"] = [];
    const first = await timed(rows, timeoutMs, times);
    const ids = [first.responseId].filter((id): id is string => Boolean(id));
    if (first.ok || !first.retryable) return { res: first, attempts: 1, ids, firstFailure: null as string | null, times };
    const retryMs = Math.min(maxRoundMs, input.timeLeftMs() - safetyMs - laterRounds * minRoundMs);
    if (retryMs < minRoundMs) return { res: first, attempts: 1, ids, firstFailure: null, times };
    const second = await timed(rows, retryMs, times);
    if (second.responseId) ids.push(second.responseId);
    return { res: second, attempts: 2, ids, firstFailure: first.reason, times };
  };
  const record = (kind: GraphReviewRound["kind"], level: number, index: number | null, rows: T[], c: Awaited<ReturnType<typeof call>>): GraphReviewRound => {
    const round: GraphReviewRound = {
      kind,
      level,
      index,
      keys: rows.map(keyOf),
      status: c.res.ok ? "ok" : "failed",
      responseId: c.res.responseId,
      responseIds: c.ids,
      attempts: c.attempts,
      pickKey: c.res.ok ? c.res.pickKey : null,
      reason: c.res.ok ? null : c.res.reason,
      firstFailure: c.attempts > 1 ? c.firstFailure : null,
      durationMs: c.times.reduce((sum, t) => sum + t.durationMs, 0),
      attemptTimes: c.times,
    };
    rounds.push(round);
    if (!c.res.ok) lastFailure = c.res;
    return round;
  };
  const coverage = (finalists: number): GraphReviewCoverage => ({
    eligible: input.rows.length,
    reviewed: reviewed.size,
    groups: rounds.filter((r) => r.level === 1 && r.index !== null).length,
    levels: Math.max(0, ...rounds.map((r) => r.level)),
    finalists,
    beyondCap,
    timeLimited,
    rounds,
  });

  let current = pool;
  let level = 1;
  while (current.length > GRAPH_SLOTS_PER_CALL) {
    const groups = dealGroups(current);
    const roundsLeft = roundsFor(current.length);
    const timeoutMs = share(roundsLeft);
    const calls = await Promise.all(groups.map((g) => call(g, timeoutMs, roundsLeft - 1)));
    const winners: T[] = [];
    let soleWinner: { res: KnockoutCall<R>; round: GraphReviewRound } | null = null;
    calls.forEach((c, i) => {
      const round = record("group", level, i + 1, groups[i]!, c);
      if (!c.res.ok) return;
      if (level === 1) for (const row of groups[i]!) reviewed.add(keyOf(row));
      const winner = groups[i]!.find((row) => keyOf(row) === c.res.pickKey);
      if (winner) {
        winners.push(winner);
        soleWinner = { res: c.res, round };
      }
    });
    if (winners.length === 0) return { final: null, lastFailure, finalRows: [], coverage: coverage(0) };
    if (winners.length === 1) {
      // Only one group of this round answered: its answer is the decision; no further call is needed.
      const sole = soleWinner as unknown as { res: KnockoutCall<R>; round: GraphReviewRound };
      sole.round.kind = "final";
      return { final: sole.res, lastFailure, finalRows: groups[sole.round.index! - 1]!, coverage: coverage(0) };
    }
    current = winners;
    level += 1;
  }
  const finalCall = await call(current, share(1), 0);
  record(level === 1 ? "single" : "final", level, null, current, finalCall);
  if (level === 1 && finalCall.res.ok) for (const row of current) reviewed.add(keyOf(row));
  return {
    final: finalCall.res.ok ? finalCall.res : null,
    lastFailure,
    finalRows: current,
    coverage: coverage(level === 1 ? 0 : current.length),
  };
}

/** Per-car line for a car a group round compared that did not reach the final round. */
export const GROUP_ONLY_CAR_NOTE = "Reviewed by the graph; another car beat it in an earlier round, so it did not reach the final.";

/** Per-car line for a card the graph never compared. */
export const NOT_REVIEWED_CAR_NOTE = "Not reviewed by the graph (past the review cap or its group round failed); shown in the search agent's order.";
