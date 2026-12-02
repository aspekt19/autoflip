/**
 * Durable monthly free vehicle-check quota (server atomic).
 *
 * Lifecycle per genuine completed check:
 * - reserve → hold a slot under the monthly cap (idempotent by key)
 * - commit  → count the check (only after a successful completed deliverable)
 * - release → drop a reservation on technical failure (no double-charge / no burn)
 *
 * Cookie clears cannot mint a new allotment: keys are Auth.js account ids only.
 * Concurrent reserves never exceed the monthly limit.
 */

import { randomUUID } from "node:crypto";
import {
  FREE_VEHICLE_CHECKS_PER_MONTH,
  freeCheckMonthKey,
  freeCheckQuotaView,
  type FreeCheckQuotaView,
} from "@/domain/free-check-quota";
import type { Kv } from "./kv";

type Reservation = {
  status: "reserved" | "committed";
  at: string;
};

/** Agent Check has a 5-minute execution ceiling; stale holds are safe to reclaim after 6 minutes. */
const RESERVATION_TTL_MS = 6 * 60_000;

function isLiveReservation(event: Reservation, now: Date): boolean {
  if (event.status !== "reserved") return true;
  const createdAt = Date.parse(event.at);
  return Number.isFinite(createdAt) && now.getTime() - createdAt <= RESERVATION_TTL_MS;
}

function pruneExpiredReservations(record: MonthRecord, now: Date): boolean {
  let changed = false;
  for (const [key, event] of Object.entries(record.events)) {
    if (event.status === "reserved" && !isLiveReservation(event, now)) {
      delete record.events[key];
      changed = true;
    }
  }
  return changed;
}

type MonthRecord = {
  month: string;
  /** Completed checks this UTC month. */
  used: number;
  /** idempotencyKey → reservation / commit */
  events: Record<string, Reservation>;
};

function recordKey(userId: string, month: string): string {
  return `free-check:quota:${userId}:${month}`;
}

function lockKey(userId: string, month: string): string {
  return `free-check:lock:${userId}:${month}`;
}

function empty(month: string): MonthRecord {
  return { month, used: 0, events: {} };
}

async function read(kv: Kv, userId: string, month: string): Promise<MonthRecord> {
  const raw = await kv.get(recordKey(userId, month));
  if (!raw) return empty(month);
  try {
    const parsed = JSON.parse(raw) as MonthRecord;
    return {
      month,
      used: typeof parsed.used === "number" && Number.isInteger(parsed.used) && parsed.used >= 0 ? parsed.used : 0,
      events: parsed.events && typeof parsed.events === "object" ? parsed.events : {},
    };
  } catch {
    return empty(month);
  }
}

async function write(kv: Kv, userId: string, record: MonthRecord): Promise<void> {
  await kv.set(recordKey(userId, record.month), JSON.stringify(record));
}

async function withUserMonthLock<T>(
  kv: Kv,
  userId: string,
  month: string,
  run: () => Promise<T>,
): Promise<T | null> {
  const lock = lockKey(userId, month);
  const lockToken = randomUUID();
  let held = false;
  for (let attempt = 0; attempt < 12 && !held; attempt += 1) {
    // The lease exceeds the bounded Upstash calls; compare-and-swap prevents stale release.
    held = await kv.setNx(lock, lockToken, { ttlMs: 30_000 });
    if (!held) await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
  }
  if (!held) return null;
  try {
    return await run();
  } finally {
    await kv.compareAndSwap(lock, lockToken, null).catch(() => false);
  }
}

function reservedOrCommittedCount(record: MonthRecord, now: Date): number {
  let reserved = 0;
  for (const event of Object.values(record.events)) {
    if (event.status === "reserved" && isLiveReservation(event, now)) reserved += 1;
  }
  return record.used + reserved;
}

export type FreeCheckReserveResult =
  | { ok: true; kind: "free"; replay: boolean; view: FreeCheckQuotaView }
  | {
      ok: false;
      reason: "exhausted" | "lock_busy" | "already_completed";
      view: FreeCheckQuotaView;
    };

/**
 * Reserve one free monthly check slot for a verified account.
 *
 * Idempotent while `reserved` (retry after technical failure).
 * Once `committed`, the same key returns `already_completed` so a second
 * mode/analysis for the same VIN does not burn another free slot and falls
 * through to paid credits (genuine fresh-check cost).
 */
export async function reserveFreeCheck(
  kv: Kv,
  userId: string,
  idempotencyKey: string,
  now = new Date(),
): Promise<FreeCheckReserveResult> {
  const month = freeCheckMonthKey(now);
  const result = await withUserMonthLock(kv, userId, month, async () => {
    const record = await read(kv, userId, month);
    if (pruneExpiredReservations(record, now)) await write(kv, userId, record);
    const existing = record.events[idempotencyKey];
    if (existing?.status === "committed") {
      return {
        ok: false as const,
        reason: "already_completed" as const,
        view: freeCheckQuotaView(record.used, now),
      };
    }
    if (existing?.status === "reserved") {
      return {
        ok: true as const,
        kind: "free" as const,
        replay: true,
        view: freeCheckQuotaView(record.used, now),
      };
    }
    if (reservedOrCommittedCount(record, now) >= FREE_VEHICLE_CHECKS_PER_MONTH) {
      return {
        ok: false as const,
        reason: "exhausted" as const,
        view: freeCheckQuotaView(record.used, now),
      };
    }
    record.events[idempotencyKey] = { status: "reserved", at: now.toISOString() };
    await write(kv, userId, record);
    return {
      ok: true as const,
      kind: "free" as const,
      replay: false,
      view: freeCheckQuotaView(record.used, now),
    };
  });
  if (!result) {
    const record = await read(kv, userId, month);
    return { ok: false, reason: "lock_busy", view: freeCheckQuotaView(record.used, now) };
  }
  return result;
}

