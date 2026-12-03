import { checkCreditsNeedMessage, freeCheckMonthKey } from "@/domain/free-check-quota";
import { isValidVin } from "@/domain/vin";
import { recordedAtLabel, withinReuseWindow } from "@/domain/vin-day-valuation";
import { buyerFacingFailure } from "@/domain/buyer-facing-error";
import { creditEventSeen } from "@/io/credit-book";
import { commitFreeCheck, freeCheckCommitted, freeCheckSlotsRemaining, releaseFreeCheck, reserveFreeCheck } from "@/io/free-check-quota";
import { getKv, type Kv } from "@/io/kv";
import { listingFromCar, proofsFromRecords, syncRunSafely } from "@/server/run-sync";
import { sealDeliveredRunSafely } from "@/server/seal-decision-audit";
import type { AgentVerdict } from "@/domain/agent-verdict-schema";
import type { DecisionProofRecord } from "@/domain/decision-proof-view";
import type { SourceId } from "@/domain/buyer-copy-table";
import {
  CHECK_DELIVERY_LOGIC_VERSION,
  checkDeliveryKey,
  isDegradedCheckDeliveryResult,
  type CheckDeliveryRecord,
  legacyCheckDeliveryKey,
  readCheckDelivery,
  storeCheckDelivery,
} from "@/server/check/check-delivery";
import {
  checkResultIsCacheable,
  hasDeliveredServVerdict,
  runCheck,
  type CheckRunInput,
} from "@/server/check/run-check";
import { runtimeDeps } from "@/server/deps";
import { withRunUsage } from "@/io/run-usage-ledger";
import { balanceOf, requireVerifiedAccountForChecks, spendCredit } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * A saved check is replayed for 24 hours from the time it was settled (the same window as the shared VIN fair
 * value), labelled with that time. A calendar-day rule flipped the verdict for a repeat a few minutes after UTC
 * midnight (live Check 3 Dec). Older than the window, its price, listing and fair value are not current, so the
 * check runs again.
 */
function isReplayableCheckDelivery(prior: CheckDeliveryRecord, now = new Date()): boolean {
  if (isDegradedCheckDeliveryResult(prior.result)) return false;
  return withinReuseWindow(prior.settledAt, now);
}

function savedCheckNote(prior: CheckDeliveryRecord): string {
  const when = recordedAtLabel(prior.settledAt);
  const charge = prior.spentCredit
    ? "no additional credit spent"
    : prior.usedFreeCheck
      ? "the free check for this vehicle this month was already used"
      : "no charge";
  return `Saved check from ${when}: the price, listing and fair value are as of then; ${charge}.`;
}
export const maxDuration = 300;

function vinKeyForInput(input: CheckRunInput, resultVin: string | null): string {
  if (resultVin && isValidVin(resultVin)) return resultVin;
  if (input.kind === "vin" && isValidVin(input.vin)) return input.vin;
  const seed = input.kind === "link" ? input.url : input.kind === "vin" ? input.vin : "paste";
  return `novin:${Buffer.from(seed).toString("base64url").slice(0, 24)}`;
}

/**
 * The VIN was settled this month: its free check is committed, or a delivery from any Check logic version was
 * saved for it (written only after a free check or a credit settled it).
 */
async function vinSettledThisMonth(kv: Kv, userId: string, month: string, vin: string): Promise<boolean> {
  if (await freeCheckCommitted(kv, userId, `free-check:check:${userId}:${month}:${vin}`)) return true;
  const keys = [legacyCheckDeliveryKey(userId, month, vin)];
  for (let v = 1; v <= CHECK_DELIVERY_LOGIC_VERSION; v += 1) keys.push(checkDeliveryKey(userId, month, vin, v));
  for (const key of keys) if (await readCheckDelivery(kv, key)) return true;
  return false;
}

