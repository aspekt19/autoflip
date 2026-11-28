import type { Listing } from "./types";

/**
 * Canonical body classes. Every feed label ("Car", "4D Sedan LE", "Sport Utility", vPIC "Hatchback/Liftback/Notchback")
 * is normalized to one of these before any limit is applied, so "sedan" means a sedan and nothing else.
 */
export const BODY_CLASSES = ["sedan", "coupe", "hatchback", "wagon", "suv", "pickup", "van", "convertible"] as const;
export type BodyClass = (typeof BODY_CLASSES)[number];

/** Classes a shopper means by the generic words "car" / "passenger car". */
const CAR_CLASSES: readonly BodyClass[] = ["sedan", "coupe", "hatchback", "wagon", "convertible"];

/**
 * One feed label to a canonical class. Order matters: "Convertible SUV" is an SUV, "Crew Cab Pickup" a pickup.
 * A bare "Car" (or anything unrecognized) is null: the feed said it is a car, not which kind.
 */
export function bodyClassOf(value: string | null | undefined): BodyClass | null {
  const text = value?.trim().toLowerCase();
  if (!text) return null;
  if (/\bsuv\b|sport utility|\bcrossover\b|\bcuv\b/.test(text)) return "suv";
  if (/pick-?up|\btruck\b|\b(crew|extended|regular|double|super|king|quad) ?cab\b/.test(text)) return "pickup";
  if (/\bvan\b|minivan|mini-van/.test(text)) return "van";
  if (/convertible|cabriolet|\bcabrio\b|roadster|\bspyder\b|\bspider\b/.test(text)) return "convertible";
  if (/hatch|liftback/.test(text)) return "hatchback";
  if (/\bwagon\b|\bestate\b|\bshooting brake\b/.test(text)) return "wagon";
  if (/\bcoupe\b|\bcoupé\b/.test(text)) return "coupe";
  if (/\bsedan\b|\bsaloon\b/.test(text)) return "sedan";
  return null;
}

/**
 * Models whose body never varies. Used only when neither the feed nor a VIN decode of this listing names a
 * specific body (Find and Check listings are not VIN-decoded up front). Remaining hand-written table.
 */
const MODEL_BODY_CLASS: Readonly<Record<string, BodyClass>> = {
  camry: "sedan", avalon: "sedan", altima: "sedan", maxima: "sedan", sentra: "sedan", versa: "sedan",
  sonata: "sedan", malibu: "sedan", impala: "sedan", jetta: "sedan", passat: "sedan", optima: "sedan",
  k5: "sedan", charger: "sedan", taurus: "sedan", fusion: "sedan", mazda6: "sedan", legacy: "sedan",
  challenger: "coupe",
};

export type ListingBodyClass = {
  cls: BodyClass | null;
  /** True when the feed only says "Car" (a passenger car of unspecified shape). */
  genericCar: boolean;
  basis: "style" | "bodyStyle" | "vin" | "model" | null;
};

/**
 * A listing's canonical class: `style` first (it is the specific one), then `bodyStyle` (which also carries the
 * decoded VIN's body class once vPIC enrichment has run), then a short table of single-body models.
 * Null means unknown: never read as a sedan.
 */
export function listingBodyClass(
  listing: Pick<Listing, "bodyStyle"> & { style?: string | null; model?: string | null; vehicleIdentity?: Listing["vehicleIdentity"] },
): ListingBodyClass {
  const fromStyle = bodyClassOf(listing.style);
  if (fromStyle) return { cls: fromStyle, genericCar: false, basis: "style" };
  const fromBody = bodyClassOf(listing.bodyStyle);
  if (fromBody) return { cls: fromBody, genericCar: false, basis: "bodyStyle" };
  // The VIN decode's own body class, when this listing's VIN was decoded: the answer for every car, with no table.
  const fromVin = bodyClassOf(listing.vehicleIdentity?.bodyClass);
  const genericFeedCar = [listing.bodyStyle, listing.style].some((item) => bodyFamily(item) === "car");
  if (fromVin) return { cls: fromVin, genericCar: genericFeedCar, basis: "vin" };
  const key = (listing.model ?? "").trim().toLowerCase().replace(/[\s-]/g, "");
  const fromModel = key ? MODEL_BODY_CLASS[key] : undefined;
  const genericCar = [listing.bodyStyle, listing.style].some((item) => bodyFamily(item) === "car");
  if (fromModel) return { cls: fromModel, genericCar, basis: "model" };
  return { cls: null, genericCar, basis: null };
}

