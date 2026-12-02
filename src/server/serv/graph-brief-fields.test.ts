import { afterEach, describe, expect, it } from "vitest";
import type { StructuredNeed } from "@/domain/need";
import type { Listing } from "@/domain/types";
import { emptyBestDealFromListings } from "../../../test/golden/empty-best-deal";
import type { ShownListing } from "../../../test/golden/types";
import { buildFindShortlistRequest } from "@/server/find-agent/shortlist-once";
import { buildFindScreenRequest } from "@/server/find-agent/screen-once";
import { buildFindDecideFacts } from "@/server/find-decide-serv";
import { buildFindDecideGraphInput } from "@/server/find-decide-graph-input";
import { buildRadarTriageInput } from "@/server/radar-triage-graph";
import { buildResaleScreenInput } from "@/server/resale-screen";
import { responsesUserMessage } from "./agent-tool-loop-protocol";
import { briefFieldIsNonEmpty, GRAPH_BRIEF_FIELD } from "./graph-brief-fields";
import { buildLoopGraphRunInput } from "./graph-loop-adapter";
import { attachResaleOwnDecideFields } from "./graph-resale-decide-input";
import { GRAPH_NAMES, type GraphName } from "./graph-registry";
import { normalizeCheckGraphRequest } from "./graph-profile-route";
import { buildSearchTriageInput, compactSearchTriageRows } from "./search-triage-graph";

const VIN = "1HGCV1F30LA000001";

const listing = {
  vin: VIN,
  year: 2020,
  make: "Honda",
  model: "Accord",
  trim: "EX",
  miles: 40_000,
  priceUsd: 21_000,
  city: "Dallas",
  state: "TX",
  zip: "75201",
  dealer: "Test",
  vdp: "https://example.com/vdp",
  primaryImage: null,
  carfaxUrl: null,
  used: true,
  cpo: false,
  accidentCount: 0,
  oneOwner: true,
  ownerCount: 1,
  usageType: null,
  fuel: "Gasoline",
  engine: null,
  drivetrain: "AWD",
  bodyStyle: "Sedan",
  latitude: null,
  longitude: null,
  removedAt: null,
  source: "autodev",
} as Listing;

const shopperBrief = {
  summary: "A compact SUV near Dallas, budget $30,000, 50 miles, under 60,000 miles",
  budget: { maxUsd: 30_000, userQuote: "budget up to $30,000 maximum" },
  zip: "75201",
  radiusMi: 50,
  notes: null,
  limits: {
    excludeTitleBrands: false,
    excludeAccidents: false,
    makes: [],
    milesMax: 59_999,
    yearMin: null,
    yearMax: null,
    radiusWidened: false,
    judged: [],
    minProfitUsd: null,
  },
};

const confirmedWords = "Shopper CONFIRMED the search brief: Dallas 75201, $30,000, 50 miles, under 60,000 miles";

