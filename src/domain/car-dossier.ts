/**
 * One evidence dossier per car, built from every source we have for it. The agent loop, the graph input and the
 * card all read this same structure, so a fact the buyer sees is a fact the graph saw, with the same source.
 *
 * Every fact has a source and one of three states:
 *  - known: a source gave a value;
 *  - unknown: we looked and the source did not say;
 *  - not_checked: we did not (or could not) look.
 * Seller-stated claims are quoted, tagged as the seller's words, and compared with the car's own data by the
 * model (see seller-claims.ts); nothing in this file reads free text.
 */
import type { SellerClaim, SellerClaimDataField, SellerTextResult } from "./seller-claims";
import type { VehicleIdentity } from "./vehicle-identity";

export type DossierState = "known" | "unknown" | "not_checked";
export type DossierSection = "identity" | "listing" | "history" | "safety" | "market" | "seller" | "photos";

export const DOSSIER_SOURCES = {
  listing: "Auto.dev listing",
  vin: "NHTSA vPIC (VIN decode)",
  history: "Vehicle history via Auto.dev",
  recalls: "NHTSA recalls",
  complaints: "NHTSA complaints",
  ncap: "NHTSA crash-test ratings",
  comps: "Lemonless comparison (similar listings)",
  seller: "Seller page (seller-stated)",
  photos: "Auto.dev listing photos",
  fuel: "FuelEconomy.gov (EPA)",
} as const;

export type DossierFact = {
  id: string;
  section: DossierSection;
  label: string;
  state: DossierState;
  value: string | null;
  source: string;
  detail: string | null;
};

export type DossierContradiction = {
  quote: string;
  statement: string;
  field: SellerClaimDataField;
  /** What our data says, with its source. */
  ours: string;
  text: string;
};

export type CarDossier = {
  key: string;
  label: string;
  facts: DossierFact[];
  sellerState: SellerTextResult["state"];
  sellerReason: string | null;
  sellerUrl: string | null;
  claims: SellerClaim[];
  contradictions: DossierContradiction[];
  /** Labels of the facts that were not checked, in order. */
  notChecked: string[];
};

export type DossierListingFacts = {
  vin?: string | null;
  year: number;
  make: string;
  model: string;
  trim?: string | null;
  miles?: number | null;
  priceUsd?: number | null;
  dealer?: string | null;
  vdp?: string | null;
  cpo?: boolean | null;
  usageType?: string | null;
  accidentCount?: number | null;
  ownerCount?: number | null;
  oneOwner?: boolean | null;
  titleBrand?: string | null;
  drivetrain?: string | null;
  engine?: string | null;
  fuel?: string | null;
  transmission?: string | null;
  bodyStyle?: string | null;
  style?: string | null;
  createdAt?: string | null;
  photoCount?: number | null;
  primaryImage?: string | null;
  distanceMiles?: number | null;
  /** VIN decode: undefined = not looked up, null = did not decode. */
  vehicleIdentity?: VehicleIdentity | null;
};

export type DossierGov = {
  /** True/false once the recall lookup answered; undefined or null = not checked. */
  recallsAvailable?: boolean | null;
  openParkIt?: boolean | null;
  openParkOutside?: boolean | null;
  recallCampaignCount?: number | null;
  complaintCount?: number | null;
  /** True when the complaints lookup ran and did not answer; otherwise a missing count means not looked up. */
  complaintsUnavailable?: boolean | null;
  /** FuelEconomy.gov for this car: known (mpg), unknown (asked, no match / no answer); missing = not looked up. */
  fuelEconomy?: { state: "known" | "unknown"; value: string | null; detail: string } | null;
  ncapOverall?: number | null;
  stopSale?: boolean | null;
};

export type DossierMarket = {
  fairValueUsd?: number | null;
  fairLowUsd?: number | null;
  fairHighUsd?: number | null;
  compCount?: number | null;
  priceRisk?: string | null;
  /** How firm the comparison is, in plain words (live Find 22): rough, and listings left out as a different configuration. */
  quality?: string | null;
};

export type DossierInput = {
  key: string;
  listing: DossierListingFacts;
  gov?: DossierGov | null;
  market?: DossierMarket | null;
  /** Extra computed lines for a flip (resale value, profit, costs), each from our own math. */
  pnlLines?: readonly string[];
  seller?: SellerTextResult | null;
  asOf?: Date;
};

