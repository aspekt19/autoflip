import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryKv } from "@/io/kv";
import type { SavedSearch } from "@/domain/radar-watch";
import { journalFromRadarActivity } from "@/domain/radar-activity-journal";
import { emptyPlans, writePlans } from "./plan-book";
import { listAlerts, saveSearches } from "./radar-store";
import { runRadarCycle } from "./radar-cycle";
import type { GraphRunResult } from "@/server/serv/graph";
import { withVpic } from "@/io/vin-identity.test-support";

const GRAPH = "gr_28beee6b8bffe5a9";
const FRESH = "4T1B11HK5KU200001";
const OWNER = "owner-1";

function autodevRow(vin: string, price: number) {
  return {
    vin,
    vehicle: { vin, year: 2019, make: "Toyota", model: "Camry", bodyStyle: "Sedan" },
    retailListing: { price, miles: 68_000, city: "Dallas", state: "TX", zip: "75201", used: true, vdp: `https://dealer.example/${vin}` },
    history: null,
  };
}
const page = {
  data: [
    ...[17_200, 17_600, 18_000, 18_300, 18_800, 19_200].map((p, i) => autodevRow(`4T1B11HK5KU10000${i}`, p)),
    autodevRow(FRESH, 12_900),
  ],
};

const watch: SavedSearch = {
  id: "resale-watch-1",
  ownerId: OWNER,
  name: "Resale: under $15,000 · profit ≥ $1,500",
  mode: "flip",
  criteria: { priceMax: 15_000, zip: "75201", radiusMiles: 50, minProfitUsd: 1_500, criteriaOrigin: "resale" },
  createdAt: "2026-11-28T09:00:00Z",
  enabled: true,
  preset: false,
  lastCheckedAt: null,
};

async function setup() {
  const kv = new MemoryKv();
  await writePlans(kv, OWNER, {
    ...emptyPlans(),
    planId: "radar",
    personal: { status: "active", lookupKey: "autoflip_radar_monthly", searchLimit: 5 },
    flip: { status: "active", lookupKey: "autoflip_radar_monthly", searchLimit: 5 },
  });
  await saveSearches(kv, [watch]);
  // The prompt guard already allowed these criteria (its own tests cover the guard call).
  const guardText = `${watch.name} ${watch.mode} ${watch.criteria.zip} ${watch.criteria.priceMax}`;
  await kv.set(`radar:guard:allow:v1:${createHash("sha256").update(guardText).digest("hex")}`, "allow");
  await kv.set(`telegram:chat:${OWNER}`, "chat-1");
  return kv;
}