/** Classes a "wanted" body string allows, or null when it is not a body style we know (compared as plain text). */
export function wantedBodyClasses(wanted: string | undefined): BodyClass[] | null {
  const parts = (wanted ?? "").split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return null;
  const out = new Set<BodyClass>();
  for (const part of parts) {
    if (/^(any|all)$/.test(part)) return null;
    if (/^(cars?|passenger cars?|auto|automobile)$/.test(part)) {
      for (const cls of CAR_CLASSES) out.add(cls);
      continue;
    }
    const cls = bodyClassOf(part);
    if (!cls) return null;
    out.add(cls);
  }
  return [...out];
}

export type BodyVerdict = "match" | "mismatch" | "unknown";

/**
 * Does the listing have the wanted body? "match" and "mismatch" are facts; "unknown" means the feed, the decoded VIN
 * and the model table named no specific body, so the listing cannot be shown to satisfy a specific body limit.
 */
export function bodyStyleVerdict(
  wanted: string | undefined,
  listing: Pick<Listing, "bodyStyle"> & { style?: string | null; model?: string | null },
): BodyVerdict {
  if (!wanted?.trim()) return "match";
  const classes = wantedBodyClasses(wanted);
  if (!classes) {
    const needles = wanted.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
    const seen = [listing.bodyStyle, listing.style].map((item) => item?.trim().toLowerCase()).filter(Boolean);
    if (!seen.length) return "unknown";
    return seen.some((item) => needles.includes(item as string)) ? "match" : "mismatch";
  }
  const own = listingBodyClass(listing);
  if (own.cls) return classes.includes(own.cls) ? "match" : "mismatch";
  if (own.genericCar) {
    // The feed says only "Car": that satisfies a generic car limit and fails a clearly non-car one, but it
    // cannot show a sedan (or any other specific car class).
    if (CAR_CLASSES.every((cls) => classes.includes(cls))) return "match";
    if (!classes.some((cls) => CAR_CLASSES.includes(cls))) return "mismatch";
  }
  return "unknown";
}

/**
 * Hard body limit. Matches only on a known canonical class: "sedan" accepts sedans, not coupes, hatchbacks or
 * wagons, and a listing whose body is unknown does not pass a specific limit.
 */
export function bodyStyleMatches(
  wanted: string | undefined,
  listing: Pick<Listing, "bodyStyle"> & { style?: string | null; model?: string | null },
): boolean {
  return bodyStyleVerdict(wanted, listing) === "match";
}

export function bodyFamily(value: string | null | undefined): "suv" | "truck" | "van" | "car" | null {
  if (!value) return null;
  const text = value.toLowerCase();
  if (/suv|sport utility|crossover|\bcuv\b/.test(text)) return "suv";
  if (/pickup|\btruck\b/.test(text)) return "truck";
  if (/\bvan\b|minivan/.test(text)) return "van";
  if (/sedan|coupe|hatchback|convertible|\bcar\b/.test(text)) return "car";
  return null;
}