export async function commitFreeCheck(
  kv: Kv,
  userId: string,
  idempotencyKey: string,
  now = new Date(),
): Promise<{ ok: boolean; view: FreeCheckQuotaView }> {
  const month = freeCheckMonthKey(now);
  const result = await withUserMonthLock(kv, userId, month, async () => {
    const record = await read(kv, userId, month);
    const existing = record.events[idempotencyKey];
    if (!existing) {
      return { ok: false, view: freeCheckQuotaView(record.used, now) };
    }
    if (existing.status === "reserved" && !isLiveReservation(existing, now)) {
      delete record.events[idempotencyKey];
      await write(kv, userId, record);
      return { ok: false, view: freeCheckQuotaView(record.used, now) };
    }
    if (existing.status === "committed") {
      return { ok: true, view: freeCheckQuotaView(record.used, now) };
    }
    record.events[idempotencyKey] = { status: "committed", at: now.toISOString() };
    record.used += 1;
    await write(kv, userId, record);
    return { ok: true, view: freeCheckQuotaView(record.used, now) };
  });
  if (!result) {
    const record = await read(kv, userId, month);
    return { ok: false, view: freeCheckQuotaView(record.used, now) };
  }
  return result;
}

/**
 * Drop a reservation after technical failure so the slot is not burned.
 * Committed events are never undone (prevents free re-check after success).
 */
export async function releaseFreeCheck(
  kv: Kv,
  userId: string,
  idempotencyKey: string,
  now = new Date(),
): Promise<{ ok: boolean; released: boolean; view: FreeCheckQuotaView }> {
  const month = freeCheckMonthKey(now);
  const result = await withUserMonthLock(kv, userId, month, async () => {
    const record = await read(kv, userId, month);
    const existing = record.events[idempotencyKey];
    if (!existing) {
      return { ok: true, released: false, view: freeCheckQuotaView(record.used, now) };
    }
    if (existing.status === "committed") {
      return { ok: true, released: false, view: freeCheckQuotaView(record.used, now) };
    }
    delete record.events[idempotencyKey];
    await write(kv, userId, record);
    return { ok: true, released: true, view: freeCheckQuotaView(record.used, now) };
  });
  if (!result) {
    const record = await read(kv, userId, month);
    return { ok: false, released: false, view: freeCheckQuotaView(record.used, now) };
  }
  return result;
}

/**
 * Roll back a check that failed before its result was returned.
 * Unlike releaseFreeCheck, this may undo a committed event because the caller
 * invokes it only from the failed-delivery path while holding its idempotency lock.
 */
export async function rollbackFreeCheck(
  kv: Kv,
  userId: string,
  idempotencyKey: string,
  now = new Date(),
): Promise<{ ok: boolean; rolledBack: boolean; view: FreeCheckQuotaView }> {
  const month = freeCheckMonthKey(now);
  const result = await withUserMonthLock(kv, userId, month, async () => {
    const record = await read(kv, userId, month);
    const existing = record.events[idempotencyKey];
    if (!existing) {
      return { ok: true, rolledBack: false, view: freeCheckQuotaView(record.used, now) };
    }
    if (existing.status === "committed") record.used = Math.max(0, record.used - 1);
    delete record.events[idempotencyKey];
    await write(kv, userId, record);
    return { ok: true, rolledBack: true, view: freeCheckQuotaView(record.used, now) };
  });
  if (!result) {
    const record = await read(kv, userId, month);
    return { ok: false, rolledBack: false, view: freeCheckQuotaView(record.used, now) };
  }
  return result;
}

export async function readFreeCheckQuota(
  kv: Kv,
  userId: string,
  now = new Date(),
): Promise<FreeCheckQuotaView> {
  const month = freeCheckMonthKey(now);
  const record = await read(kv, userId, month);
  return freeCheckQuotaView(record.used, now);
}

/** Slots still open, counting in-flight reservations as well as completed checks. */
export async function freeCheckSlotsRemaining(
  kv: Kv,
  userId: string,
  now = new Date(),
): Promise<{ remaining: number; view: FreeCheckQuotaView }> {
  const month = freeCheckMonthKey(now);
  const record = await read(kv, userId, month);
  const held = reservedOrCommittedCount(record, now);
  // One source of truth: view.remaining matches gate remaining (held = used + reserved).
  const remaining = Math.max(0, FREE_VEHICLE_CHECKS_PER_MONTH - held);
  const view = freeCheckQuotaView(held, now);
  return { remaining, view: { ...view, used: record.used, remaining } };
}

/** True when this key already holds a committed free check this month (read only, takes no slot). */
export async function freeCheckCommitted(
  kv: Kv,
  userId: string,
  idempotencyKey: string,
  now = new Date(),
): Promise<boolean> {
  const record = await read(kv, userId, freeCheckMonthKey(now));
  return record.events[idempotencyKey]?.status === "committed";
}
