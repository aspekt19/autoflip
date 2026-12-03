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

/** What the graph itself wrote in one round: its reason for the round's choice and its own ranking lines (stored as written). */
export type GraphRoundWritten = {
  why: string | null;
  ranking: Array<{ key: string; rank: number; reason: string | null }> | null;
};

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
  /** The graph's own written reason and ranking for this round (null when the round failed or it wrote none). */
  written?: GraphRoundWritten | null;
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
  /** Cars sent to the review (the pool before any round), when known. */
  sent?: number;
  /** Cars set aside between rounds because a late fact broke a hard limit; named with the fact and its source. */
  setAside?: Array<{ key: string; reason: string; car?: string | null; fact?: string | null; source?: string | null; stage?: SetAsideStage }>;
  /** Requests the review used. */
  hops?: number;
  /** Set when a screening call chose the cars from this many eligible ones (`eligible` is then the shortlist). */
  shortlistOf?: number;
  /** With `shortlistOf`: how many cars the screening shortlisted. `eligible` is the part of it the review graph was given. */
  shortlisted?: number;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ORDINAL = ["", "first", "second", "third", "fourth"];
const roundName = (level: number) => `${ORDINAL[level] ?? `round-${level}`}-round`;

function roundLabel(r: GraphReviewRound): string {
  if (r.kind !== "group") return "The final round";
  return r.level === 1 ? `Group ${r.index}` : `${roundName(r.level)[0]!.toUpperCase()}${roundName(r.level).slice(1)} group ${r.index}`;
}

/** The headline the page and the trail show: "The review graph reviewed N of M eligible cars…". */
/**
 * When a car with a late hard-limit fact left: right after the screening shortlist (its seller page was read before
 * the first graph round) or between graph rounds. One wording for every place that says it (live Flip 17).
 */
export type SetAsideStage = "after_shortlist" | "between_rounds";
export function setAsideWhen(stage: SetAsideStage | null | undefined): string {
  return stage === "after_shortlist" ? "after the shortlist, before the review graph's rounds" : "between rounds";
}

export function graphReviewNote(c: GraphReviewCoverage): string {
  const head = c.shortlistOf != null
    ? `The review graph reviewed ${c.reviewed} of the ${plural(c.shortlisted ?? c.eligible, "shortlisted car")}`
    : `The review graph reviewed ${c.reviewed} of ${plural(c.eligible, "eligible car")}`;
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
    parts.push(`${head}: not enough time was left in this request for group rounds, so only the first ${c.sent ?? c.reviewed} in the search agent's order were sent to one round.`);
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
  const allSetAside = c.setAside ?? [];
  for (const stage of ["after_shortlist", "between_rounds"] as const) {
    const setAside = allSetAside.filter((s) => (s.stage ?? "between_rounds") === stage);
    if (!setAside.length) continue;
    const reasons = [...new Set(setAside.map((s) => s.reason))].slice(0, 3).join("; ");
    // Name each car and the exact fact when recorded (live Flip 13: the HR-V was never named).
    const named = setAside
      .filter((s) => s.car)
      .slice(0, 5)
      .map((s) => `the ${s.car}${s.fact ? ` (${s.fact.replace(/[.]$/, "")}${s.source ? `, source: ${s.source}` : ""})` : ` (${s.reason})`}`);
    const when = setAsideWhen(stage);
    // A figure code computed (profit under the target, or not above zero) is not a "late" fact: say what it is.
    const computed = setAside.every((s) => s.source === "computed profit range");
    const cause = computed ? "their computed profit breaks a hard limit" : "a fact learned late breaks a hard limit";
    parts.push(
      named.length === setAside.length
        ? `${plural(setAside.length, "car was", "cars were")} set aside ${when} because ${cause}: ${named.join("; ")}.`
        : `${plural(setAside.length, "car was", "cars were")} set aside ${when} because ${cause} (${reasons}).`,
    );
  }
  if ((c.hops ?? 1) > 1) parts.push(`The review ran over ${c.hops} requests so that every round got its full time.`);
  if (c.beyondCap > 0 && !(c.timeLimited && !levels.length)) {
    const reviewedCap = c.eligible - c.beyondCap;
    parts.push(
      c.timeLimited
        ? `${plural(c.beyondCap, "car was", "cars were")} past the ${reviewedCap} cars this request had time to review in ${plural(roundsFor(reviewedCap), "round")} and ${c.beyondCap === 1 ? "is" : "are"} not reviewed; they follow the search agent's order.`
        : `${plural(c.beyondCap, "car was", "cars were")} past the cap of ${c.eligible - c.beyondCap} reviewed cars per search and ${c.beyondCap === 1 ? "is" : "are"} not reviewed; they follow the search agent's order.`,
    );
  }
  return parts.join(" ");
}