async function rememberVinCheck(input: {
  ownerId: string;
  runId: string | null;
  vin: string;
  spentCredit: boolean;
  result: Record<string, unknown>;
}): Promise<string | null> {
  const decoded =
    input.result.vinDecode && typeof input.result.vinDecode === "object"
      ? (input.result.vinDecode as { year?: number | null; make?: string | null; model?: string | null; trim?: string | null })
      : null;
  const listedRaw = Array.isArray(input.result.listingsForVin) ? input.result.listingsForVin[0] : null;
  const listed =
    listedRaw && typeof listedRaw === "object"
      ? (listedRaw as {
          priceUsd?: number | null;
          miles?: number | null;
          dealer?: string | null;
          vdp?: string | null;
          city?: string | null;
          state?: string | null;
        })
      : null;
  const agent =
    input.result.agentVerdict && typeof input.result.agentVerdict === "object"
      ? (input.result.agentVerdict as { verdict?: string | null; confidence?: string | null })
      : null;
  const publishedConfidence =
    typeof input.result.confidence === "string" ? input.result.confidence : (agent?.confidence ?? null);
  const vin = typeof input.result.vin === "string" ? input.result.vin : input.vin;
  const car = listingFromCar({
    vin,
    year: decoded?.year,
    make: decoded?.make,
    model: decoded?.model,
    trim: decoded?.trim,
    priceUsd: listed?.priceUsd,
    miles: listed?.miles,
    dealer: listed?.dealer,
    vdp: listed?.vdp,
    city: listed?.city,
    state: listed?.state,
  });
  const sources: SourceId[] = [];
  if (input.result.recallsAvailable === true) sources.push("government_recalls");
  if (decoded?.make) sources.push("factory_details");
  if (typeof input.result.safetySummary === "string" && input.result.safetySummary.trim()) sources.push("crash_tests");
  if (Array.isArray(input.result.similarCars) && input.result.similarCars.length > 0) sources.push("similar_cars");
  const runId = await syncRunSafely(getKv(), {
    runId: input.runId,
    ownerId: input.ownerId,
    kind: "check",
    note: input.vin,
    vin: input.vin,
    mode: "personal",
    listings: car ? [car] : [],
    proofs: proofsFromRecords(input.result.proofRecords),
    sources,
    verdict: agent?.verdict ?? null,
    // The published headline confidence (after the honesty cap) is the one shown everywhere; the graph's own
    // pre-cap confidence stays in the sealed agent verdict (live Check run_2385bef4: header High, body Medium).
    confidence: publishedConfidence,
    // The headline's own reason (names the second review only when it ran); without it the run page falls back to
    // a generic "the checks that finished agree" line (live Check 3 Dec).
    confidenceReason: typeof input.result.confidenceWhy === "string" && input.result.confidenceWhy.trim() ? input.result.confidenceWhy : null,
    buyerMessage: typeof input.result.summary === "string" ? input.result.summary : null,
    creditsCharged: input.spentCredit ? 1 : 0,
    terminal: true,
  });
  if (runId) {
    const proofs = Array.isArray(input.result.proofRecords)
      ? (input.result.proofRecords as DecisionProofRecord[])
      : [];
    const agentVerdict =
      input.result.agentVerdict && typeof input.result.agentVerdict === "object"
        ? (input.result.agentVerdict as AgentVerdict)
        : null;
    await sealDeliveredRunSafely({
      kv: getKv(),
      runId,
      runPayload: {
        runId,
        kind: "check",
        vin: input.vin,
        verdict: agent?.verdict ?? null,
        confidence: publishedConfidence,
      },
      proofRecords: proofs,
      agentVerdict,
    });
    // The run id is logged so a check whose page never loaded (a crashed tab) can still be found.
    console.info(`[check] run_saved runId=${runId} vin=${input.vin} verdict=${agent?.verdict ?? "none"} confidence=${publishedConfidence ?? "none"}`);
  }
  return runId;
}

/**
 * Check a car by listing link, pasted listing text, or VIN.
 * Requires verified Auth.js account.
 *
 * Settlement rule: free-check slots and report credits are reserved/spent only
 * after a successful delivered SERV shopper verdict. Failed, blocked, SERV-less,
 * and redirected checks never consume. Capability is gated up front so exhausted
 * accounts are not kept waiting on a listing fetch.
 *
 * Billing honesty: a second delivery of the same vehicle in the same month
 * returns the saved result without claiming a new free-check or credit spend.
 */
