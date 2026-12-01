/**
 * Buyer-facing Resale journal copy — never dump raw evidence tags or camelCase fields.
 */

/** Human label for a journal inputsUsed id. */
export function formatResaleJournalInputId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith("pnl:")) return `P&L for ${trimmed.slice(4)}`;
  if (trimmed.startsWith("vin:")) return `VIN ${trimmed.slice(4)}`;
  // Live Radar (Dec 1): "search:5adb736c-…" and "call:5dec4898-…" were printed as they are stored.
  if (trimmed.startsWith("search:")) return "your saved watch";
  if (trimmed.startsWith("call:")) return "";
  if (trimmed.startsWith("check:")) return STEP_WORDS[trimmed.slice(6)] ?? trimmed.slice(6).replace(/_/g, " ");
  if (trimmed.startsWith("direction:")) {
    const rest = trimmed.slice("direction:".length);
    const parts = rest.split(":");
    if (parts.length >= 2) return `Search direction ${parts.slice(1).join(":")}`;
    return `Search direction ${rest}`;
  }
  if (trimmed.startsWith("budgetUsd:")) {
    const amount = trimmed.slice("budgetUsd:".length);
    return `Budget $${amount}`;
  }
  switch (trimmed) {
    case "profitMidUsd":
      return "mid profit";
    case "compCount":
      return "similar listing count";
    case "flipDesiredProfitUsd":
      return "target profit";
    case "flipThinMarginUsd":
      return "thin margin";
    default:
      return trimmed;
  }
}

/** Internal step ids, in words. */
const STEP_WORDS: Record<string, string> = {
  resale_graph_decide: "the review graph",
  find_graph_decide: "the review graph",
  resale_triage: "the first review",
};

/** Verdict codes, in words. */
const VERDICT_WORDS: Record<string, string> = {
  needs_inspection: "get it inspected first",
  buy: "buy",
  negotiate: "negotiate",
  pass: "skip",
};

/** "askingUsd" → "asking price", "profitMidUsd" → "mid profit": a stored field name in words. */
function fieldWords(name: string): string {
  const known: Record<string, string> = {
    askingUsd: "asking price",
    priceUsd: "asking price",
    fairValueUsd: "fair value",
    profitMidUsd: "mid profit",
    profitLowUsd: "low-end profit",
    profitHighUsd: "high-end profit",
    flipDesiredProfitUsd: "target profit",
    flipThinMarginUsd: "thin margin",
    targetProfitUsd: "target profit",
  };
  if (known[name]) return known[name];
  return name
    .replace(/Usd$/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
}

function dollars(raw: string): string {
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(n)) return raw;
  const abs = Math.abs(Math.round(n)).toLocaleString("en-US");
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

/** Strip raw tags / camelCase field names from decided/why lines shown to buyers. */
export function buyerSafeResaleJournalText(text: string): string {
  return text
    // Live Radar (Dec 1): "resale_graph_decide → needs_inspection for KMHLM4DG8TU121240".
    .replace(/\b([a-z]+(?:_[a-z]+)+)\s*→\s*([a-z_]+)\b/g, (m, step: string, verdict: string) =>
      STEP_WORDS[step] ? `${STEP_WORDS[step].replace(/^the /, "The ")} chose: ${VERDICT_WORDS[verdict] ?? verdict.replace(/_/g, " ")}` : m,
    )
    // Live Radar: "has askingUsd 12800, fairValueUsd 15679, profitMidUsd 1459".
    .replace(/\b([a-z]+(?:[A-Z][a-z]+)*Usd)\b(\s*[:=]?\s*)(-?\d+(?:,\d{3})*(?:\.\d+)?)?/g, (_m, name: string, _sep: string, amount?: string) =>
      amount ? `${fieldWords(name)} ${dollars(amount)}` : fieldWords(name),
    )
    .replace(/\bsearch:[0-9a-f-]{8,}\b/gi, "your saved watch")
    .replace(/\bcall:[0-9a-f-]{8,}\b/gi, "a review call")
    .replace(/\bvin:([A-Za-z0-9]+)/gi, "VIN $1")
    .replace(/\bpnl:([A-Za-z0-9]+)/gi, "P&L for $1")
    .replace(/\bcheck:([a-z0-9_]+)/gi, (_m, id: string) => id.replace(/_/g, " "))
    .replace(/\bdirection:([A-Za-z0-9_-]+(?::[^\s,;]+)?)/gi, (_m, rest: string) => {
      const parts = String(rest).split(":");
      return parts.length >= 2
        ? `search direction ${parts.slice(1).join(":")}`
        : `search direction ${rest}`;
    })
    .replace(/\bcompCount\b/g, "similar listing count")
    .replace(/\bflipDesiredProfitUsd\b/g, "target profit")
    .replace(/\bflipThinMarginUsd\b/g, "thin margin");
}