describe("Deal Radar cycle: Resale watch", () => {
  it("alerts once with profit and links through the Resale decision path, then never repeats the VIN", async () => {
    const kv = await setup();
    const telegram: string[] = [];
    const graphCalls: string[] = [];
    const fetchImpl: typeof fetch = withVpic(async (url, init) => {
      const u = String(url);
      if (u.startsWith("https://api.telegram.org/")) {
        telegram.push(String(init?.body));
        return new Response("{}", { status: 200 });
      }
      return new Response(JSON.stringify(page), { status: 200 });
    }, page.data.map((row) => row.vehicle));
    const runGraph = (async (args: { instructions: string }) => {
      graphCalls.push(args.instructions);
      return {
        ok: true,
        text: `Pick: ${FRESH}\nAction: buy\nConfidence: medium\nReview: confirmed\nStrong calculated profit.\nEvidence: car:${FRESH}`,
        payload: {},
        meta: { graphId: GRAPH, runId: "graph-run-1", responseId: null, steps: null } as GraphRunResult["meta"],
      };
    }) as never;
    const deps = {
      kv,
      trigger: "cron" as const,
      fetchImpl,
      autodevKey: "test",
      servKey: "test-key",
      origin: "https://lemonless.example",
      env: { SERV_GRAPH_RESALE_DECIDE_ID: GRAPH, TELEGRAM_BOT_TOKEN: "token" },
      runGraph,
    };
    const run = await runRadarCycle({ ...deps, now: new Date("2026-11-28T10:00:00Z") });
    expect(graphCalls).toHaveLength(1);
    const alerts = await listAlerts(kv);
    const alert = alerts.find((a) => a.vin === FRESH)!;
    expect(alert.status).toBe("new");
    expect(alert.resale).toMatchObject({ targetProfitUsd: 1_500, decidedBy: "graph", graphRunId: "graph-run-1", action: "buy" });
    expect(alert.resale!.profitMidUsd).toBeGreaterThanOrEqual(1_500);
    expect(alert.listingUrl).toBe(`https://dealer.example/${FRESH}`);
    expect(run.alertsSent).toBe(1);
    const activity = run.servActivity!.find((r) => r.profile === "resale_graph_decide")!;
    expect(activity).toMatchObject({ decision: "alert", alerted: true, responseId: "graph-run-1" });
    const journal = journalFromRadarActivity(run.servActivity as never, { notes: run.notes, startedAt: run.startedAt, resaleJudgements: run.decisionJournal?.steps.filter((s) => s.decided === "Resale judgement").map((s) => ({ decided: s.decided, why: s.why, actor: s.actor as "code" | "SERV" })) });
    expect(run.decisionJournal?.steps.some((s) => s.kind === "pick" && /resale_graph_decide → alert/.test(s.decided))).toBe(true);
    const judgement = run.decisionJournal?.steps.find((s) => s.decided === "Resale judgement");
    expect(judgement?.kind).toBe("triage");
    expect(judgement?.why).toMatch(/meeting the \$1,500 target/);
    expect(judgement?.why).toMatch(/The review graph was called and picked/);
    // Telegram copy: profit line, dealer listing and the report link.
    expect(telegram).toHaveLength(1);
    const sent = JSON.parse(telegram[0]!) as { text: string };
    expect(sent.text).toMatch(/Profit about \$[\d,]+ \(target \$1,500\)/);
    expect(sent.text).toContain(`Dealer listing: https://dealer.example/${FRESH}`);
    expect(sent.text).toMatch(/Lemonless report: https:\/\/lemonless\.example\/radar#alert-/);

    // Next run: same page, nothing new, no graph call, no second alert.
    const again = await runRadarCycle({ ...deps, now: new Date("2026-11-29T11:00:00Z"), forceAll: true });
    expect(graphCalls).toHaveLength(1);
    expect(again.alertsSent).toBe(0);
    expect((await listAlerts(kv)).filter((a) => a.vin === FRESH)).toHaveLength(1);
    expect(telegram).toHaveLength(1);
  });

  it("no car reaches the target: no graph call, no alert, and the run note says why", async () => {
    const kv = await setup();
    await saveSearches(kv, [{ ...watch, criteria: { ...watch.criteria, minProfitUsd: 6_000 } }]);
    const guardText = `${watch.name} ${watch.mode} ${watch.criteria.zip} ${watch.criteria.priceMax}`;
    await kv.set(`radar:guard:allow:v1:${createHash("sha256").update(guardText).digest("hex")}`, "allow");
    let graphCalls = 0;
    const run = await runRadarCycle({
      kv,
      now: new Date("2026-11-28T10:00:00Z"),
      trigger: "cron",
      fetchImpl: withVpic(async () => new Response(JSON.stringify(page), { status: 200 }), page.data.map((row) => row.vehicle)),
      autodevKey: "test",
      servKey: "test-key",
      origin: "https://lemonless.example",
      env: { SERV_GRAPH_RESALE_DECIDE_ID: GRAPH },
      runGraph: (async () => {
        graphCalls += 1;
        throw new Error("must not be called");
      }) as never,
    });
    expect(graphCalls).toBe(0);
    expect(run.alertsSent).toBe(0);
    expect(run.notes.some((n) => /The review graph was not called because no new car has a calculated profit of at least \$6,000/.test(n))).toBe(true);
    const step = run.decisionJournal?.steps.find((s) => s.decided === "Resale judgement");
    expect(step?.kind).toBe("triage");
    expect(step?.actor).toBe("code");
    expect(step?.why).toMatch(/priced, 0 with unknown profit, 0 meeting the \$6,000 target/);
    expect(run.decisionJournal?.steps.some((s) => s.decided === "Run note" && /calculated profit of at least/.test(s.why))).toBe(false);
    expect((await listAlerts(kv)).length).toBe(0);
  });
});