const usd = (n: number): string => `$${Math.round(n).toLocaleString("en-US")}`;
const text = (v: string | null | undefined): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function fact(
  id: string,
  section: DossierSection,
  label: string,
  source: string,
  value: string | null,
  opts: { state?: DossierState; detail?: string | null } = {},
): DossierFact {
  const state = opts.state ?? (value != null ? "known" : "unknown");
  return { id, section, label, state, value: state === "known" ? value : null, source, detail: opts.detail ?? null };
}

function daysSince(iso: string | null | undefined, now: Date): number | null {
  const t = text(iso);
  if (!t) return null;
  const ms = Date.parse(t.includes("T") ? t : `${t.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms)) return null;
  const days = Math.floor((now.getTime() - ms) / 86_400_000);
  return days >= 0 ? days : null;
}

/** What our own data says for each field a seller claim can contradict. */
function oursFor(field: SellerClaimDataField, l: DossierListingFacts): string | null {
  switch (field) {
    case "accident_count":
      return l.accidentCount != null ? `${l.accidentCount} reported accident${l.accidentCount === 1 ? "" : "s"} (${DOSSIER_SOURCES.history})` : null;
    case "owner_count":
      return l.ownerCount != null ? `${l.ownerCount} owner${l.ownerCount === 1 ? "" : "s"} on record (${DOSSIER_SOURCES.history})` : null;
    case "title_brand":
      return text(l.titleBrand) ? `title brand "${text(l.titleBrand)}" (${DOSSIER_SOURCES.listing})` : null;
    case "usage_type":
      return text(l.usageType) ? `${text(l.usageType)} (${DOSSIER_SOURCES.history})` : null;
    case "miles":
      return l.miles != null ? `${Math.round(l.miles).toLocaleString("en-US")} miles (${DOSSIER_SOURCES.listing})` : null;
  }
}

export function buildCarDossier(input: DossierInput): CarDossier {
  const l = input.listing;
  const now = input.asOf ?? new Date();
  const label = [l.year, l.make, l.model, text(l.trim)].filter(Boolean).join(" ");
  const facts: DossierFact[] = [];
  const add = (f: DossierFact) => facts.push(f);

  // Identity
  const id = l.vehicleIdentity;
  add(
    id === undefined
      ? fact("vin_decode", "identity", "VIN decode", DOSSIER_SOURCES.vin, null, { state: "not_checked", detail: "The VIN was not decoded for this car." })
      : id === null
        ? fact("vin_decode", "identity", "VIN decode", DOSSIER_SOURCES.vin, null, { detail: "NHTSA could not decode this VIN, so the car's identity is unconfirmed." })
        : fact(
            "vin_decode",
            "identity",
            "VIN decode",
            DOSSIER_SOURCES.vin,
            [id.year, id.make, id.model, text(id.trim) ?? text(id.series), text(id.bodyClass) ? `(${text(id.bodyClass)})` : null].filter(Boolean).join(" "),
          ),
  );
  if (id) {
    const size = id.size;
    const parts = size
      ? [
          size.curbWeightLb != null ? `curb weight ${Math.round(size.curbWeightLb).toLocaleString("en-US")} lb` : null,
          size.gvwrClass ? `GVWR ${size.gvwrClass.replace(/\s*\([^)]*kg\)\s*$/i, "")}` : null,
          size.seats != null ? `${size.seats} seats${size.seatRows != null ? ` in ${size.seatRows} rows` : ""}` : null,
          size.doors != null ? `${size.doors} doors` : null,
          size.wheelbaseIn != null ? `wheelbase ${size.wheelbaseIn} in` : null,
        ].filter(Boolean)
      : [];
    add(
      fact("size", "identity", "Size (VIN decode)", DOSSIER_SOURCES.vin, parts.length ? parts.join(", ") : null, {
        detail: parts.length ? null : "The VIN decode publishes no size figures for this car.",
      }),
    );
  }
  add(fact("listing_name", "identity", "Listed as", DOSSIER_SOURCES.listing, label || null));

  // Listing
  add(fact("price", "listing", "Asking price", DOSSIER_SOURCES.listing, l.priceUsd != null ? usd(l.priceUsd) : null));
  add(fact("miles", "listing", "Mileage", DOSSIER_SOURCES.listing, l.miles != null ? `${Math.round(l.miles).toLocaleString("en-US")} miles` : null));
  add(fact("seller", "listing", "Seller", DOSSIER_SOURCES.listing, text(l.dealer), { detail: text(l.dealer) ? "Dealer listing." : "The feed names no seller." }));
  const listedDays = daysSince(l.createdAt, now);
  add(
    fact("days_listed", "listing", "Listed for", DOSSIER_SOURCES.listing, listedDays != null ? `${listedDays} day${listedDays === 1 ? "" : "s"} since the feed first saw it` : null, {
      detail: listedDays == null ? "The feed gave no first-seen date." : null,
    }),
  );
  const config = [text(l.drivetrain), text(l.engine), text(l.transmission), text(l.fuel)].filter(Boolean).join(", ");
  add(fact("config", "listing", "Drivetrain, engine, transmission, fuel", DOSSIER_SOURCES.listing, config || null));
  add(fact("cpo", "listing", "Certified pre-owned", DOSSIER_SOURCES.listing, l.cpo == null ? null : l.cpo ? "yes" : "no"));
  add(fact("distance", "listing", "Distance from you", DOSSIER_SOURCES.listing, l.distanceMiles != null ? `${Math.round(l.distanceMiles)} miles` : null));

  // History
  add(
    fact("accidents", "history", "Reported accidents", DOSSIER_SOURCES.history, l.accidentCount != null ? String(l.accidentCount) : null, {
      detail: l.accidentCount == null ? "The feed has no accident history for this car; that is not the same as a clean history." : null,
    }),
  );
  add(fact("owners", "history", "Owners", DOSSIER_SOURCES.history, l.ownerCount != null ? String(l.ownerCount) : l.oneOwner === true ? "one owner" : null));
  add(fact("usage", "history", "Past use", DOSSIER_SOURCES.history, text(l.usageType)));
  add(
    fact("title", "history", "Title brand", DOSSIER_SOURCES.listing, text(l.titleBrand) ? `branded: ${text(l.titleBrand)}` : null, {
      state: text(l.titleBrand) ? "known" : "not_checked",
      detail: text(l.titleBrand) ? null : "No title check was run (no NMVTIS report); an absent brand is not proof of a clean title.",
    }),
  );

  // Safety
  const g = input.gov;
  const recallsChecked = g?.recallsAvailable === true;
  add(
    recallsChecked
      ? fact(
          "recalls",
          "safety",
          "Recall campaigns for this model year (not VIN-specific)",
          DOSSIER_SOURCES.recalls,
          g?.openParkIt
            ? "a do-not-drive (park it) campaign is listed"
            : g?.openParkOutside
              ? "a park-outside campaign is listed"
              : g?.recallCampaignCount != null
                ? `${g.recallCampaignCount} campaign${g.recallCampaignCount === 1 ? "" : "s"}, none do-not-drive`
                : "no do-not-drive or park-outside campaign",
          { detail: "Model-year campaigns; not proof this VIN is unrepaired." },
        )
      : fact("recalls", "safety", "Recall campaigns for this model year (not VIN-specific)", DOSSIER_SOURCES.recalls, null, {
          state: g ? (g.recallsAvailable === false ? "unknown" : "not_checked") : "not_checked",
          detail: g?.recallsAvailable === false ? "NHTSA did not answer." : "Recalls were not looked up for this car.",
        }),
  );
  add(
    g?.complaintCount != null
      ? fact("complaints", "safety", "NHTSA owner complaints (model year)", DOSSIER_SOURCES.complaints, String(g.complaintCount))
      : g?.complaintsUnavailable === true
        ? fact("complaints", "safety", "NHTSA owner complaints (model year)", DOSSIER_SOURCES.complaints, null, { state: "unknown", detail: "NHTSA did not answer the complaints lookup." })
        : fact("complaints", "safety", "NHTSA owner complaints (model year)", DOSSIER_SOURCES.complaints, null, { state: "not_checked", detail: "Complaints were not looked up for this car." }),
  );
  // Only flows that have the fuel lookup (Find) pass the key; Resale never looks it up and gets no fuel line at all.
  if (g && "fuelEconomy" in g && g.fuelEconomy !== undefined) add(
    g?.fuelEconomy?.state === "known"
      ? fact("fuel_economy", "safety", "Fuel economy (EPA)", DOSSIER_SOURCES.fuel, g.fuelEconomy.value, { detail: g.fuelEconomy.detail })
      : g?.fuelEconomy?.state === "unknown"
        ? fact("fuel_economy", "safety", "Fuel economy (EPA)", DOSSIER_SOURCES.fuel, null, { state: "unknown", detail: g.fuelEconomy.detail })
        : fact("fuel_economy", "safety", "Fuel economy (EPA)", DOSSIER_SOURCES.fuel, null, { state: "not_checked", detail: "Fuel economy was not looked up for this car." }),
  );
  add(
    g?.ncapOverall != null
      ? fact("ncap", "safety", "NHTSA overall crash rating", DOSSIER_SOURCES.ncap, `${g.ncapOverall} of 5 stars`)
      : fact("ncap", "safety", "NHTSA overall crash rating", DOSSIER_SOURCES.ncap, null, { state: "not_checked", detail: "No crash-test rating was looked up or published for this model year." }),
  );

  // Market
  const m = input.market;
  add(
    m?.fairValueUsd != null
      ? fact(
          "fair_value",
          "market",
          "Fair value from similar listings",
          DOSSIER_SOURCES.comps,
          `${usd(m.fairValueUsd)}${m.fairLowUsd != null && m.fairHighUsd != null ? ` (range ${usd(m.fairLowUsd)} to ${usd(m.fairHighUsd)})` : ""}, from ${m.compCount ?? "?"} similar listing${m.compCount === 1 ? "" : "s"}${text(m.quality) ? `. ${text(m.quality)}` : ""}`,
        )
      : fact("fair_value", "market", "Fair value from similar listings", DOSSIER_SOURCES.comps, null, {
          state: m ? "unknown" : "not_checked",
          detail: m ? ["Too few similar listings to value the car.", text(m.quality)].filter(Boolean).join(" ") : "No price comparison was run.",
        }),
  );
  if (text(m?.priceRisk)) add(fact("price_risk", "market", "Price risk", DOSSIER_SOURCES.comps, text(m?.priceRisk)));
  for (const [i, line] of (input.pnlLines ?? []).entries()) {
    add(fact(`pnl_${i + 1}`, "market", "Flip math", "Lemonless calculation", line));
  }

  // Photos
  add(
    fact("photos", "photos", "Photos on the listing", DOSSIER_SOURCES.photos, l.photoCount != null ? `${l.photoCount} photo${l.photoCount === 1 ? "" : "s"}` : null),
  );
  add(fact("photo_review", "photos", "Photo content", DOSSIER_SOURCES.photos, null, { state: "not_checked", detail: "The photos were not inspected." }));

  // Seller text
  const s = input.seller ?? null;
  const sellerState = s?.state ?? "not_checked";
  const claims = s?.claims ?? [];
  add(
    sellerState === "known"
      ? fact("seller_text", "seller", "Seller's description", DOSSIER_SOURCES.seller, `${claims.length} claim${claims.length === 1 ? "" : "s"} read from the seller's page`)
      : fact("seller_text", "seller", "Seller's description", DOSSIER_SOURCES.seller, null, {
          state: sellerState,
          detail: s?.reason ?? "The seller's page was not read.",
        }),
  );

  const contradictions: DossierContradiction[] = [];
  for (const claim of claims) {
    if (!claim.conflictsWith) continue;
    const ours = oursFor(claim.conflictsWith, l);
    if (!ours) continue;
    contradictions.push({
      quote: claim.quote,
      statement: claim.statement,
      field: claim.conflictsWith,
      ours,
      text: `The seller says "${claim.quote}", but our data says ${ours}.`,
    });
  }

  return {
    key: input.key,
    label,
    facts,
    sellerState,
    sellerReason: s?.reason ?? null,
    sellerUrl: s?.url ?? null,
    claims,
    contradictions,
    notChecked: facts.filter((f) => f.state === "not_checked").map((f) => f.label),
  };
}

