import { describe, expect, it } from "vitest";
import { carMentions, nameGraphSlots } from "./graph-slot-names";

const cars = [
  { key: "VIN1", year: 2026, make: "Mitsubishi", model: "Outlander Sport", priceUsd: 18_888, miles: 12_000 },
  { key: "VIN2", year: 2026, make: "Mitsubishi", model: "Outlander Sport", priceUsd: 19_450, miles: 9_000 },
  { key: "VIN3", year: 2022, make: "Honda", model: "Insight", priceUsd: 15_000, miles: 96_027 },
];
const slots = new Map([
  ["car_1", "VIN1"],
  ["car_2", "VIN2"],
  ["car_3", "VIN3"],
]);
const m = carMentions(cars);

describe("graph slot names", () => {
  it("names a car by year, make and model, with the ask only when two cars are alike", () => {
    expect(m.get("VIN3")).toBe("the 2022 Honda Insight");
    expect(m.get("VIN1")).toBe("the $18,888 2026 Mitsubishi Outlander Sport");
    const same = carMentions([cars[0]!, { ...cars[1]!, priceUsd: 18_888 }]);
    expect(same.get("VIN2")).toBe("the $18,888 2026 Mitsubishi Outlander Sport with 9,000 mi");
  });

  it("replaces slots in any case, at a sentence start, after an article and in a possessive", () => {
    expect(nameGraphSlots("Car_3 edges out car_1 on price.", slots, m)).toBe(
      "The 2022 Honda Insight edges out the $18,888 2026 Mitsubishi Outlander Sport on price.",
    );
    expect(nameGraphSlots("car_2's low estimate misses the target; the car_3 clears it.", slots, m)).toBe(
      "The $19,450 2026 Mitsubishi Outlander Sport's low estimate misses the target; the 2022 Honda Insight clears it.",
    );
    expect(nameGraphSlots("Compared with the pick (car_3), it is cheaper.", slots, m)).toBe(
      "Compared with the pick (the 2022 Honda Insight), it is cheaper.",
    );
  });

  it("never guesses: a slot outside the map becomes 'another car'", () => {
    expect(nameGraphSlots("Better than car_5.", slots, m)).toBe("Better than another car.");
  });

  it("does not repeat the car's name when the sentence already describes it", () => {
    expect(nameGraphSlots("car_3 is a 2022 Honda Insight EX listed at $15,000.", slots, m)).toBe(
      "This car is a 2022 Honda Insight EX listed at $15,000.",
    );
  });
});
