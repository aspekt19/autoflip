"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  BRIEF_CONFIRMED_NOTE,
  chatMessagesForDisplay,
  chatProgressForDisplay,
  isBriefConfirmation,
  type ServChatMessage,
} from "@/domain/serv-chat";
import { formatShopperBriefCard, formatShopperBriefForPeople, type ShopperBrief } from "@/domain/shopper-brief";
import { publishCreditBalance, refreshPublishedCreditBalance } from "@/domain/credit-balance-event";

export type ServChatDonePayload = {
  sessionId: string;
  messages: ServChatMessage[];
  result: Record<string, unknown>;
  charged: boolean;
  balance?: number | null;
};

type Props = {
  endpoint: string;
  initialMessage?: string | null;
  placeholder?: string;
  disabled?: boolean;
  onDone: (payload: ServChatDonePayload) => void;
  onError?: (message: string) => void;
  /** Poll the endpoint's read-only status peek while a turn runs, to show the decision's real steps (Flip only). */
  statusPoll?: boolean;
};

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** sessionStorage key for the in-progress chat on this endpoint (survives a reload). */
export function servChatSessionStorageKey(endpoint: string): string {
  return `autoflip:serv-chat:${endpoint}`;
}

function readStoredSessionId(endpoint: string): string | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const value = sessionStorage.getItem(servChatSessionStorageKey(endpoint));
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredSessionId(endpoint: string, sessionId: string | null): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const key = servChatSessionStorageKey(endpoint);
    if (sessionId) sessionStorage.setItem(key, sessionId);
    else sessionStorage.removeItem(key);
  } catch {
    /* private mode / quota */
  }
}

/** The most consecutive "continue" turns the chat follows before it stops and says so (a search needs a few). */
export const MAX_CONTINUE_TURNS = 60;