async function checkVehicle(request: Request) {
  const access = await requireVerifiedAccountForChecks();
  if (!access.ok) return access.response;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return Response.json({ error: "invalid_json", message: "Send JSON." }, { status: 400 });

  const kindRaw = typeof body.kind === "string" ? body.kind : null;
  const optionalZip =
    typeof body.optionalZip === "string"
      ? body.optionalZip
      : typeof body.zip === "string"
        ? body.zip
        : null;

  let input: CheckRunInput | null = null;
  if (kindRaw === "link" || (!kindRaw && typeof body.url === "string")) {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) {
      return Response.json({ error: "missing_url", message: "Paste a listing link." }, { status: 400 });
    }
    input = { kind: "link", url, optionalZip };
  } else if (kindRaw === "paste") {
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      return Response.json({ error: "missing_text", message: "Paste the listing text." }, { status: 400 });
    }
    input = {
      kind: "paste",
      text,
      url: typeof body.url === "string" ? body.url : null,
      optionalZip,
    };
  } else if (kindRaw === "vin" || (!kindRaw && typeof body.vin === "string")) {
    const vin = typeof body.vin === "string" ? body.vin.trim().toUpperCase() : "";
    if (!isValidVin(vin)) {
      return Response.json({ error: "invalid_vin", message: "Enter a valid 17-character VIN." }, { status: 400 });
    }
    input = { kind: "vin", vin, optionalZip };
  } else {
    return Response.json(
      { error: "invalid_kind", message: "Send kind: link, paste, or vin." },
      { status: 400 },
    );
  }

  const deps = runtimeDeps();
  const month = freeCheckMonthKey();
  const kv = getKv();

  // Gate before any fetch / decode work — exhausted accounts redirect immediately.
  const slots = await freeCheckSlotsRemaining(kv, access.id);
  const balance = await balanceOf(access.id);
  // A VIN already settled this month (its free check or a paid credit) is refreshed without a new charge, so an
  // empty account may still refresh it. Settlement below decides; this gate only stops fresh purchases.
  const alreadySettledVin =
    slots.remaining < 1 && balance < 1 && input.kind === "vin" && (await vinSettledThisMonth(kv, access.id, month, input.vin));
  if (slots.remaining < 1 && balance < 1 && !alreadySettledVin) {
    return Response.json(
      {
        error: "credits_required",
        message: checkCreditsNeedMessage(),
        freeChecks: slots.view,
        credits: balance,
      },
      { status: 403 },
    );
  }

  const forceFresh = body.forceFresh === true || body.fresh === true;

  // VIN checks can short-circuit on a prior delivery before running SERV again.
  // Logic-versioned key: pre-fix and degraded caches are never served as current.
  if (input.kind === "vin" && !forceFresh) {
    const priorKey = checkDeliveryKey(access.id, month, input.vin);
    const prior = await readCheckDelivery(kv, priorKey);
    if (prior && isReplayableCheckDelivery(prior)) {
      const creditsNow = await balanceOf(access.id);
      const runId =
        input.kind === "vin"
          ? await rememberVinCheck({
              ownerId: access.id,
              runId: typeof body.runId === "string" ? body.runId : null,
              vin: input.vin,
              spentCredit: prior.spentCredit === true,
              result: prior.result,
            })
          : null;
      return Response.json({
        ok: true,
        ...prior.result,
        runId,
        usedFreeCheck: false,
        spentCredit: false,
        fromCache: true,
        staleLogic: false,
        logicVersion: prior.logicVersion ?? CHECK_DELIVERY_LOGIC_VERSION,
        settledAt: prior.settledAt,
        billingNote: savedCheckNote(prior),
        freeChecks: slots.view,
        credits: creditsNow,
        balance: creditsNow,
      });
    }
    // Legacy / degraded row — do not replay as the current verdict.
    const legacy = await readCheckDelivery(kv, legacyCheckDeliveryKey(access.id, month, input.vin));
    if (legacy || (prior && isDegradedCheckDeliveryResult(prior.result))) {
      const when = (legacy ?? prior)!.settledAt.slice(0, 10);
      return Response.json(
        {
          ok: false,
          error: "stale_check_cache",
          message: `A saved check from ${when} predates current Check logic (v${CHECK_DELIVERY_LOGIC_VERSION}) or is incomplete. Run a fresh check to apply today’s stop flags and confidence rules.`,
          fromCache: true,
          staleLogic: true,
          offerFreshCheck: true,
          logicVersion: (legacy ?? prior)?.logicVersion ?? 1,
          settledAt: (legacy ?? prior)!.settledAt,
          freeChecks: slots.view,
          credits: await balanceOf(access.id),
        },
        { status: 409 },
      );
    }
  }

  let freeCheckKey: string | null = null;
  let usedFreeCheck = false;
  let needsCredit = false;
  let spentCredit = false;
  let billingNote = "";

  try {
    const result = await runCheck(input, {
      servKey: deps.servKey,
      servModel: deps.servModel,
      servBaseUrl: deps.servBaseUrl,
      autodevKey: deps.autodevKey,
      autodev: deps.autodev,
    });

    // Failed / blocked / thin — never settle quota or credits.
    if (!result.ok) {
      return Response.json(
        {
          error: result.error,
          message: result.message,
          blocked: result.blocked === true,
          alternatives: result.alternatives,
          freeChecks: slots.view,
          creditCharged: false,
          spentCredit: false,
          usedFreeCheck: false,
          focusVin: result.focusVin === true,
          urlHints: result.urlHints ?? null,
        },
        { status: result.status },
      );
    }

    // Charge only when SERV delivered a shopper verdict (not code screening).
    if (!hasDeliveredServVerdict(result.result.agentVerdict)) {
      return Response.json(
        {
          error: "serv_verdict_unavailable",
          message:
            "Shopper verdict did not finish — nothing was charged. Retry when a fresh SERV decide step can complete.",
          freeChecks: slots.view,
          creditCharged: false,
          spentCredit: false,
          usedFreeCheck: false,
        },
        { status: 503 },
      );
    }

    const vinKey = vinKeyForInput(input, result.result.vin);
    const deliveryKey = checkDeliveryKey(access.id, month, vinKey);
    if (!forceFresh) {
      const prior = await readCheckDelivery(kv, deliveryKey);
      if (prior && isReplayableCheckDelivery(prior)) {
        const creditsNow = await balanceOf(access.id);
        return Response.json({
          ok: true,
          ...prior.result,
          usedFreeCheck: false,
          spentCredit: false,
          fromCache: true,
          staleLogic: false,
          settledAt: prior.settledAt,
          billingNote: savedCheckNote(prior),
          freeChecks: slots.view,
          credits: creditsNow,
          balance: creditsNow,
        });
      }
    }

    // SERV verdict delivered — now reserve free slot or spend a credit.
    freeCheckKey = `free-check:check:${access.id}:${month}:${vinKey}`;
    const spendKey = `check:${access.id}:${month}:${result.result.vin ?? "novin"}:${result.result.title}`;
    // A vehicle already settled this month (free check or credit) is not charged again when its saved result was
    // too old to replay (earlier UTC day or older Check logic): the refresh belongs to that check. A credit-paid
    // vehicle never takes a free slot for it.
    if (await creditEventSeen(kv, spendKey)) {
      billingNote = "This vehicle was already paid for this month; no additional credit spent.";
    } else {
      // Order: free monthly check first, then report credit.
      const reserved = await reserveFreeCheck(kv, access.id, freeCheckKey);
      if (reserved.ok) {
        usedFreeCheck = true;
        billingNote = "Free vehicle check used (no report credit).";
      } else if (reserved.reason === "lock_busy") {
        return Response.json(
          {
            error: "quota_busy",
            message: "Could not reserve a free vehicle check right now. Retry in a moment.",
            freeChecks: reserved.view,
          },
          { status: 503 },
        );
      } else if (reserved.reason === "already_completed" && !forceFresh) {
        billingNote = "You already used a free check on this vehicle this month, so this refreshed check is not charged again and does not use another of your monthly checks.";
      } else if ((await balanceOf(access.id)) < 1) {
        // Result was computed but cannot be settled — do not commit free or spend.
        return Response.json(
          {
            error: "credits_required",
            message: checkCreditsNeedMessage(),
            freeChecks: reserved.view,
            reservedReason: reserved.reason,
          },
          { status: 403 },
        );
      } else {
        // Free allotment exhausted, or a fresh re-run the shopper asked for after a free check — credit path.
        needsCredit = true;
      }
    }

    if (needsCredit) {
      const spent = await spendCredit(access.id, spendKey);
      if (!spent.ok) {
        if (usedFreeCheck && freeCheckKey) await releaseFreeCheck(kv, access.id, freeCheckKey);
        return Response.json(
          { error: "credits_required", message: checkCreditsNeedMessage() },
          { status: 403 },
        );
      }
      spentCredit = true;
      billingNote = "1 report credit spent.";
    }

    let freeChecks = (await freeCheckSlotsRemaining(kv, access.id)).view;
    if (usedFreeCheck && freeCheckKey) {
      const committed = await commitFreeCheck(kv, access.id, freeCheckKey);
      freeChecks = committed.view;
    }

    const cacheable = checkResultIsCacheable(result.result);
    const payload = { ...result.result } as Record<string, unknown>;
    if (cacheable) {
      await storeCheckDelivery(kv, deliveryKey, {
        settledAt: new Date().toISOString(),
        result: payload,
        usedFreeCheck,
        spentCredit,
        logicVersion: CHECK_DELIVERY_LOGIC_VERSION,
      });
    }

    const creditsAfter = await balanceOf(access.id);
    const runId =
      input.kind === "vin"
        ? await rememberVinCheck({
            ownerId: access.id,
            runId: typeof body.runId === "string" ? body.runId : null,
            vin: input.vin,
            spentCredit,
            result: result.result as unknown as Record<string, unknown>,
          })
        : null;
    return Response.json({
      ok: true,
      ...result.result,
      runId,
      usedFreeCheck,
      spentCredit,
      billingNote,
      freeChecks,
      credits: creditsAfter,
      balance: creditsAfter,
      // Degraded SERV/recall runs are not month-cached — offer a fresh check.
      ...(cacheable
        ? {}
        : {
            staleLogic: true,
            offerFreshCheck: true,
            billingNote:
              `${billingNote} This result was not saved for the month because SERV or recall evidence was incomplete — run a fresh check when ready.`.trim(),
          }),
    });
  } catch (error) {
    if (usedFreeCheck && freeCheckKey) await releaseFreeCheck(kv, access.id, freeCheckKey);
    const raw = error instanceof Error ? error.message : "";
    const message = buyerFacingFailure("check_failed", raw, "The price check did not finish.");
    return Response.json({ error: "check_failed", message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return withRunUsage(() => checkVehicle(request));
}