/** One progress line while a review continues on the next request. */
export function graphReviewProgressNote(p: KnockoutProgress): string {
  const doneAtLevel = p.outcomes.filter((o) => o?.done).length;
  const total = p.groups.length;
  const stage =
    p.entrants.length <= GRAPH_SLOTS_PER_CALL
      ? "the final round is next"
      : `${roundName(p.level)} groups: ${doneAtLevel} of ${total} done`;
  return `The review graph is comparing all ${p.pooled.length} eligible cars in rounds of up to ${GRAPH_SLOTS_PER_CALL}; ${stage}. Continuing…`;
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
  /** What the graph wrote in this call, kept on the round. */
  written?: GraphRoundWritten | null;
};

export type KnockoutAttempt = { timeoutMs: number; durationMs: number };

/**
 * Where a review spread over several requests stands, so the next request continues it. Only keys, round records
 * and outcomes: the rows themselves are rebuilt by the caller each request (same cars, same order).
 */
export type KnockoutProgress = {
  v: 1;
  /** Eligible cars when the review started. */
  eligible: number;
  /** The cars the review covers, in the order they were dealt. */
  pooled: string[];
  beyondCap: number;
  timeLimited: boolean;
  level: number;
  /** Cars entering this level. */
  entrants: string[];
  /** This level's groups (one group when five or fewer cars are left: the final). */
  groups: string[][];
  /** By group index: finished (with its winner, null when it failed), or waiting for its retry on the next request. */
  outcomes: Array<{ done: boolean; winner: string | null; carry?: { firstFailure: string | null; ids: string[]; times: KnockoutAttempt[] } } | null>;
  /** True once this level's entrants were prepared (seller pages read, late hard-limit checks). */
  prepared: boolean;
  rounds: GraphReviewRound[];
  reviewed: string[];
  /** Cars set aside between rounds (a late fact broke a hard limit), with the reason. */
  setAside: Array<{ key: string; reason: string }>;
  /** Requests the review has used so far. */
  hops: number;
};

export type KnockoutOutcome<T, R> = {
  /** The deciding call (the final, or the only group that returned a winner); null when no round could decide. */
  final: KnockoutCall<R> | null;
  /** The last call made when no round could decide (for its response id and raw answer). */
  lastFailure: KnockoutCall<R> | null;
  finalRows: T[];
  coverage: GraphReviewCoverage;
  /** Set when the review continues on the next request (only when `pausable` was given). */
  pending: KnockoutProgress | null;
};

/** Most cars the review covers when it may continue over several requests: four rounds of five-car calls. */
export const GRAPH_REVIEW_MAX_CARS_ACROSS_REQUESTS = GRAPH_SLOTS_PER_CALL ** 4;

/** Graph calls a full review of `n` cars makes (every group of every round plus the final), no retries. */
export function graphCallsFor(n: number): number {
  let calls = 0;
  let left = n;
  while (left > GRAPH_SLOTS_PER_CALL) {
    const groups = Math.ceil(left / GRAPH_SLOTS_PER_CALL);
    calls += groups;
    left = groups;
  }
  return calls + (left > 0 ? 1 : 0);
}

