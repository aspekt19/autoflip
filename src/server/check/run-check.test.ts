import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TtlCache } from "@/io/cache";
import { MemoryKv } from "@/io/kv";
import { MemoryCounter } from "@/io/quota";
import { runCheck } from "./run-check";
import { BASE_MODEL } from "@/server/serv";

const FIXTURES = join(process.cwd(), "fixtures/listing-pages");

function govFetch(url: string, over: Record<string, string> = {}): Response {
  if (url.includes("DecodeVinValues")) {
    return new Response(
      JSON.stringify({
        Results: [
          {
            ErrorCode: "0",
            ModelYear: over.ModelYear ?? "2021",
            Make: over.Make ?? "TOYOTA",
            Model: over.Model ?? "Camry",
            Trim: over.Trim ?? "SE",
            FuelTypePrimary: over.FuelTypePrimary ?? "Gasoline",
          },
        ],
      }),
      { status: 200 },
    );
  }
  if (url.includes("recallsByVehicle") || url.includes("complaintsByVehicle")) {
    return new Response(JSON.stringify({ results: [], count: 0 }), { status: 200 });
  }
  if (url.includes("SafetyRatings")) {
    return new Response(JSON.stringify({ Results: [] }), { status: 200 });
  }
  if (url.includes("fueleconomy") || url.includes("fuel")) {
    return new Response(JSON.stringify({ menuItem: [] }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
}

function camryComp(vin: string, price: number, miles: number, year = 2014) {
  return {
    vin,
    vehicle: { year, make: "Toyota", model: "Camry", trim: "LE" },
    retailListing: {
      price,
      miles,
      used: true,
      city: "Dallas",
      state: "TX",
      zip: "75201",
      vdp: `https://dealer.example/vdp/${vin}`,
    },
    history: { accidentCount: 0, oneOwner: true, ownerCount: 1 },
  };
}

describe("runCheck listing paste (no paid Autodev/SERV)", () => {
  it("honest-fails without charging when SERV cannot deliver a shopper verdict", async () => {
    const html = readFileSync(join(FIXTURES, "dealer-jsonld.html"), "utf8");
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api.auto.dev") || url.includes("auto.dev")) {
        return new Response(JSON.stringify({ data: [] }), { status: 404 });
      }
      return govFetch(url);
    });

    const result = await runCheck(
      { kind: "paste", text: html, url: "https://dealer.example/camry" },
      { fetch: fetchImpl as unknown as typeof fetch },
    );
    // No SERV key → code must not publish a badge/screening verdict or settle.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("serv_verdict_unavailable");
    expect(result.creditCharged).toBe(false);
    expect(result.message).toMatch(/Nothing was charged|did not finish/i);
  });

  it("routes listing Check through SERV decide + challenge when a key is present", async () => {
    const html = readFileSync(join(FIXTURES, "dealer-jsonld.html"), "utf8");
    let servCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("serv-mock.test")) {
        servCalls += 1;
        const body =
          servCalls === 1
            ? { verdict: "negotiate", note: "Ask is near the fair value from similar listings." }
            : { agrees: true, action: "negotiate", objection: null, evidenceIds: ["ev_fair_value"] };
        return new Response(
          JSON.stringify({
            id: `synthetic-test-check-${servCalls}`,
            model: BASE_MODEL,
            choices: [{ message: { content: JSON.stringify(body) } }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.auto.dev") || url.includes("auto.dev")) {
        return new Response(
          JSON.stringify({
            data: [
              camryComp("4T1KZ1AK4MU060011", 24500, 30000, 2021),
              camryComp("4T1KZ1AK4MU060012", 23500, 34000, 2021),
              camryComp("4T1KZ1AK4MU060013", 25000, 28000, 2020),
              camryComp("4T1KZ1AK4MU060014", 22990, 36000, 2020),
            ],
          }),
          { status: 200 },
        );
      }
      return govFetch(url);
    });

    const result = await runCheck(
      { kind: "paste", text: html, url: "https://dealer.example/camry" },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        servKey: "test-serv-key",
        servModel: BASE_MODEL,
        servBaseUrl: "https://serv-mock.test/v1",
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache(), counter: new MemoryCounter() },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(servCalls).toBe(2);
    expect(result.result.agentVerdict.no_serv_step).toBe(false);
    expect(result.result.agentVerdict.verdict).toBe("negotiate");
    expect(result.result.agentVerdict.serv_steps.some((step) => /Lemonless AI chose negotiate/i.test(step.decided))).toBe(true);
    expect(result.result.agentVerdict.serv_steps.some((step) => Boolean(step.responseId || step.model))).toBe(true);
    expect(result.result.servTrace?.calls).toHaveLength(2);
    // synthetic-test-* mock ids must never surface as provider response ids.
    expect(result.result.servTrace?.calls[0]?.responseId).toBeNull();
    expect(result.result.servTrace?.calls[0]?.rawResponse).toMatch(/negotiate/);
    expect(result.result.servTrace?.calls[1]?.profile).toBe("verdict_challenge");
    expect(result.result.servTrace?.recordedAt).toMatch(/^\d{4}-/);
    expect(result.result.servTrace?.model).toBe(BASE_MODEL);
    expect(result.result.proofRecords.some((row) => row.schemaVersion === "lemonless.decision_proof.v1")).toBe(
      true,
    );
    expect(result.result.proofRecords.some((row) => row.purpose === "verdict_decide" && row.status === "ok")).toBe(
      true,
    );
    // Check-by-link / paste: attempt log reaches the card (feed/page/vPIC/fuel/…).
    const attempts = result.result.sourceAttempts;
    expect(attempts.map((a) => a.source)).toEqual([
      "listing_feed",
      "listing_page",
      "vin_decode",
      "fuel_economy",
      "recalls",
      "complaints",
      "safety_ratings",
      "market_comps",
    ]);
    expect(attempts.find((a) => a.source === "listing_page")?.status).toBe("queried_with_data");
    expect(attempts.find((a) => a.source === "recalls")?.status).toMatch(
      /queried_with_data|empty|unavailable/,
    );
    expect(attempts.find((a) => a.source === "complaints")?.status).toMatch(
      /queried_with_data|empty|unavailable/,
    );
  });

  it("honest-fails a VIN dossier without ask when SERV cannot deliver a verdict", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => govFetch(String(input)));
    const result = await runCheck(
      { kind: "vin", vin: "4T1KZ1AK4MU060006" },
      { fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("serv_verdict_unavailable");
    expect(result.creditCharged).toBe(false);
  });

  it("honest-fails a priced VIN check when SERV is absent (no code badge verdict)", async () => {
    const vin = "2HGFC3B33KH356212";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`api.auto.dev/listings/${vin}`) || url.includes(`/listings/${vin}`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                vin,
                vehicle: { year: 2019, make: "Honda", model: "Civic", trim: "EX" },
                retailListing: {
                  price: 15_189,
                  miles: 17_480,
                  used: true,
                  city: "Omaha",
                  state: "NE",
                  zip: "68114",
                  dealer: "Optimus Auto",
                  vdp: `https://dealer.example/vdp/${vin}`,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.auto.dev/listings?")) {
        const nationwide = !url.includes("zip=");
        const rows = nationwide
          ? [
              { vin: "2HGFC3B33KH356201", year: 2019, price: 14_900, miles: 18_000 },
              { vin: "2HGFC3B33KH356202", year: 2018, price: 13_800, miles: 22_000 },
              { vin: "2HGFC3B33KH356203", year: 2020, price: 16_200, miles: 15_000 },
              { vin: "2HGFC3B33KH356204", year: 2019, price: 15_500, miles: 16_500 },
              { vin: "2HGFC3B33KH356205", year: 2018, price: 14_200, miles: 24_000 },
            ]
          : [{ vin: "2HGFC3B33KH356206", year: 2019, price: 15_000, miles: 17_000 }];
        return new Response(
          JSON.stringify({
            data: rows.map((row) => ({
              vin: row.vin,
              vehicle: { year: row.year, make: "Honda", model: "Civic", trim: "EX" },
              retailListing: {
                price: row.price,
                miles: row.miles,
                used: true,
                city: "Omaha",
                state: "NE",
                zip: "68114",
                vdp: `https://dealer.example/vdp/${row.vin}`,
              },
            })),
          }),
          { status: 200 },
        );
      }
      return govFetch(url, {
        ModelYear: "2019",
        Make: "HONDA",
        Model: "Civic",
        Trim: "EX",
        FuelTypePrimary: "Gasoline",
      });
    });

    const result = await runCheck(
      { kind: "vin", vin, optionalZip: "68114" },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache(), counter: new MemoryCounter() },
        kv: new MemoryKv(),
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("serv_verdict_unavailable");
    expect(result.creditCharged).toBe(false);
    // Still fetched Autodev comps for SERV evidence — just did not publish a code verdict.
    const searchUrls = fetchImpl.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("api.auto.dev/listings?"));
    expect(searchUrls.some((u) => u.includes("vehicle.make=Honda"))).toBe(true);
  });

  it("runs SERV decide + challenge on a priced VIN check when a key is present", async () => {
    const vin = "2HGFC3B33KH356212";
    let servCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("serv-mock.test")) {
        servCalls += 1;
        const body =
          servCalls === 1
            ? { verdict: "negotiate", note: "Ask is near similar Civic listings." }
            : { agrees: true, action: "negotiate", objection: null, evidenceIds: ["ev_fair_value"] };
        return new Response(
          JSON.stringify({
            id: `synthetic-test-vin-${servCalls}`,
            model: BASE_MODEL,
            choices: [{ message: { content: JSON.stringify(body) } }],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`api.auto.dev/listings/${vin}`) || url.includes(`/listings/${vin}`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                vin,
                vehicle: { year: 2019, make: "Honda", model: "Civic", trim: "EX" },
                retailListing: {
                  price: 15_189,
                  miles: 17_480,
                  used: true,
                  city: "Omaha",
                  state: "NE",
                  zip: "68114",
                  dealer: "Optimus Auto",
                  vdp: `https://dealer.example/vdp/${vin}`,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.auto.dev/listings?")) {
        return new Response(
          JSON.stringify({
            data: [
              camryComp("2HGFC3B33KH356201", 14_900, 18_000, 2019),
              camryComp("2HGFC3B33KH356202", 13_800, 22_000, 2018),
              camryComp("2HGFC3B33KH356203", 16_200, 15_000, 2020),
              camryComp("2HGFC3B33KH356204", 15_500, 16_500, 2019),
            ].map((row) => ({
              ...row,
              vehicle: { ...row.vehicle, make: "Honda", model: "Civic", trim: "EX" },
            })),
          }),
          { status: 200 },
        );
      }
      return govFetch(url, {
        ModelYear: "2019",
        Make: "HONDA",
        Model: "Civic",
        Trim: "EX",
      });
    });

    const result = await runCheck(
      { kind: "vin", vin, optionalZip: "68114" },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        servKey: "test-serv-key",
        servModel: BASE_MODEL,
        servBaseUrl: "https://serv-mock.test/v1",
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache(), counter: new MemoryCounter() },
        kv: new MemoryKv(),
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(servCalls).toBe(2);
    expect(result.result.agentVerdict.no_serv_step).toBe(false);
    expect(result.result.agentVerdict.verdict).toBe("negotiate");
    expect(result.result.servTrace?.calls).toHaveLength(2);
    expect(result.result.agentVerdict.serv_spend?.costNote).not.toMatch(/Ordered gates withheld/i);
    // After decide → clamp → challenge, confidenceWhy follows the guarded agent decision.
    // The sentence names an independent review only when the second check ran and its answer was usable.
    const secondStatus = result.result.agentVerdict.second_pass?.status;
    expect(result.result.confidenceWhy).toMatch(
      secondStatus === "agreed" || secondStatus === "disagreed"
        ? /from the review graph and an independent second review/i
        : /from the review graph; the second review (ran but gave no usable answer|did not run)/i,
    );
    expect(result.result.confidenceWhy).not.toMatch(/clamp|guarded agent decision/i);
    // Per-VIN attempt checklist must reach the Check card (same shape as Find/Resale).
    const attempts = result.result.sourceAttempts;
    expect(attempts.map((a) => a.source)).toEqual([
      "listing_feed",
      "listing_page",
      "vin_decode",
      "fuel_economy",
      "recalls",
      "complaints",
      "safety_ratings",
      "market_comps",
    ]);
    expect(attempts.find((a) => a.source === "vin_decode")?.status).toBe("queried_with_data");
    expect(attempts.find((a) => a.source === "listing_page")?.status).toBe("not_attempted");
    expect(attempts.find((a) => a.source === "listing_feed")?.status).toBe("queried_with_data");
    expect(attempts.find((a) => a.source === "complaints")?.status).toMatch(
      /queried_with_data|empty|unavailable/,
    );
  });

  it("delivers SOLD listing facts through SERV pass (no code badge walk_away)", async () => {
    const html = readFileSync(join(FIXTURES, "sold-schema-camry.html"), "utf8");
    let servCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("serv-mock.test")) {
        servCalls += 1;
        const body =
          servCalls === 1
            ? { verdict: "pass", note: "Listing is marked SOLD." }
            : { agrees: true, action: "pass", objection: null, evidenceIds: ["ev_sold"] };
        return new Response(
          JSON.stringify({
            id: `synthetic-test-sold-${servCalls}`,
            model: BASE_MODEL,
            choices: [{ message: { content: JSON.stringify(body) } }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.auto.dev") || url.includes("auto.dev")) {
        // Thin comps so gates can still admit when ask+miles exist on the page.
        return new Response(
          JSON.stringify({
            data: [
              camryComp("4T1BF1FK0EU848401", 12_500, 90_000, 2014),
              camryComp("4T1BF1FK0EU848402", 11_900, 95_000, 2014),
              camryComp("4T1BF1FK0EU848403", 13_200, 88_000, 2013),
              camryComp("4T1BF1FK0EU848404", 12_100, 92_000, 2015),
            ],
          }),
          { status: 200 },
        );
      }
      return govFetch(url, {
        ModelYear: "2014",
        Make: "TOYOTA",
        Model: "Camry",
        Trim: "LE",
        FuelTypePrimary: "Gasoline",
      });
    });

    const result = await runCheck(
      {
        kind: "paste",
        text: html,
        url: "https://www.autoboutiquetexas.com/vehicle-details/used-2014-toyota-camry-le-4t1bf1fk0eu848445",
      },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        servKey: "test-serv-key",
        servModel: BASE_MODEL,
        servBaseUrl: "https://serv-mock.test/v1",
        autodevKey: "test-autodev",
        autodev: { cache: new TtlCache(), counter: new MemoryCounter() },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.redFlags.some((flag) => flag.id === "sold" && flag.level === "stop")).toBe(true);
    expect(result.result.summary).toMatch(/SOLD/i);
    expect(result.result.summary).not.toMatch(/No stop-level red flags/i);
    expect(result.result.agentVerdict.verdict).toBe("pass");
    expect(result.result.verdict).toBe("walk_away");
    expect(result.result.fields?.drivetrain.value).toBe("FWD");
    expect(result.result.fields?.sellerName.value).toBeNull();
    expect(result.result.fuelConflict).toMatch(/conflicts/i);
    expect(result.result.fuelConflict).toMatch(/as reported/i);
    // Keep listing/provider fuel as reported — do not overwrite with VIN decode.
    expect(result.result.fields?.fuel.value).toMatch(/Hybrid/i);
    expect(result.result.fields?.fuel.source).not.toBe("vin_decode");
    expect(result.result.questions[0]).toMatch(/still for sale/i);
  });

  it("returns walk-away math and top comps when SERV delivers negotiate on mocked Autodev comps", async () => {
    const html = readFileSync(join(FIXTURES, "dealer-jsonld.html"), "utf8");
    const subjectVin = "4T1KZ1AK4MU060006";
    let servCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("serv-mock.test")) {
        servCalls += 1;
        const body =
          servCalls === 1
            ? { verdict: "negotiate", note: "Ask is near fair value." }
            : { agrees: true, action: "negotiate", objection: null, evidenceIds: ["ev_fair"] };
        return new Response(
          JSON.stringify({
            id: `synthetic-test-comps-${servCalls}`,
            model: BASE_MODEL,
            choices: [{ message: { content: JSON.stringify(body) } }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.auto.dev/listings/") && url.includes(subjectVin)) {
        return Response.json(camryComp(subjectVin, 23_990, 28_450, 2021));
      }
      if (url.includes("api.auto.dev/listings") && url.includes("make=")) {
        return Response.json({
          data: [
            camryComp(subjectVin, 23_990, 28_450, 2021),
            camryComp("4T1KZ1AK4MU060001", 22_500, 30_000, 2021),
            camryComp("4T1KZ1AK4MU060002", 24_200, 27_000, 2020),
            camryComp("4T1KZ1AK4MU060003", 23_100, 32_000, 2021),
            camryComp("4T1KZ1AK4MU060004", 25_000, 26_000, 2022),
            camryComp("4T1KZ1AK4MU060005", 21_800, 35_000, 2020),
          ],
        });
      }
      return govFetch(url, { ModelYear: "2021", Make: "TOYOTA", Model: "Camry", Trim: "SE" });
    });

    const result = await runCheck(
      { kind: "paste", text: html, url: "https://dealer.example/camry", optionalZip: "33101" },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        servKey: "test-serv-key",
        servModel: BASE_MODEL,
        servBaseUrl: "https://serv-mock.test/v1",
        autodevKey: "test-key",
        autodev: { cache: new TtlCache(), counter: new MemoryCounter() },
        kv: new MemoryKv(),
        env: {},
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.walkAwayUsd).not.toBeNull();
    expect(result.result.walkAwayLabel).toMatch(/walk-away|asking price/i);
    expect(result.result.similarCars.length).toBeGreaterThan(0);
    const first = result.result.similarCars[0]!;
    expect(first.year).toBeGreaterThan(2015);
    expect(first.askingUsd).toBeGreaterThan(0);
    expect(first.adjustedUsd).toBeGreaterThan(0);
    expect(first.sourceUrl).toMatch(/^https:\/\//);
    expect(result.result.summary).not.toMatch(/\.\./);
    expect(result.result.agentVerdict.verdict).toBe("negotiate");
  });

  it("honest-fails VIN-from-URL fallback when SERV cannot deliver a verdict", async () => {
    const vin = "4T1KZ1AK4MU060006";
    const publicLookup = async () => ["93.184.216.34"];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("blocked.example")) {
        return new Response("Access Denied", { status: 403 });
      }
      return govFetch(url);
    });
    const result = await runCheck(
      { kind: "link", url: `https://blocked.example/cars/${vin}` },
      { fetch: fetchImpl as unknown as typeof fetch, lookup: publicLookup },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("serv_verdict_unavailable");
    expect(result.creditCharged).toBe(false);
  });

  it("returns paste_text|enter_vin alternatives when fetch is blocked and no VIN is in the URL", async () => {
    const publicLookup = async () => ["93.184.216.34"];
    const fetchImpl = vi.fn(async () => new Response("Please verify you are a human", { status: 403 }));
    const result = await runCheck(
      { kind: "link", url: "https://blocked.example/cars/camry-no-vin" },
      { fetch: fetchImpl as unknown as typeof fetch, lookup: publicLookup },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("listing_fetch_blocked");
    expect(result.blocked).toBe(true);
    expect(result.alternatives).toEqual(["paste_text", "enter_vin"]);
    expect(result.creditCharged).toBe(false);
    expect(result.focusVin).toBe(true);
    expect(result.message).toMatch(/paste the listing text or enter the VIN/i);
    expect(result.message).toMatch(/No credit or free check was used/i);
  });

  it("surfaces cars.com / Autotrader listing ids from the URL when the page is walled", async () => {
    const publicLookup = async () => ["93.184.216.34"];
    const fetchImpl = vi.fn(async () => new Response("Access Denied", { status: 403 }));
    const cars = await runCheck(
      {
        kind: "link",
        url: "https://www.cars.com/vehicledetail/39a91db4-14e9-4a6e-82f5-34589631ba2d/",
      },
      { fetch: fetchImpl as unknown as typeof fetch, lookup: publicLookup },
    );
    expect(cars.ok).toBe(false);
    if (cars.ok) return;
    expect(cars.error).toBe("listing_fetch_blocked");
    expect(cars.creditCharged).toBe(false);
    expect(cars.urlHints?.listingId).toBe("39a91db4-14e9-4a6e-82f5-34589631ba2d");
    expect(cars.message).toMatch(/listing id 39a91db4/i);
    expect(cars.message).toMatch(/No credit or free check was used/i);

    const autotrader = await runCheck(
      { kind: "link", url: "https://www.autotrader.com/cars-for-sale/vehicle/756212296" },
      { fetch: fetchImpl as unknown as typeof fetch, lookup: publicLookup },
    );
    expect(autotrader.ok).toBe(false);
    if (autotrader.ok) return;
    expect(autotrader.urlHints?.listingId).toBe("756212296");
    expect(autotrader.message).toMatch(/listing id 756212296/i);
  });

  it("continues via Auto.dev after a walled fetch but honest-fails without SERV verdict", async () => {
    const vin = "1M8GDM9AXKP042788";
    const vdp = "https://www.autotrader.com/cars-for-sale/vehicle/756212296";
    const publicLookup = async () => ["93.184.216.34"];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      // Match Auto.dev before the VDP host — the filter query embeds the VDP URL.
      if (url.includes("api.auto.dev/listings?") && url.includes("retailListing.vdp")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                vin,
                vehicle: { year: 2018, make: "Honda", model: "Civic", trim: "EX" },
                retailListing: {
                  price: 14_500,
                  miles: 42_000,
                  city: "Miami",
                  state: "FL",
                  zip: "33101",
                  used: true,
                  vdp,
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.auto.dev")) {
        return new Response(JSON.stringify({ data: [] }), { status: 404 });
      }
      if (url.includes("autotrader.com")) {
        return new Response("Please verify you are a human", { status: 403 });
      }
      return govFetch(url, { ModelYear: "2018", Make: "HONDA", Model: "Civic", Trim: "EX" });
    });
    const result = await runCheck(
      { kind: "link", url: vdp },
      {
        fetch: fetchImpl as unknown as typeof fetch,
        lookup: publicLookup,
        autodevKey: "test-key",
        autodev: { cache: new TtlCache<unknown>(60_000), counter: new MemoryCounter() },
        kv: new MemoryKv(),
        env: { VERCEL: undefined },
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Autodev VDP hit → SERV-less honest fail; no Autodev match → blocked wall (also uncharged).
    expect(["serv_verdict_unavailable", "listing_fetch_blocked"]).toContain(result.error);
    expect(result.creditCharged).toBe(false);
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes("retailListing.vdp"))).toBe(true);
  });

  it("returns clear next steps when the page is thin and has no VIN", async () => {
    const publicLookup = async () => ["93.184.216.34"];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("thin.example")) {
        return new Response("<!doctype html><html><body><p>Welcome to our inventory portal.</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return govFetch(url);
    });
    const result = await runCheck(
      { kind: "link", url: "https://thin.example/listing/abc" },
      { fetch: fetchImpl as unknown as typeof fetch, lookup: publicLookup },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("listing_fetch_thin");
    expect(result.blocked).toBe(true);
    expect(result.alternatives).toEqual(["paste_text", "enter_vin"]);
    expect(result.creditCharged).toBe(false);
    expect(result.message).toMatch(/No credit or free check was used/i);
  });

  it("identifies cruz.com-style title/URL YMM then honest-fails without SERV", async () => {
    const html = readFileSync(join(FIXTURES, "cruz-crv-title-only.html"), "utf8");
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api.auto.dev") || url.includes("auto.dev")) {
        return new Response(JSON.stringify({ data: [] }), { status: 404 });
      }
      return govFetch(url, { ModelYear: "2015", Make: "HONDA", Model: "CR-V", Trim: "EX" });
    });

    const result = await runCheck(
      {
        kind: "paste",
        text: html,
        url: "https://www.cruz.com/inventory/used-2015-honda-cr-v-ex-awd-2hkrm4h75fh111111",
      },
      { fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("serv_verdict_unavailable");
  });
});