/**
 * Auto.dev `vehicle.bodyStyle` value for a listings query.
 *
 * The feed often tags sedans/coupes/hatchbacks as `Car` while `style`/`type` say
 * Sedan. Sending `vehicle.bodyStyle=Sedan` therefore returns nothing for those
 * rows. Omit car-family styles (and Wagon) so the provider keeps them; local
 * `bodyStyleMatches` still enforces sedan/car intent after fetch.
 *
 * SUV-family free text ("crossover", "compact crossover", "cuv", lowercase "suv")
 * must canonicalize to `SUV` — Auto.dev rejects non-canonical tags with an empty
 * page. Local `bodyFamily` still matches Crossover/Sport Utility after fetch.
 *
 * Do not widen `bodyFamily("Wagon")` — ranking treats unknown vPIC Wagon as
 * no penalty. Comma lists and open/"any" searches send no body filter.
 */
export function providerBodyStyleParam(explicit?: string | null): string | undefined {
  const named = explicit?.trim();
  if (!named || /^any$/i.test(named) || named.includes(",")) return undefined;
  const family = bodyFamily(named);
  if (family === "car") return undefined;
  if (/\bwagons?\b/i.test(named)) return undefined;
  if (family === "suv") return "SUV";
  if (family === "truck") return "Truck";
  if (family === "van") return "Minivan";
  return named;
}

const SUV_MODELS = new Set([
  "cr-v", "crv", "hr-v", "hrv", "pilot", "passport", "rav4", "rav-4", "highlander", "4runner",
  "tucson", "santa fe", "santafe", "sportage", "sorento", "soul", "cx-5", "cx5", "cx-30", "cx-9",
  "cx-50", "forester", "outback", "crosstrek", "equinox", "escape", "explorer", "edge", "rogue",
  "pathfinder", "murano", "cherokee", "compass", "wrangler", "glc", "gle", "x3", "x5", "tahoe",
  "traverse",
]);
const CAR_MODELS = new Set([
  "camry", "corolla", "accord", "civic", "elantra", "sonata", "optima", "k5", "forte", "altima",
  "sentra", "malibu", "fusion", "prius", "impreza", "mustang", "camaro", "3 series", "5 series",
  "c-class", "e-class",
]);
const TRUCK_MODELS = new Set(["tacoma", "tundra", "f-150", "f150", "silverado", "ram", "ranger"]);

/** Body family for a known model name. Unknown models stay unknown. */
export function modelBodyFamily(model: string | null | undefined): "suv" | "truck" | "car" | null {
  const key = (model ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!key) return null;
  const compact = key.replace(/[\s-]/g, "");
  if (SUV_MODELS.has(key) || SUV_MODELS.has(compact)) return "suv";
  if (TRUCK_MODELS.has(key) || TRUCK_MODELS.has(compact)) return "truck";
  if (CAR_MODELS.has(key) || CAR_MODELS.has(compact)) return "car";
  return null;
}

const BODY_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/\bsedan\b/i, "Sedan"],
  [/\bcoupe\b|\bcoupé\b/i, "Coupe"],
  [/\bhatch(?:back)?\b/i, "Hatchback"],
  [/\bconvertible\b|\bcabriolet\b|\broadster\b/i, "Convertible"],
  [/\bwagon\b/i, "Wagon"],
  [/\bminivan\b/i, "Minivan"],
  [/\bsuv\b|sport utility|\bcrossover\b|\bcuv\b/i, "SUV"],
  [/\bpick-?up\b|\btruck\b/i, "Pickup"],
  [/\bvan\b/i, "Van"],
];

/**
 * Buyer-facing body label. The feed often tags a sedan `bodyStyle: "Car"` while `style` says "4D Sedan":
 * show the specific word when either field has it, otherwise the feed's own value. Never guessed from the model.
 */
export function buyerBodyLabel(
  bodyStyle: string | null | undefined,
  style?: string | null,
): string | null {
  for (const raw of [style, bodyStyle]) {
    const text = raw?.trim();
    if (!text) continue;
    for (const [pattern, label] of BODY_LABELS) if (pattern.test(text)) return label;
  }
  const own = bodyStyle?.trim() || style?.trim();
  return own ? own : null;
}
