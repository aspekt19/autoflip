/** Hide concatenated option codes and emissions jargon. Keep a normal trim name. */
export function buyerTrim(trim: string | null | undefined): string {
  const text = (trim?.trim() ?? "")
    .replace(/\bpartial\s+zero[-\s]?emission\b/gi, "")
    .replace(/\bPZEV\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,/-])/g, "$1")
    .trim();
  if (!text || !text.includes("+")) return text;
  const words = text
    .split("+")
    .map((part) => part.trim())
    .filter((part) => /^[A-Za-z][a-z]{2,}$/.test(part));
  return words[0] ?? "";
}

/**
 * The trim to show as fact. A VIN decode that lists several trims ("One/Two") does not say which one the car is,
 * so a listing trim that is just one of those options is not confirmed by the VIN: show the options the decode
 * allows ("One or Two"), not one of them (live Find 20: the run page said "Prius Two" while the seller wrote
 * "Base" and the decode said "One/Two"). A listing trim the decode does not name is the listing's word and stays.
 */
export function honestTrim(listingTrim: string | null | undefined, decodedTrim: string | null | undefined): string | null {
  const listed = listingTrim?.trim() || null;
  const options = (decodedTrim ?? "")
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  if (options.length < 2) return listed;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");
  if (!listed || options.some((option) => norm(option) === norm(listed))) return options.join(" or ");
  return listed;
}