const STATE_WORD: Record<DossierState, string> = { known: "", unknown: "UNKNOWN", not_checked: "NOT CHECKED" };

function factLine(f: DossierFact): string {
  if (f.state === "known") return `${f.label}: ${f.value} [${f.source}]`;
  return `${f.label}: ${STATE_WORD[f.state]}${f.detail ? ` (${f.detail})` : ""} [${f.source}]`;
}

/** Evidence records for the graph input and the allowed-evidence list: one per section the car has facts in. */
export function dossierEvidenceRecords(d: CarDossier): Array<{ id: string; content: string }> {
  const out: Array<{ id: string; content: string }> = [];
  const bySection = (...sections: DossierSection[]) => d.facts.filter((f) => sections.includes(f.section));
  const push = (suffix: string, lines: string[]) => {
    if (lines.length) out.push({ id: `dossier:${d.key}:${suffix}`, content: `${d.label}. ${lines.join(" | ")}`.slice(0, 1800) });
  };
  push("record", bySection("identity", "listing", "history", "safety", "photos").map(factLine));
  if (d.sellerState === "known" && d.claims.length > 0) {
    push(
      "seller",
      d.claims.map((c) => `Seller states (${c.kind.replace(/_/g, " ")}${c.concern ? ", possible risk" : ""}): ${c.statement} — quote: "${c.quote}" [${DOSSIER_SOURCES.seller}, not verified]`),
    );
  } else {
    push("seller", [factLine(d.facts.find((f) => f.id === "seller_text")!)]);
  }
  if (d.contradictions.length > 0) push("conflicts", d.contradictions.map((c) => c.text));
  if (d.notChecked.length > 0) push("unchecked", [`Not checked: ${d.notChecked.join("; ")}.`]);
  return out;
}

