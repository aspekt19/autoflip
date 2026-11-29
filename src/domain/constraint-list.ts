/**
 * A shopper's limit written as a list: "Honda, Toyota or Mazda", "SUV or minivan", "sedan/coupe".
 * The brief stores such a value as one string, so every gate that compares it with a car must read the
 * list, not the sentence. Splitting on the ordinary list words and marks is plain punctuation handling,
 * not a rule about any car: "Honda, Toyota or Mazda" is three names whatever they are.
 */
export function splitConstraintList(value: string | null | undefined): string[] {
  const text = (value ?? "").trim();
  if (!text) return [];
  const parts = text
    .split(/\s*(?:,|;|\/|&|\+|\band\b|\bor\b|\bplus\b)\s*/i)
    .map((part) => part.trim().replace(/^(?:a|an|the)\s+/i, ""))
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

/** Name compared without case, spacing or punctuation ("Mercedes-Benz" = "mercedes benz"). */
export function nameKey(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
