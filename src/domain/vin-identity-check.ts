/**
 * Does the listing feed's year and trim agree with the car's VIN decode (NHTSA vPIC)? The standing rule: identity
 * comes from the VIN decode, not from listing text (live Flip 13: a C-HR's confidence was lowered because its page
 * address said "CHR-LE" while the feed said XLE; vPIC publishes no trim for it). The page address is shown as a third
 * source, never used to lower confidence when the car has a decode. Generic token comparison, no per-model rules.
 */
import type { VehicleIdentity } from "./vehicle-identity";
import { feedTrimCompact, slugTrimTokens } from "./listing-vdp-verifiability";

export type IdentityCheck = {
  /** Set when the VIN decode contradicts the feed: lowers confidence (comps may be off). */
  conflict: string | null;
  /** Which source says what, when they do not all agree (shown as a risk, no confidence change on its own). */
  sources: string | null;
};

/** vPIC publishes trim as one value or a comma list of possible trims ("L, LX, S"). */
function decodeTrims(id: VehicleIdentity): string[] {
  return (id.trim ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function pageTrim(url: string | null | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url.trim())) return null;
  try {
    const tokens = slugTrimTokens(new URL(url.trim()).pathname);
    return tokens.length ? tokens.join(" ").toUpperCase() : null;
  } catch {
    return null;
  }
}

export function vinIdentityCheck(input: {
  identity: VehicleIdentity | null | undefined;
  feedYear: number | null | undefined;
  feedTrim: string | null | undefined;
  pageUrl?: string | null;
}): IdentityCheck {
  const id = input.identity ?? null;
  if (!id) return { conflict: null, sources: null };
  const feedTrim = input.feedTrim?.trim() || null;
  const trims = decodeTrims(id);
  const page = pageTrim(input.pageUrl);
  const yearConflict = id.year != null && input.feedYear != null && id.year !== input.feedYear;
  const trimConflict = Boolean(feedTrim && trims.length && !trims.some((t) => feedTrimCompact(t) === feedTrimCompact(feedTrim)));
  const decodeSays = `VIN decode (NHTSA vPIC): ${id.year ?? "year not published"}, ${trims.length ? `trim ${trims.join(" / ")}` : "no trim published"}`;
  const feedSays = `listing feed: ${input.feedYear ?? "year not listed"}, ${feedTrim ? `trim ${feedTrim}` : "no trim"}`;
  const pageSays = page ? `listing page address: ${page}` : null;
  const pageDiffers = Boolean(page && feedTrim && feedTrimCompact(page) !== feedTrimCompact(feedTrim));
  const sources = yearConflict || trimConflict || pageDiffers ? [decodeSays, feedSays, pageSays].filter(Boolean).join("; ") : null;
  const conflict = yearConflict
    ? `the VIN decode says model year ${id.year}, the listing feed says ${input.feedYear}`
    : trimConflict
      ? `the VIN decode lists trim ${trims.join(" / ")}, the listing feed says ${feedTrim}`
      : null;
  return { conflict, sources };
}
