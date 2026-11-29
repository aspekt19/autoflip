/**
 * The decide graph answers in slot ids (car_1…car_5). Every graph-authored sentence a shopper reads is passed
 * through here so a slot (any case, "car_4", "Car_4", "the car_4", "car_4's") becomes the car it stands for, from
 * this run's own slot map. Names are built from the cars' facts only (no per-model rules): "the 2026 Mitsubishi
 * Outlander Sport", with the ask added when two cars share year, make and model ("the $18,888 2026 Mitsubishi
 * Outlander Sport"), and the mileage when they also share the ask.
 */
export type MentionCar = {
  key: string;
  year?: number | null;
  make: string;
  model: string;
  priceUsd?: number | null;
  miles?: number | null;
};

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** key (uppercase) → "the 2019 Toyota Camry" / "the $13,500 2019 Toyota Camry" / "… with 72,000 mi". */
export function carMentions(cars: readonly MentionCar[]): Map<string, string> {
  const base = (c: MentionCar) => [c.year, c.make, c.model].filter((p) => p != null && String(p).trim() !== "").join(" ").replace(/\s+/g, " ").trim();
  const byBase = new Map<string, MentionCar[]>();
  for (const c of cars) {
    const b = base(c).toLowerCase();
    byBase.set(b, [...(byBase.get(b) ?? []), c]);
  }
  const out = new Map<string, string>();
  for (const c of cars) {
    const same = byBase.get(base(c).toLowerCase()) ?? [];
    let name = base(c);
    if (same.length > 1 && c.priceUsd != null && Number.isFinite(c.priceUsd)) {
      name = `${money(c.priceUsd)} ${name}`;
      const samePrice = same.filter((o) => o.priceUsd === c.priceUsd).length;
      if (samePrice > 1 && c.miles != null && Number.isFinite(c.miles)) name += ` with ${Math.round(c.miles).toLocaleString("en-US")} mi`;
    }
    out.set(c.key.toUpperCase(), `the ${name}`);
  }
  return out;
}

const SLOT_MENTION = /\b(the\s+|this\s+)?car_([1-9])\b/gi;
const VIN_MENTION = /\b[A-HJ-NPR-Z0-9]{17}\b/g;

function atSentenceStart(text: string, offset: number): boolean {
  return offset === 0 || /(^|[.!?:]["”')\]]*\s+|\n\s*|^\s*["“(\[]?)$/.test(text.slice(0, offset));
}

/**
 * Replace slot ids and bare VINs in graph-authored text with the car's name. A slot that is not in this run's map
 * becomes "another car" (never a guess at which car); an unknown VIN is left as is.
 */
export function nameGraphSlots(
  text: string,
  slotToKey: ReadonlyMap<string, string>,
  mentionByKey: ReadonlyMap<string, string>,
): string {
  if (!text) return text;
  const mention = (key: string | undefined) => (key ? mentionByKey.get(key.toUpperCase()) ?? null : null);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  let out = text.replace(SLOT_MENTION, (match, _det: string | undefined, n: string, offset: number) => {
    // "car_1 is a 2026 Nissan Frontier S …": the sentence names the car itself, so the slot becomes "this car".
    const describesItself = /^\s+(?:is|was)\s+an?\s+(?:19|20)\d\d\b/i.test(text.slice(offset + match.length));
    const name = describesItself && slotToKey.has(`car_${n}`) ? "this car" : mention(slotToKey.get(`car_${n}`)) ?? "another car";
    return atSentenceStart(text, offset) ? cap(name) : name;
  });
  const base = out;
  out = out.replace(VIN_MENTION, (vin, offset: number) => {
    const name = mention(vin);
    if (!name) return vin;
    return atSentenceStart(base, offset) ? cap(name) : name;
  });
  // "the the 2019 …" when the graph wrote "the car_2" after an article we did not consume.
  return out.replace(/\b(the|The)\s+the\s+/g, "$1 ");
}