/** The evidence ids {@link dossierEvidenceRecords} produces for a car (so the allowed list never drifts from the records). */
export function dossierEvidenceIds(d: CarDossier): string[] {
  return dossierEvidenceRecords(d).map((r) => r.id);
}

/** A compact block for the car's `listing_text`: the facts that decide, and everything still unknown. */
export function dossierPromptText(d: CarDossier, maxChars = 1300): string {
  // Whole items are kept or dropped by priority; nothing is cut mid-sentence. Conflicts and what was not checked come first
  // because a model that never sees them reads the missing facts as clean.
  type Item = { text: string; priority: number };
  const items: Item[] = [];
  for (const f of d.facts) {
    if (f.state !== "known" || f.section === "market" || f.id === "listing_name") continue;
    items.push({ text: `${f.label}: ${f.value} [${f.source}]`, priority: 2 });
  }
  if (d.sellerState === "known") {
    for (const c of d.claims.slice(0, 6)) {
      items.push({ text: `Seller states: ${c.statement} ("${c.quote}") [seller-stated, unverified]`, priority: c.concern ? 1 : 3 });
    }
  }
  for (const c of d.contradictions) items.push({ text: `CONFLICT: ${c.text}`, priority: 0 });
  // A fact the source did not give is missing, not clean: say so in the text the graph reads (the evidence record
  // carries it too, but a brief that says "no reported accidents" must see that this car's history is unknown).
  const unknown = d.facts.filter((f) => f.state === "unknown" && f.section !== "market" && f.id !== "seller_text").map((f) => f.label);
  if (unknown.length) items.push({ text: `UNKNOWN (the source gave no value): ${unknown.join("; ")}`, priority: 0 });
  if (d.notChecked.length) items.push({ text: `Not checked: ${d.notChecked.join("; ")}`, priority: 0 });

  const sep = "; ";
  const chosen = new Set<Item>();
  let used = 0;
  for (const item of [...items].sort((x, y) => x.priority - y.priority)) {
    const cost = item.text.length + (chosen.size ? sep.length : 0);
    if (used + cost > maxChars) continue;
    chosen.add(item);
    used += cost;
  }
  return items.filter((i) => chosen.has(i)).map((i) => i.text).join(sep);
}

