import type { ShopperBriefLimits } from "./brief-limits";

type BriefWithLimits = { limits?: Pick<ShopperBriefLimits, "minProfitUsd"> | null } | null | undefined;

/**
 * The profit the shopper asked for: the confirmed brief's structured `limits.minProfitUsd`. Null when the brief does
 * not set one. Code never reads the number out of the brief's free-text rows and never invents a default.
 */
export function briefTargetProfitUsd(brief: BriefWithLimits): number | null {
  const n = brief?.limits?.minProfitUsd;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}
