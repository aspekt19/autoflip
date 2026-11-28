import { describe, expect, it } from "vitest";
import { bodyClassOf, bodyFamily, bodyStyleMatches, bodyStyleVerdict, providerBodyStyleParam,
  buyerBodyLabel,
} from "./body-style";
import { listingsSearchUrl } from "@/io/autodev";
import { listingBodyClass } from "./body-style";
import { fixtureIdentity } from "@/io/vin-identity.test-support";

describe("providerBodyStyleParam", () => {
  it("omits sedan/coupe/hatch/wagon/convertible so Car-tagged feed rows are not dropped", () => {
    for (const style of ["Sedan", "Coupe", "Hatchback", "Wagon", "Convertible", "car"]) {
      expect(providerBodyStyleParam(style), style).toBeUndefined();
    }
    // Ranking still treats vPIC "Wagon" as unknown — not a car-family match.
    expect(bodyFamily("Wagon")).toBeNull();
  });

  it("keeps SUV / truck / van styles for the provider", () => {
    expect(providerBodyStyleParam("SUV")).toBe("SUV");
    expect(providerBodyStyleParam("Truck")).toBe("Truck");
    expect(providerBodyStyleParam("Minivan")).toBe("Minivan");
  });

  it("canonicalizes crossover / CUV free text to SUV for Auto.dev", () => {
    expect(bodyFamily("crossover")).toBe("suv");
    expect(bodyFamily("compact crossover")).toBe("suv");
    expect(bodyFamily("CUV")).toBe("suv");
    expect(providerBodyStyleParam("crossover")).toBe("SUV");
    expect(providerBodyStyleParam("compact crossover")).toBe("SUV");
    expect(providerBodyStyleParam("cuv")).toBe("SUV");
    expect(providerBodyStyleParam("suv")).toBe("SUV");
  });

  it("omits open, any, and comma-joined lists", () => {
    expect(providerBodyStyleParam(null)).toBeUndefined();
    expect(providerBodyStyleParam("any")).toBeUndefined();
    expect(providerBodyStyleParam("Sedan,SUV,Truck")).toBeUndefined();
  });
});

describe("listingsSearchUrl crossover → SUV", () => {
  it("sends vehicle.bodyStyle=SUV for crossover intent", () => {
    const url = listingsSearchUrl({
      make: "Toyota",
      model: "RAV4",
      bodyStyle: "crossover",
      zip: "75201",
      distanceMiles: 100,
      limit: 20,
    });
    expect(new URL(url).searchParams.get("vehicle.bodyStyle")).toBe("SUV");
  });
});

describe("listingsSearchUrl bodyStyle mapping", () => {
  it("does not send vehicle.bodyStyle=Sedan", () => {
    const url = listingsSearchUrl({
      make: "Toyota",
      model: "Corolla",
      bodyStyle: "Sedan",
      priceRange: "1-11550",
      zip: "43215",
      distanceMiles: 100,
      limit: 20,
    });
    const params = new URL(url).searchParams;
    expect(params.get("vehicle.bodyStyle")).toBeNull();
    expect(params.get("vehicle.make")).toBe("Toyota");
    expect(params.get("vehicle.model")).toBe("Corolla");
  });

  it("still sends vehicle.bodyStyle=SUV", () => {
    const url = listingsSearchUrl({
      make: "Toyota",
      model: "RAV4",
      bodyStyle: "SUV",
      zip: "75201",
      distanceMiles: 100,
      limit: 20,
    });
    expect(new URL(url).searchParams.get("vehicle.bodyStyle")).toBe("SUV");
  });
});

describe("bodyStyleMatches car family", () => {
  it("treats feed Car + style Sedan as a sedan match", () => {
    expect(bodyFamily("Sedan")).toBe("car");
    expect(bodyFamily("Car")).toBe("car");
    expect(bodyStyleMatches("Sedan", { bodyStyle: "Car", style: "Sedan" })).toBe(true);
  });
});

describe("buyerBodyLabel", () => {
  it("shows Sedan when the feed tags Car but the style says Sedan", () => {
    expect(buyerBodyLabel("Car", "4D Sedan LE")).toBe("Sedan");
    expect(buyerBodyLabel("Car", "Sedan")).toBe("Sedan");
    expect(buyerBodyLabel("Car", "Hatchback")).toBe("Hatchback");
    expect(buyerBodyLabel("Sport Utility", null)).toBe("SUV");
  });

  it("leaves the feed value as it is when nothing more specific is listed, and never guesses", () => {
    expect(buyerBodyLabel("Car", null)).toBe("Car");
    expect(buyerBodyLabel("Car", "")).toBe("Car");
    expect(buyerBodyLabel(null, null)).toBeNull();
  });
});

