import { parseUsdInput } from "./budget";

type BriefWithLimits = { hardConstraints?: ReadonlyArray<{ key: string; value: string }> | null } | null | undefined;

/**
 * The profit the shopper asked for, read from their confirmed brief (a hard-limit row whose name is about profit,
 * e.g. "minimum_net_profit": "$1,200 after costs"). Null when the brief does not set one. This reads the number
 * the shopper confirmed; it never invents a default.
 */
export function briefTargetProfitUsd(brief: BriefWithLimits): number | null {
  for (const row of brief?.hardConstraints ?? []) {
    if (!/profit|margin/i.test(row.key)) continue;
    const match = row.value.match(/\$?\s*(\d[\d,]*(?:\.\d+)?\s*k?)\b/i);
    const parsed = match ? parseUsdInput(match[1]) : null;
    if (parsed != null) return parsed;
  }
  return null;
}
