import { describe, expect, it } from "vitest";
import { findDeliveryChargesCredit } from "./find-delivery";

describe("findDeliveryChargesCredit", () => {
  it("charges on agent chosen outcome", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 0,
        listingCount: 0,
        outcome: "chosen",
      }),
    ).toBe(true);
  });

  it("releases (does not charge) on documented nothing-fits outcome", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 2,
        listingCount: 0,
        outcome: "nothing_fits",
      }),
    ).toBe(false);
  });

  it("does not charge a published car that SERV did not choose", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 4,
        listingCount: 5,
        outcome: "chosen",
        chosenVin: "JN1XXXX",
        agentSettled: true,
        servChosen: false,
      }),
    ).toBe(false);
  });

  it("still charges when the review graph or the search agent chose the car", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 4,
        listingCount: 5,
        outcome: "chosen",
        chosenVin: "JN1XXXX",
        agentSettled: true,
        servChosen: true,
      }),
    ).toBe(true);
  });

  it("does not charge incomplete agent settlement", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 2,
        listingCount: 0,
        outcome: "incomplete",
      }),
    ).toBe(false);
  });

  it("legacy match path: charges only when ok + provider query + ≥1 listing and no emptyReason", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 2,
        listingCount: 3,
        emptyReason: null,
      }),
    ).toBe(true);
  });

  it("legacy match path: does not charge on zero cars or no provider query", () => {
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 2,
        listingCount: 0,
        emptyReason: null,
      }),
    ).toBe(false);
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 0,
        listingCount: 0,
        emptyReason: "no_directions",
      }),
    ).toBe(false);
    expect(
      findDeliveryChargesCredit({
        ok: true,
        providerQueriesUsed: 1,
        listingCount: 0,
        emptyReason: "empty_inventory",
      }),
    ).toBe(false);
  });
});
