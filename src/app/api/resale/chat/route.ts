import { getKv } from "@/io/kv";
import { runtimeDeps } from "@/server/deps";
import { peekResaleChatProgress, restoreResaleChatSession, runResaleChatTurn } from "@/server/resale-chat";
import { requireVerifiedAccountForFind } from "@/server/session";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  const access = await requireVerifiedAccountForFind();
  if (!access.ok) return access.response;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return Response.json({ ok: false, error: "invalid_body", message: "JSON body required." }, { status: 400 });
  }
  // Status poll during a long turn (live Flip 17): read-only, the owner's session only, never runs a turn.
  if (body.peek === true || body.restore === true) {
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : null;
    if (body.restore === true) {
      const restored = sessionId ? await restoreResaleChatSession(getKv(), access.id, sessionId) : null;
      return restored
        ? Response.json(restored)
        : Response.json({ ok: false, error: "not_found", message: "No such session." }, { status: 404 });
    }
    const peek = sessionId ? await peekResaleChatProgress(getKv(), access.id, sessionId) : null;
    return peek ? Response.json(peek) : Response.json({ ok: false, error: "not_found", message: "No such session." }, { status: 404 });
  }
  const deps = runtimeDeps();
  if (!deps.servKey || !deps.autodevKey) {
    return Response.json(
      { ok: false, error: "not_configured", message: "Resale chat needs SERV and listing search configured." },
      { status: 503 },
    );
  }
  const result = await runResaleChatTurn({
    kv: getKv(),
    userId: access.id,
    sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
    message: typeof body.message === "string" ? body.message : null,
    continue: body.continue === true,
    confirmBrief: body.confirmBrief === true,
    skipCredit: access.isAdmin,
    servKey: deps.servKey,
    autodevKey: deps.autodevKey,
    servBaseUrl: deps.servBaseUrl,
  });
  return Response.json(result.body, { status: result.status });
}