/**
 * Run the knockout. `runRound` is one graph call on at most five rows; it applies every check on the answer and
 * reports a rejected or failed answer as `ok: false`. Times are in ms.
 *
 * Without `pausable` the whole review runs in this request: every round gets an equal share of the time left, and
 * when that cannot give each round its minimum, fewer cars are reviewed (the note says so).
 *
 * With `pausable` the review has its own budget across requests: a call starts only when its full time fits in this
 * request, at most `concurrency` calls run at once, and whatever does not fit is returned as `pending` for the next
 * request (`resume`). No car is dropped for lack of time.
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
  pausable?: { concurrency: number; prepareMs?: number } | null;
  resume?: KnockoutProgress | null;
  /**
   * Called once for the cars entering every round after the first, and for the final: read what matters only for
   * the cars still in the running (seller pages), then set aside any car a late fact now rules out.
   */
  prepareEntrants?: (rows: T[]) => Promise<{ kept: T[]; setAside: Array<{ key: string; reason: string }> }>;
}): Promise<KnockoutOutcome<T, R>> {
  const { keyOf, minRoundMs, maxRoundMs, safetyMs } = input;
  const pausable = input.reviewAll && input.pausable ? input.pausable : null;
  const share = (roundsLeft: number) => Math.min(maxRoundMs, Math.floor((input.timeLeftMs() - safetyMs) / roundsLeft));
  const byKey = new Map(input.rows.map((row) => [keyOf(row), row] as const));
  const groupsFor = (keys: string[]) => (keys.length <= GRAPH_SLOTS_PER_CALL ? (keys.length ? [[...keys]] : []) : dealGroups(keys));

  let st: KnockoutProgress;
  if (input.resume) {
    st = JSON.parse(JSON.stringify(input.resume)) as KnockoutProgress;
    st.hops += 1;
  } else {
    // How many cars the review covers. In one request: the most that fit in rounds that each get their minimum.
    let cap = input.reviewAll
      ? Math.min(input.rows.length, input.maxCars ?? (pausable ? GRAPH_REVIEW_MAX_CARS_ACROSS_REQUESTS : GRAPH_REVIEW_MAX_CARS))
      : GRAPH_SLOTS_PER_CALL;
    const wanted = cap;
    if (!pausable) while (cap > GRAPH_SLOTS_PER_CALL && share(roundsFor(cap)) < minRoundMs) cap = GRAPH_SLOTS_PER_CALL ** (roundsFor(cap) - 1);
    const pooled = input.rows.slice(0, cap).map(keyOf);
    st = {
      v: 1,
      eligible: input.rows.length,
      pooled,
      beyondCap: input.reviewAll ? input.rows.length - pooled.length : 0,
      timeLimited: input.reviewAll && cap < wanted,
      level: 1,
      entrants: pooled,
      groups: groupsFor(pooled),
      outcomes: [],
      prepared: false,
      rounds: [],
      reviewed: [],
      setAside: [],
      hops: 1,
    };
  }
  // A car that is no longer eligible in this request (its facts changed) leaves the review, said so.
  const rowsOf = (keys: string[]) =>
    keys.flatMap((key) => {
      const row = byKey.get(key);
      if (row) return [row];
      if (!st.setAside.some((s) => s.key === key)) st.setAside.push({ key, reason: "it no longer passed the hard limits" });
      return [];
    });

  const now = input.now ?? Date.now;
  let lastFailure: KnockoutCall<R> | null = null;
  const thisRequest = new Map<number, KnockoutCall<R>>();
  const isLast = () => st.entrants.length <= GRAPH_SLOTS_PER_CALL;
  const coverage = (finalists: number): GraphReviewCoverage => ({
    eligible: st.eligible,
    reviewed: st.reviewed.length,
    groups: st.rounds.filter((r) => r.level === 1 && r.index !== null).length,
    levels: Math.max(0, ...st.rounds.map((r) => r.level)),
    finalists,
    beyondCap: st.beyondCap,
    timeLimited: st.timeLimited,
    rounds: st.rounds,
    sent: st.pooled.length,
    setAside: st.setAside,
    hops: st.hops,
  });
  const done = (final: KnockoutCall<R> | null, finalRows: T[], finalists: number): KnockoutOutcome<T, R> => ({
    final,
    lastFailure,
    finalRows,
    coverage: coverage(finalists),
    pending: null,
  });
  const pause = (): KnockoutOutcome<T, R> => ({ final: null, lastFailure: null, finalRows: [], coverage: coverage(0), pending: st });

  const runGroup = async (i: number, timeoutMs: number, laterRounds: number) => {
    const keys = st.groups[i]!;
    const rows = rowsOf(keys);
    const last = isLast();
    const carry = st.outcomes[i]?.carry ?? null;
    const times: KnockoutAttempt[] = carry ? [...carry.times] : [];
    const ids: string[] = carry ? [...carry.ids] : [];
    const attempt = async (ms: number) => {
      const started = now();
      const res = await input.runRound(rows, ms);
      times.push({ timeoutMs: ms, durationMs: Math.max(0, now() - started) });
      if (res.responseId) ids.push(res.responseId);
      return res;
    };
    let res = await attempt(timeoutMs);
    let attempts = carry ? 2 : 1;
    let firstFailure = carry?.firstFailure ?? null;
    if (!res.ok && res.retryable && !carry) {
      const retryMs = pausable
        ? Math.min(maxRoundMs, input.timeLeftMs() - safetyMs)
        : Math.min(maxRoundMs, input.timeLeftMs() - safetyMs - laterRounds * minRoundMs);
      // Pausable: a retry gets the same full time as any call, or waits for the next request.
      if (pausable ? retryMs >= maxRoundMs : retryMs >= minRoundMs) {
        firstFailure = res.reason;
        res = await attempt(retryMs);
        attempts = 2;
      } else if (pausable) {
        // The retry gets its full time on the next request.
        st.outcomes[i] = { done: false, winner: null, carry: { firstFailure: res.reason, ids, times } };
        return;
      }
    }
    const round: GraphReviewRound = {
      kind: last ? (st.level === 1 ? "single" : "final") : "group",
      level: st.level,
      index: last ? null : i + 1,
      keys: [...keys],
      status: res.ok ? "ok" : "failed",
      responseId: res.responseId,
      responseIds: ids,
      attempts,
      pickKey: res.ok ? res.pickKey : null,
      reason: res.ok ? null : res.reason,
      firstFailure: attempts > 1 ? firstFailure : null,
      durationMs: times.reduce((sum, t) => sum + t.durationMs, 0),
      attemptTimes: times,
      written: res.ok ? (res.written ?? null) : null,
    };
    st.rounds.push(round);
    thisRequest.set(i, res);
    if (!res.ok) lastFailure = res;
    if (res.ok && st.level === 1) for (const key of keys) if (!st.reviewed.includes(key)) st.reviewed.push(key);
    const winner = res.ok && keys.includes(res.pickKey ?? "") ? res.pickKey : null;
    st.outcomes[i] = { done: true, winner };
  };

  for (;;) {
    if (input.prepareEntrants && !st.prepared && (st.level > 1 || isLast()) && st.entrants.length > 0) {
      if (pausable && input.timeLeftMs() - safetyMs < (pausable.prepareMs ?? 0) + maxRoundMs) return pause();
      const { kept, setAside } = await input.prepareEntrants(rowsOf(st.entrants));
      for (const s of setAside) if (!st.setAside.some((x) => x.key === s.key)) st.setAside.push(s);
      st.entrants = kept.map(keyOf);
      st.groups = groupsFor(st.entrants);
      st.outcomes = [];
      st.prepared = true;
    }
    if (st.entrants.length === 0) return done(null, [], 0);
    const last = isLast();
    const todo = st.groups.map((_, i) => i).filter((i) => !st.outcomes[i]?.done);
    if (pausable) {
      const queue = [...todo];
      const worker = async () => {
        while (queue.length) {
          // Every call starts with its full time (the graph's own limit) or waits for the next request.
          if (input.timeLeftMs() - safetyMs < maxRoundMs) return;
          await runGroup(queue.shift()!, maxRoundMs, 0);
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(pausable.concurrency, queue.length)) }, worker));
      if (st.groups.some((_, i) => !st.outcomes[i]?.done)) return pause();
    } else {
      const roundsLeft = roundsFor(st.entrants.length);
      const timeoutMs = share(roundsLeft);
      await Promise.all(todo.map((i) => runGroup(i, timeoutMs, roundsLeft - 1)));
    }
    if (last) {
      const res = thisRequest.get(0) ?? null;
      return done(res && res.ok ? res : null, rowsOf(st.entrants), st.level === 1 ? 0 : st.entrants.length);
    }
    const winners = st.outcomes.flatMap((o) => (o?.winner ? [o.winner] : []));
    if (winners.length === 0) return done(null, [], 0);
    if (winners.length === 1) {
      const i = st.outcomes.findIndex((o) => o?.winner === winners[0]);
      const sole = thisRequest.get(i);
      if (sole) {
        // Only one group of this round answered: its answer is the decision; no further call is needed.
        const round = [...st.rounds].reverse().find((r) => r.level === st.level && r.index === i + 1);
        if (round) round.kind = "final";
        return done(sole, rowsOf(st.groups[i]!), 0);
      }
      // That group answered on an earlier request: its winner goes on alone to a final call in this one.
    }
    st.level += 1;
    st.entrants = winners;
    st.groups = groupsFor(winners);
    st.outcomes = [];
    st.prepared = false;
  }
}

/** Per-car line for a car a group round compared that did not reach the final round. */
export const GROUP_ONLY_CAR_NOTE = "Reviewed by the graph; another car beat it in an earlier round, so it did not reach the final.";

/** Per-car line for a card the graph never compared. */
export const NOT_REVIEWED_CAR_NOTE = "Not reviewed by the graph (past the review cap or its group round failed); shown in the search agent's order.";