export type DossierCardView = {
  keyFacts: Array<{ label: string; value: string; source: string }>;
  sellerSaid: Array<{ statement: string; quote: string; concern: boolean }>;
  conflicts: string[];
  notChecked: string[];
  /** Government lookups that ran and gave no answer (said once, in the same words as the Sources line). */
  noAnswer?: string[];
};

/** Lookups whose "unknown" state means the source was asked and did not answer. */
const LOOKUP_FACT_IDS = ["recalls", "complaints", "ncap", "fuel_economy"];

const CARD_FACT_IDS = ["vin_decode", "size", "accidents", "owners", "usage", "title", "recalls", "fuel_economy", "days_listed", "photos"];

/** What the card shows: the key known facts with their sources, what the seller said, conflicts, what was not checked. */
export function dossierCardView(d: CarDossier): DossierCardView {
  const keyFacts = CARD_FACT_IDS.map((id) => d.facts.find((f) => f.id === id))
    .filter((f): f is DossierFact => Boolean(f && f.state === "known" && f.value))
    .map((f) => ({ label: f.label, value: f.value!, source: f.source }));
  return {
    keyFacts,
    sellerSaid: d.claims.slice(0, 5).map((c) => ({ statement: c.statement, quote: c.quote, concern: c.concern })),
    conflicts: d.contradictions.map((c) => c.text),
    notChecked: d.notChecked,
    noAnswer: d.facts.filter((f) => f.state === "unknown" && LOOKUP_FACT_IDS.includes(f.id)).map((f) => f.label),
  };
}

/** Short caveat lines for a report's data notes: seller claims (quoted, unverified), conflicts, and what was not checked. */
export function dossierNoteLines(d: CarDossier, max = 6): string[] {
  const lines: string[] = [];
  for (const c of d.contradictions) lines.push(`Conflict: ${c.text}`);
  for (const c of d.claims) {
    if (c.concern) lines.push(`Seller states (not verified): ${c.statement} — "${c.quote}"`);
  }
  if (d.notChecked.length) lines.push(`Not checked for this car: ${d.notChecked.join("; ")}.`);
  return lines.slice(0, max);
}