/** One simple chat window with SERV. Code does not ask, parse, or gate on fields. */
export function ServChat({
  endpoint,
  initialMessage = null,
  placeholder = "Describe the car you need…",
  disabled = false,
  onDone,
  onError,
  statusPoll = false,
}: Props) {
  const [messages, setMessages] = useState<ServChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [brief, setBrief] = useState<ShopperBrief | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const bootstrapped = useRef(false);
  // When the current run of turns started (a search continues over several requests): shown as elapsed time.
  const workStartedAt = useRef<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!pending) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pending]);

  // The latest real step of a long turn (live Flip 17), from the server's read-only peek; never a guess.
  const [liveStep, setLiveStep] = useState<string | null>(null);
  const activeSid = useRef<string | null>(null);
  useEffect(() => {
    if (!pending || !statusPoll) return;
    let stopped = false;
    const poll = async () => {
      const sid = activeSid.current;
      if (!sid) return;
      try {
        const r = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: sid, peek: true }),
        });
        const b = (await r.json().catch(() => null)) as { line?: unknown } | null;
        if (!stopped) setLiveStep(typeof b?.line === "string" && b.line.trim() ? b.line : null);
      } catch {
        /* status only */
      }
    };
    const id = window.setInterval(() => void poll(), 5000);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [pending, statusPoll, endpoint]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [messages, pending, brief]);

  async function postTurn(opts: {
    message?: string;
    cont?: boolean;
    sid?: string | null;
    confirmBrief?: boolean;
    /** Consecutive "continue" turns so far (see MAX_CONTINUE_TURNS). */
    turn?: number;
  }) {
    if (!opts.cont || workStartedAt.current == null) workStartedAt.current = Date.now();
    activeSid.current = opts.sid ?? sessionId;
    setLiveStep(null);
    setNow(Date.now());
    setPending(true);
    setError(null);
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 300_000);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: opts.sid ?? sessionId,
            message: opts.message ?? null,
            continue: opts.cont === true,
            confirmBrief: opts.confirmBrief === true,
          }),
        });
      } finally {
        window.clearTimeout(timer);
      }
      const body = (await response.json()) as {
        ok?: boolean;
        status?: string;
        sessionId?: string;
        messages?: ServChatMessage[];
        message?: string;
        result?: Record<string, unknown>;
        charged?: boolean;
        balance?: number | null;
        brief?: ShopperBrief | null;
      };
      if (typeof body.sessionId === "string") {
        setSessionId(body.sessionId);
        if (body.status === "done") writeStoredSessionId(endpoint, null);
        else writeStoredSessionId(endpoint, body.sessionId);
      }
      if (Array.isArray(body.messages)) setMessages(body.messages);
      if (typeof body.balance === "number" && Number.isFinite(body.balance)) {
        publishCreditBalance(body.balance);
      }
      if (body.status === "brief" && body.brief) setBrief(body.brief);
      else if (body.status !== "ask") setBrief(null);

      if (!response.ok || body.ok === false) {
        const msg = body.message || "SERV could not continue this chat.";
        setError(msg);
        onError?.(msg);
        return;
      }

      if (body.status === "continue") {
        // A search continues over several requests, each one a real step. A server that keeps answering "continue"
        // without finishing would otherwise nest this loop for ever (one more fetch, state update and re-render each
        // time), so the loop stops with a plain message after a bound well above any real search.
        const turn = (opts.turn ?? 0) + 1;
        if (turn > MAX_CONTINUE_TURNS) {
          const msg = "This search kept running without finishing, so the page stopped following it. Open your saved searches to see where it got to.";
          setError(msg);
          onError?.(msg);
          return;
        }
        await postTurn({ cont: true, sid: body.sessionId ?? opts.sid ?? sessionId, turn });
        return;
      }

      if (body.status === "done" && body.result) {
        setBrief(null);
        void refreshPublishedCreditBalance();
        onDone({
          sessionId: body.sessionId || sessionId || "",
          messages: Array.isArray(body.messages) ? body.messages : messages,
          result: body.result,
          charged: body.charged === true,
          balance: body.balance ?? null,
        });
      }
    } catch (err) {
      const msg =
        err instanceof DOMException && err.name === "AbortError"
          ? "That chat turn timed out — try sending again."
          : "The chat request did not finish.";
      setError(msg);
      onError?.(msg);
    } finally {
      setPending(false);
    }
  }

  useEffect(() => {
    if (bootstrapped.current) return;
    const stored = readStoredSessionId(endpoint);
    if (stored) {
      bootstrapped.current = true;
      void (async () => {
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: stored, restore: true }),
          });
          const body = (await response.json().catch(() => null)) as {
            ok?: boolean;
            status?: string;
            sessionId?: string;
            messages?: ServChatMessage[];
            question?: string | null;
            brief?: ShopperBrief | null;
            result?: Record<string, unknown> | null;
            charged?: boolean;
            balance?: number | null;
          } | null;
          if (!response.ok || !body || body.ok === false) {
            writeStoredSessionId(endpoint, null);
            return;
          }
          if (typeof body.sessionId === "string") setSessionId(body.sessionId);
          if (Array.isArray(body.messages)) setMessages(body.messages);
          if (body.status === "brief" && body.brief) setBrief(body.brief);
          if (body.status === "continue") {
            await postTurn({ cont: true, sid: body.sessionId ?? stored });
            return;
          }
          if (body.status === "done") {
            writeStoredSessionId(endpoint, null);
            if (body.result) {
              onDone({
                sessionId: body.sessionId || stored,
                messages: Array.isArray(body.messages) ? body.messages : [],
                result: body.result,
                charged: body.charged === true,
                balance: body.balance ?? null,
              });
            }
          }
        } catch {
          /* leave a blank composer; the shopper can start again */
        }
      })();
      return;
    }
    const seed = typeof initialMessage === "string" ? initialMessage.trim() : "";
    if (seed.length < 2) return;
    bootstrapped.current = true;
    setMessages([{ role: "user", content: seed }]);
    void postTurn({ message: seed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMessage, endpoint]);

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending || disabled) return;
    const text = draft.trim();
    if (text.length < 1) return;
    setDraft("");
    setBrief(null);
    setMessages((prev) => [...prev, { role: "user", content: text }]);
    void postTurn({ message: text });
  }

  function onConfirmBrief() {
    if (pending || disabled || !brief) return;
    setBrief(null);
    void postTurn({ confirmBrief: true });
  }

  return (
    <div className="serv-chat panel" aria-label="Chat with SERV" aria-busy={pending}>
      <div className="serv-chat-log" role="log" aria-live="polite">
        {messages.length === 0 ? (
          <p className="hint">
            Tell SERV what you need in plain English. It will ask anything missing, then search.
          </p>
        ) : null}
        {chatMessagesForDisplay(messages, brief ? [formatShopperBriefForPeople(brief), formatShopperBriefCard(brief)] : null).map((row, index) => (
          <div
            key={`${row.role}-${index}-${row.content.slice(0, 24)}`}
            className={
              isBriefConfirmation(row)
                ? "serv-chat-bubble serv-chat-progress"
                : row.role === "user"
                ? "serv-chat-bubble serv-chat-user"
                : row.role === "progress"
                  ? "serv-chat-bubble serv-chat-progress"
                  : "serv-chat-bubble serv-chat-assistant"
            }
          >
            <span className="serv-chat-who">
              {row.role === "user" ? "You" : row.role === "progress" ? "Progress" : "SERV"}
            </span>
            <p>
              {isBriefConfirmation(row)
                ? BRIEF_CONFIRMED_NOTE
                : row.role === "progress"
                  ? chatProgressForDisplay(row.content)
                  : row.content}
            </p>
          </div>
        ))}
        {brief ? (
          <div className="serv-chat-bubble serv-chat-assistant serv-brief-card" role="group" aria-label="Search brief">
            <span className="serv-chat-who">Search brief</span>
            <p style={{ whiteSpace: "pre-wrap" }}>{formatShopperBriefForPeople(brief)}</p>
            <div className="btn-row">
              <button className="action" type="button" disabled={pending || disabled} onClick={onConfirmBrief}>
                Confirm
              </button>
              <button
                className="quiet"
                type="button"
                disabled={pending || disabled}
                onClick={() => {
                  /* Correct = type a free-text fix in the compose box */
                }}
              >
                Correct below
              </button>
            </div>
          </div>
        ) : null}
        {pending ? (
          <div className="serv-chat-working" role="status" aria-live="polite" aria-atomic="true">
            <span className="serv-chat-working-indicator" aria-hidden="true" />
            <span className="serv-chat-working-copy">
              <strong>
                SERV is working…
                {workStartedAt.current != null ? ` ${formatElapsed(now - workStartedAt.current)} elapsed` : ""}
              </strong>
              {liveStep ? <span>{liveStep}</span> : null}
              <span>The message box will return when SERV needs your input.</span>
            </span>
          </div>
        ) : null}
        <div ref={bottomRef} />
      </div>
      {!pending ? (
      <form className="serv-chat-compose hero-chat" onSubmit={onSubmit}>
        <label className="sr-only" htmlFor="serv-chat-input">
          Message
        </label>
        <textarea
          id="serv-chat-input"
          rows={3}
          value={draft}
          disabled={pending || disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends (live Find 19: it only added a new line); Shift+Enter keeps a new line; IME input is left alone.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
          placeholder={brief ? "Type a correction to the brief…" : placeholder}
        />
        <div className="btn-row">
          <button className="action" type="submit" disabled={pending || disabled || draft.trim().length < 1}>
            {pending ? "Sending…" : brief ? "Send correction" : "Send"}
          </button>
        </div>
      </form>
      ) : null}
      {error ? (
        <p className="warn" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
