/**
 * Live Check run_2385bef4fc0c45859cfe (2026-12-02 ~23:10 Europe/Kirov, VIN 7FARW1H55ME014306) replayed a check
 * saved before #291: ask $20,651 (autonation.com row), fair $22,628 from 13 comps around 30122, header "High" over a
 * body that said "Medium ... Lowered from High". Find minutes later priced the same VIN at $19,453 (shelbyhonda row).
 * A saved check is replayed only on its own UTC day and Check logic version; otherwise facts are refreshed and a
 * vehicle already paid for this month is not charged again. Displayed confidence is the published headline.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryKv } from "@/io/kv";
import { creditBalance, creditGrant } from "@/io/credit-book";
import { readFreeCheckQuota } from "@/io/free-check-quota";

const ACCOUNT = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const VIN = "7FARW1H55ME014306";

const kvHolder: { kv: MemoryKv } = { kv: new MemoryKv() };
const requireChecks = vi.fn();
const runCheckMock = vi.fn();

vi.mock("@/server/session", async () => {
  const creditBook = await import("@/io/credit-book");
  return {
    balanceOf: async () => creditBook.creditBalance(kvHolder.kv, ACCOUNT),
    spendCredit: (id: string, key: string) => creditBook.creditSpend(kvHolder.kv, id, key),
    requireVerifiedAccountForChecks: () => requireChecks(),
  };
});

vi.mock("@/io/kv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/io/kv")>();
  return { ...actual, getKv: () => kvHolder.kv };
});

vi.mock("@/server/deps", () => ({
  runtimeDeps: () => ({
    servKey: undefined,
    servModel: undefined,
    servBaseUrl: undefined,
    autodevKey: undefined,
    autodev: undefined,
  }),
}));

vi.mock("@/server/check/run-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/check/run-check")>();
  return {
    ...actual,
    runCheck: (...args: unknown[]) => runCheckMock(...args),
  };
});

import { POST } from "./route";

function req(body: unknown) {
  return new Request("https://lemonless.test/api/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}


import { CHECK_DELIVERY_LOGIC_VERSION, checkDeliveryKey, storeCheckDelivery } from "@/server/check/check-delivery";
import { freeCheckMonthKey } from "@/domain/free-check-quota";
import { commitFreeCheck, freeCheckSlotsRemaining, reserveFreeCheck } from "@/io/free-check-quota";
import { creditSpend } from "@/io/credit-book";
import { getRunRequest } from "@/server/run-api";

/** Recorded result fields of run_2385bef4 (saved pre-#291 delivery) and of the Find row minutes later. */
function recorded(over: { priceUsd: number; dealer: string; fairValueUsd: number; compCount: number }) {
  return {
    kind: "vin_dossier",
    title: "2021 Honda CR-V EX",
    verdict: "needs_inspection",
    verdictLabel: "Get it inspected first",
    confidence: "Medium",
    confidenceWhy: "The Check decision is Get it inspected first, medium confidence. Lowered from High because a stop-level NHTSA campaign is on file.",
    summary: `Ask $${over.priceUsd.toLocaleString("en-US")} at ${over.dealer}.`,
    badge: null,
    fairValueUsd: over.fairValueUsd,
    priceGap: null,
    compCount: over.compCount,
    compScope: "test",
    redFlags: [],
    questions: [],
    otd: null,
    otdNeedsZip: false,
    walkAwayUsd: null,
    walkAwayLabel: null,
    similarCars: [],
    fields: null,
    provenance: [],
    vin: VIN,
    vinDecode: { year: 2021, make: "HONDA", model: "CR-V", trim: "EX" },
    recalls: [],
    recallsAvailable: true,
    complaintCount: null,
    fuel: null,
    fuelConflict: null,
    safetySummary: null,
    knownIssues: [],
    unknown: [],
    listingsForVin: [{ priceUsd: over.priceUsd, miles: 84005, dealer: over.dealer, vdp: null, city: null, state: "GA" }],
    llmUsed: false,
    sample: false,
    agentVerdict: { verdict: "needs_inspection", confidence: "high", no_serv_step: false, serv_steps: [], unknowns: [] },
  };
}
const SAVED = recorded({ priceUsd: 20_651, dealer: "AutoNation Honda Thornton Road", fairValueUsd: 22_628, compCount: 13 });
const FRESH = recorded({ priceUsd: 19_453, dealer: "Shelby Honda", fairValueUsd: 21_445, compCount: 51 });

async function seedPaidByFreeCheck(settledAt: string, logicVersion = CHECK_DELIVERY_LOGIC_VERSION) {
  const month = freeCheckMonthKey();
  const key = `free-check:check:${ACCOUNT}:${month}:${VIN}`;
  expect((await reserveFreeCheck(kvHolder.kv, ACCOUNT, key)).ok).toBe(true);
  await commitFreeCheck(kvHolder.kv, ACCOUNT, key);
  await storeCheckDelivery(kvHolder.kv, checkDeliveryKey(ACCOUNT, month, VIN, logicVersion), {
    settledAt,
    result: { ...SAVED, openParkIt: false, openParkOutside: false },
    usedFreeCheck: true,
    spentCredit: false,
    logicVersion,
  });
}