describe("canonical body classes", () => {
  it("maps feed and vPIC labels to one class each", () => {
    const cases: Array<[string, string | null]> = [
      ["4D Sedan LE", "sedan"], ["Sedan/Saloon", "sedan"], ["2D Coupe", "coupe"], ["Coupe", "coupe"],
      ["4dr Hatchback", "hatchback"], ["Hatchback/Liftback/Notchback", "hatchback"], ["4D Wagon", "wagon"],
      ["Sport Utility", "suv"], ["4dr SUV", "suv"], ["Crossover Utility Vehicle (CUV)", "suv"],
      ["Crew Cab Pickup", "pickup"], ["Truck", "pickup"], ["Minivan", "van"], ["Cargo Van", "van"],
      ["Convertible", "convertible"], ["Convertible SUV", "suv"], ["Car", null], ["", null],
    ];
    for (const [label, cls] of cases) expect(bodyClassOf(label), label).toBe(cls);
  });

  it("a sedan limit accepts only sedans", () => {
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: "4D Sedan" })).toBe(true);
    expect(bodyStyleMatches("Sedan", { bodyStyle: "Car", style: "2D Coupe" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: "Coupe" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: "4dr Hatchback" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: "4D Wagon" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Convertible", style: null })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "SUV", style: "4dr SUV" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Truck", style: "Crew Cab Pickup" })).toBe(false);
    expect(bodyStyleMatches("sedan", { bodyStyle: "Sedan", style: null })).toBe(true);
  });

  it("a coupe style from the feed fails the sedan limit whatever the model is called", () => {
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: "2dr Car R/T" })).toBe(false);
    expect(bodyStyleMatches("coupe", { bodyStyle: "Car", style: "2D Coupe" })).toBe(true);
  });

  it("unknown body is never read as a sedan: no model-name table settles it, only the feed or the VIN decode", () => {
    expect(bodyStyleVerdict("sedan", { bodyStyle: null, style: null })).toBe("unknown");
    // The model name alone says nothing (there is no table): a generic "Car" with no decode stays unknown.
    expect(bodyStyleVerdict("sedan", { bodyStyle: "Car", style: null })).toBe("unknown");
    expect(bodyStyleMatches("sedan", { bodyStyle: "Car", style: null })).toBe(false);
    expect(bodyStyleVerdict("sedan", { bodyStyle: "Car", style: null, vehicleIdentity: null })).toBe("unknown");
    expect(bodyStyleVerdict("sedan", { bodyStyle: "Sedan/Saloon", style: null })).toBe("match");
  });

  it("a real vPIC decode settles a generic 'Car' feed row either way (Camry sedan, Corolla hatchback)", () => {
    const camry = { bodyStyle: "Car", style: null, vehicleIdentity: fixtureIdentity("4T1BF1FK5HU644745") };
    const hatch = { bodyStyle: "Car", style: null, vehicleIdentity: fixtureIdentity("JTNK4RBE4K3029170") };
    expect(bodyStyleVerdict("sedan", camry)).toBe("match");
    expect(bodyStyleVerdict("sedan", hatch)).toBe("mismatch");
    expect(bodyStyleVerdict("hatchback", hatch)).toBe("match");
  });

  it("other limits use the same classes", () => {
    expect(bodyStyleMatches("suv", { bodyStyle: "Sport Utility", style: null })).toBe(true);
    expect(bodyStyleMatches("suv", { bodyStyle: "Car", style: "Sedan" })).toBe(false);
    expect(bodyStyleMatches("truck", { bodyStyle: "Truck", style: "Crew Cab Pickup" })).toBe(true);
    expect(bodyStyleMatches("hatchback", { bodyStyle: "Car", style: "4dr Hatchback" })).toBe(true);
    expect(bodyStyleMatches("wagon", { bodyStyle: "Car", style: "4D Wagon" })).toBe(true);
    expect(bodyStyleMatches("sedan, coupe", { bodyStyle: "Car", style: "Coupe" })).toBe(true);
    expect(bodyStyleMatches("sedan, coupe", { bodyStyle: "Car", style: "Hatchback" })).toBe(false);
  });

  it("the generic 'car' limit keeps every car body and drops non-cars", () => {
    for (const style of ["Sedan", "Coupe", "Hatchback", "Wagon", "Convertible"]) {
      expect(bodyStyleMatches("car", { bodyStyle: "Car", style }), style).toBe(true);
    }
    expect(bodyStyleMatches("car", { bodyStyle: "Car", style: null })).toBe(true);
    expect(bodyStyleMatches("car", { bodyStyle: "SUV", style: "4dr SUV" })).toBe(false);
  });
});

describe("body class from the VIN decode (no per-model table)", () => {
  it("a generic 'Car' feed row takes its body from the real vPIC decode of its VIN, for any model", () => {
    // Dodge Charger 2014 (real decode: Sedan/Saloon) under a model name no table lists.
    const vin = "2C3CDXAG2EH366782";
    const row = { bodyStyle: "Car", style: null, vehicleIdentity: fixtureIdentity(vin) };
    expect(listingBodyClass(row)).toMatchObject({ cls: "sedan", basis: "vin", genericCar: true });
  });

  it("a VIN that did not decode and a generic feed body stay unknown (never guessed from the model name)", () => {
    expect(listingBodyClass({ bodyStyle: "Car", style: null, vehicleIdentity: null }).cls).toBeNull();
  });
});
