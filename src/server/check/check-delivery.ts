import type { Kv } from "@/io/kv";

/**
 * Bump when Check verdict / stop-flag / confidence logic changes so prior
 * month deliveries are not served as current (REPORT_7f0d: pre-#146 cache
 * hid park-outside stop flags).
 * v3: refuse to replay degraded / pre-min-confidence-cap results as current.
 * v4: the current listing is the lowest ask and fair value is the shared VIN-day record (#291); a v3 row
 *     replayed the first feed row and a per-ZIP fair value (live Check run_2385bef4).
 * v5: the current listing is chosen from every current feed row for the VIN, and a saved result / VIN fair value
 *     is reused for 24 hours from its recorded time (not for a UTC calendar day); a v4 row could carry the
 *     single by-VIN row's ask and a fair value from the other side of midnight (live Check 3 Dec).
 * v6: the current listing also reads the model search near the dealer (the feed Find reads) and the VIN-filtered
 *     rows without a limit; a v5 row (live Check 3 Dec, saved 00:42 UTC) kept the by-VIN row's $20,651 for 24 hours.
 *     A saved result is only ever reused under the logic version that wrote it (the version is part of its key).
 * v7: the second check receives its proposed action and the headline names the second review only when it ran; a v6
 *     row (live Check 3 Dec) said "independent second review" over an ignored one.
 * v8: a second check that agrees with a different action than the one reviewed is not used, High confidence needs a
 *     usable second check, and the run keeps the headline's reason; a v7 row showed Skip / High over such a reply.
 * v9: the Needs-inspection confidence cap uses plain wording; a v8 row could still show the old "Lowered from High" sentence.
 */
export const CHECK_DELIVERY_LOGIC_VERSION = 9;

/**
 * True when a cached Check payload is too thin/degraded to replay as current.
 * Missing stop-flag fields or a High confidence next to Needs inspection.
 */
export function isDegradedCheckDeliveryResult(result: Record<string, unknown> | null | undefined): boolean {
  if (!result || typeof result !== "object") return true;
  const confidence = result.confidence;
  const verdict = result.verdict;
  const agent = result.agentVerdict;
  const agentVerdict =
    agent && typeof agent === "object" && !Array.isArray(agent)
      ? (agent as Record<string, unknown>).verdict
      : null;
  const agentConfidence =
    agent && typeof agent === "object" && !Array.isArray(agent)
      ? (agent as Record<string, unknown>).confidence
      : null;
  const label = typeof verdict === "string" ? verdict : typeof agentVerdict === "string" ? agentVerdict : null;
  const conf =
    typeof confidence === "string"
      ? confidence.toLowerCase()
      : typeof agentConfidence === "string"
        ? agentConfidence.toLowerCase()
        : null;
  if (label === "needs_inspection" && conf === "high") return true;
  // Pre-stop-flag caches omitted these keys entirely.
  if (!("openParkIt" in result) && !("openParkOutside" in result) && !("redFlags" in result)) {
    return true;
  }
  return false;
}

export type CheckDeliveryRecord = {
  settledAt: string;
  result: Record<string, unknown>;
  usedFreeCheck: boolean;
  spentCredit: boolean;
  /** Logic version that produced this result (missing on legacy rows). */
  logicVersion?: number;
};

export function checkDeliveryKey(
  userId: string,
  month: string,
  vinKey: string,
  logicVersion: number = CHECK_DELIVERY_LOGIC_VERSION,
): string {
  return `check-delivery:v${logicVersion}:${userId}:${month}:${vinKey}`;
}

/** Pre-versioned key — only used to detect stale cached results for labeling. */
export function legacyCheckDeliveryKey(userId: string, month: string, vinKey: string): string {
  return `check-delivery:${userId}:${month}:${vinKey}`;
}

export async function readCheckDelivery(kv: Kv, key: string): Promise<CheckDeliveryRecord | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CheckDeliveryRecord;
    if (!parsed || typeof parsed.settledAt !== "string" || !parsed.result) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function storeCheckDelivery(kv: Kv, key: string, record: CheckDeliveryRecord): Promise<void> {
  await kv.set(
    key,
    JSON.stringify({
      ...record,
      logicVersion: record.logicVersion ?? CHECK_DELIVERY_LOGIC_VERSION,
    }),
  );
}
