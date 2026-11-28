import { productFlagsUnavailableMessage, resolveProductFlags } from "@/domain/product-flags";
import { getKv } from "@/io/kv";
import { loadResaleChatSessionForOwner } from "@/server/resale-chat";
import { createRadarWatch, resaleWatchCriteriaFromBrief } from "@/server/radar-watch-create";
import { requireVerifiedAccountForRadar } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * "Watch with Deal Radar" from a Resale result: saves a Resale watch from the session's confirmed
 * brief (server-side; the client only names the session and the minimum profit).
 */
export async function POST(request: Request) {
  if (!resolveProductFlags().dealRadar) {
    return Response.json({ error: "radar_unavailable", message: productFlagsUnavailableMessage("dealRadar") }, { status: 404 });
  }
  const access = await requireVerifiedAccountForRadar();
  if (!access.ok) return access.response;
  const body = (await request.json().catch(() => null)) as { sessionId?: unknown; minProfitUsd?: unknown } | null;
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId) return Response.json({ error: "invalid", message: "Name the Resale session to watch." }, { status: 400 });
  const minProfitRaw = typeof body?.minProfitUsd === "number" ? body.minProfitUsd : Number(body?.minProfitUsd);
  if (!Number.isFinite(minProfitRaw) || minProfitRaw < 100 || minProfitRaw > 100_000) {
    return Response.json({ error: "invalid_target", message: "Set a minimum profit between $100 and $100,000." }, { status: 400 });
  }
  const kv = getKv();
  const session = await loadResaleChatSessionForOwner(kv, sessionId, access.id);
  if (!session) return Response.json({ error: "not_found", message: "Resale session not found." }, { status: 404 });
  if (!session.confirmedBrief) {
    return Response.json({ error: "no_brief", message: "Confirm the Resale brief before watching it." }, { status: 409 });
  }
  const built = resaleWatchCriteriaFromBrief(session.confirmedBrief, { sessionId, minProfitUsd: minProfitRaw });
  if (!built.ok) return Response.json({ error: "invalid", message: built.message }, { status: 400 });
  const created = await createRadarWatch(kv, {
    ownerId: access.id,
    name: built.name,
    mode: "flip",
    criteria: built.criteria,
    radiusMiles: built.radiusMiles,
    dedupeByOrigin: true,
  });
  if (!created.ok) return Response.json(created.body, { status: created.status });
  return Response.json({
    ok: true,
    created: created.created,
    searchId: created.search.id,
    name: created.search.name,
    minProfitUsd: created.search.criteria.minProfitUsd ?? null,
    message: created.created
      ? `Deal Radar is watching for a car with at least $${Math.round(minProfitRaw).toLocaleString("en-US")} calculated profit.`
      : `Updated the existing watch: minimum profit $${Math.round(minProfitRaw).toLocaleString("en-US")}.`,
  });
}