describe("/api/check never serves an old day's or old logic's prices as current", () => {
  beforeEach(async () => {
    kvHolder.kv = new MemoryKv();
    requireChecks.mockReset();
    requireChecks.mockResolvedValue({ ok: true, id: ACCOUNT, email: "a@example.com" });
    runCheckMock.mockReset();
    runCheckMock.mockResolvedValue({ ok: true, result: FRESH });
    await creditGrant(kvHolder.kv, ACCOUNT, 2, "init-credit");
  });

  it("a check saved before the logic change (v3 row, today) is refreshed, not charged again", async () => {
    await seedPaidByFreeCheck(new Date().toISOString(), CHECK_DELIVERY_LOGIC_VERSION - 1);
    const usedBefore = (await readFreeCheckQuota(kvHolder.kv, ACCOUNT)).used;
    const response = await POST(req({ kind: "vin", vin: VIN }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(runCheckMock).toHaveBeenCalledOnce();
    expect(body.fromCache).toBeUndefined();
    expect(body.listingsForVin[0].priceUsd).toBe(19_453);
    expect(body.fairValueUsd).toBe(21_445);
    expect(body.spentCredit).toBe(false);
    expect(body.usedFreeCheck).toBe(false);
    expect(body.billingNote).toMatch(/not charged again/);
    expect(await creditBalance(kvHolder.kv, ACCOUNT)).toBe(2);
    expect((await readFreeCheckQuota(kvHolder.kv, ACCOUNT)).used).toBe(usedBefore);
  });

  it("a check saved more than 24 hours ago is refreshed, not replayed, and not charged again", async () => {
    await seedPaidByFreeCheck(new Date(Date.now() - 26 * 3600_000).toISOString());
    const response = await POST(req({ kind: "vin", vin: VIN }));
    const body = await response.json();
    expect(runCheckMock).toHaveBeenCalledOnce();
    expect(body.listingsForVin[0].priceUsd).toBe(19_453);
    expect(body.spentCredit).toBe(false);
    expect(await creditBalance(kvHolder.kv, ACCOUNT)).toBe(2);
  });

  it("a repeat six minutes later across UTC midnight replays the saved check, labelled with its real time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-03T00:03:39Z"));
      await seedPaidByFreeCheck("2026-12-02T23:57:51.000Z");
      const response = await POST(req({ kind: "vin", vin: VIN }));
      const body = await response.json();
      expect(runCheckMock).not.toHaveBeenCalled();
      expect(body.fromCache).toBe(true);
      expect(body.billingNote).toContain("Saved check from 2026-12-02 23:57 UTC");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a saved check from a minute in the future is not replayed", async () => {
    await seedPaidByFreeCheck(new Date(Date.now() + 3600_000).toISOString());
    await POST(req({ kind: "vin", vin: VIN }));
    expect(runCheckMock).toHaveBeenCalledOnce();
  });

  it("a saved check inside the 24-hour window is replayed and labelled with its time", async () => {
    const at = new Date().toISOString();
    await seedPaidByFreeCheck(at);
    const response = await POST(req({ kind: "vin", vin: VIN }));
    const body = await response.json();
    expect(runCheckMock).not.toHaveBeenCalled();
    expect(body.fromCache).toBe(true);
    expect(body.billingNote).toContain(`Saved check from ${at.slice(0, 16).replace("T", " ")} UTC`);
    expect(body.billingNote).toMatch(/price, listing and fair value are as of then/);
  });

  it("a credit-paid vehicle refreshed on a later day takes no free slot and no credit", async () => {
    const month = freeCheckMonthKey();
    await creditSpend(kvHolder.kv, ACCOUNT, `check:${ACCOUNT}:${month}:${VIN}:2021 Honda CR-V EX`);
    const credits = await creditBalance(kvHolder.kv, ACCOUNT);
    const response = await POST(req({ kind: "vin", vin: VIN }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.usedFreeCheck).toBe(false);
    expect(body.spentCredit).toBe(false);
    expect(await creditBalance(kvHolder.kv, ACCOUNT)).toBe(credits);
    expect((await readFreeCheckQuota(kvHolder.kv, ACCOUNT)).used).toBe(0);
  });

  it("the run record shows the published headline confidence, not the graph's pre-cap one", async () => {
    const response = await POST(req({ kind: "vin", vin: VIN }));
    const body = await response.json();
    expect(typeof body.runId).toBe("string");
    const run = await getRunRequest(kvHolder.kv, body.runId, null);
    expect((run.body as { run: { confidence: string } }).run.confidence).toBe("Medium");
  });

  describe("an account with no free checks and no credits", () => {
    async function useAllFreeChecks(vins: string[]) {
      const month = freeCheckMonthKey();
      for (const v of vins) {
        const key = `free-check:check:${ACCOUNT}:${month}:${v}`;
        expect((await reserveFreeCheck(kvHolder.kv, ACCOUNT, key)).ok).toBe(true);
        await commitFreeCheck(kvHolder.kv, ACCOUNT, key);
      }
    }

    it("still refreshes a vehicle whose free check it already used, with no charge", async () => {
      kvHolder.kv = new MemoryKv();
      await useAllFreeChecks([VIN]);
      let n = 0;
      while ((await freeCheckSlotsRemainingForTest()) > 0) await useAllFreeChecks([`1HGCM82633A0000${String(n++).padStart(2, "0")}`]);
      const response = await POST(req({ kind: "vin", vin: VIN }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(runCheckMock).toHaveBeenCalledTimes(1);
      expect(body.usedFreeCheck).toBe(false);
      expect(body.spentCredit).toBe(false);
    });

    it("still refuses a vehicle it has not paid for", async () => {
      kvHolder.kv = new MemoryKv();
      let n = 0;
      while ((await freeCheckSlotsRemainingForTest()) > 0) await useAllFreeChecks([`1HGCM82633A0000${String(n++).padStart(2, "0")}`]);
      const response = await POST(req({ kind: "vin", vin: VIN }));
      expect(response.status).toBe(403);
      expect(runCheckMock).not.toHaveBeenCalled();
    });
  });
});

async function freeCheckSlotsRemainingForTest(): Promise<number> {
  return (await freeCheckSlotsRemaining(kvHolder.kv, ACCOUNT)).remaining;
}