function requestFor(graph: GraphName): Record<string, unknown> {
  if (graph === "F_INTAKE" || graph === "R_INTAKE" || graph === "F_SEARCH" || graph === "R_SEARCH") {
    const built = buildLoopGraphRunInput({
      graph,
      product: graph.startsWith("R_") ? "resale" : "find",
      instructions: "rules",
      items: [responsesUserMessage(confirmedWords)],
    });
    return JSON.parse(built.request) as Record<string, unknown>;
  }
  if (graph === "F_TRIAGE" || graph === "R_TRIAGE") {
    const built = buildSearchTriageInput({
      product: graph === "R_TRIAGE" ? "resale" : "find",
      brief: { facts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 }, limits: shopperBrief.limits },
      rows: compactSearchTriageRows([listing as never]),
      maxPicks: graph === "R_TRIAGE" ? 16 : 20,
    });
    return JSON.parse(built.request) as Record<string, unknown>;
  }
  if (graph === "F_SHORTLIST") {
    return buildFindShortlistRequest({
      brief: shopperBrief,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      transcript: confirmedWords,
      cars: [listing],
    }).request;
  }
  if (graph === "F_SCREEN") {
    return buildFindScreenRequest({
      brief: shopperBrief,
      shopperFacts: { budgetUsd: 30_000, zip: "75201", radiusMi: 50 },
      transcript: confirmedWords,
      cars: [listing],
      evidence: [],
      evidenceNote: "The triage graph named no checks for these cars, so no public-record checks were run. Empty evidence for a car is not a reason to reject it by itself.",
    }).request;
  }
  if (graph === "F_DECIDE") {
    const need = {
      mode: "personal",
      note: "reliable sedan under 30k",
      budgetUsd: 30_000,
      budgetKnown: true,
      yearMin: null,
      yearMax: null,
      milesMax: 60_000,
      mustHaves: [],
      priorities: [],
      awdPreference: false,
    } as unknown as StructuredNeed;
    const listings = [listing] as unknown as ShownListing[];
    const best = emptyBestDealFromListings(need, listings);
    const { factSheet, allowedEvidenceIds, guardrailRules } = buildFindDecideFacts({
      peers: best.ranked,
      receipts: [],
      marketPool: [],
    });
    return buildFindDecideGraphInput({
      need,
      factSheet,
      shortlistKeys: best.ranked.map((row) => row.key),
      allowedEvidenceIds,
      codeRankedKey: VIN,
      guardrailRules,
    }) as unknown as Record<string, unknown>;
  }
  if (graph === "R_SCREEN") {
    const prev = process.env.SERV_GRAPH_R_SCREEN_ID;
    process.env.SERV_GRAPH_R_SCREEN_ID = "gr_screen";
    try {
      return JSON.parse(
        buildResaleScreenInput(
          [
            {
              vin: VIN,
              askingUsd: 14_000,
              salesTaxUsd: 910,
              profitLowUsd: 400,
              profitMidUsd: 1_200,
              profitHighUsd: 2_000,
              targetProfitUsd: 1_500,
              compCount: 6,
              listing: { year: 2018, make: "Honda", model: "Civic", trim: "LX", miles: 80_000, distanceMiles: 12 },
            } as never,
          ],
          "Dallas 75201, $15,000, 75 miles",
        ).user,
      ) as Record<string, unknown>;
    } finally {
      if (prev === undefined) delete process.env.SERV_GRAPH_R_SCREEN_ID;
      else process.env.SERV_GRAPH_R_SCREEN_ID = prev;
    }
  }
  if (graph === "R_DECIDE" || graph === "D_ALERT") {
    return attachResaleOwnDecideFields({
      shopper_requirements: "Dallas 75201, $15,000, 75 miles",
      permitted_car_keys: [VIN],
      cars: [{ key: VIN, slot: "car_1" } as never],
      evidence_records: [{ id: `ask:${VIN}`, content: "asks $14,000" }],
    } as never) as unknown as Record<string, unknown>;
  }
  if (graph === "D_TRIAGE") {
    const built = buildRadarTriageInput({
      watch: { zip: "75201", budgetUsd: 15_000, radiusMi: 75 },
      mode: "flip",
      maxPicks: 5,
      rows: [
        {
          listing: { vin: VIN, year: 2018, make: "Honda", model: "Civic", priceUsd: 14_000, miles: 80_000 },
          numbers: {
            priceUsd: 14_000,
            fairValueUsd: 15_000,
            priceLabel: "good",
            medianUsd: 15_000,
            lowUsd: 13_000,
            highUsd: 16_000,
            gapUsd: 1_000,
            miles: 80_000,
            expectedMiles: 80_000,
          },
          why: "facts",
          priceDropFrom: null,
        } as never,
      ],
    });
    return JSON.parse(built.request) as Record<string, unknown>;
  }
  if (graph === "C_CHECK") {
    return JSON.parse(normalizeCheckGraphRequest(JSON.stringify({ facts: { vin: VIN, year: 2018, zip: "75201" } }))) as Record<string, unknown>;
  }
  throw new Error(`no request builder for ${graph}`);
}

describe("every graph request carries a non-empty brief in the field that graph reads", () => {
  afterEach(() => {
    delete process.env.SERV_GRAPH_R_SCREEN_ID;
  });

  it("documents a brief field for every registered graph", () => {
    expect(Object.keys(GRAPH_BRIEF_FIELD).sort()).toEqual([...GRAPH_NAMES].sort());
  });

  it.each([...GRAPH_NAMES])("%s sends a non-empty value in the field that graph reads", (graph) => {
    const request = requestFor(graph);
    const spec = GRAPH_BRIEF_FIELD[graph];
    expect(briefFieldIsNonEmpty(graph, request), `${graph} missing a non-empty ${spec.field}`).toBe(true);
  });
});
