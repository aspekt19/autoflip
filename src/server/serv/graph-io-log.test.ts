import { describe, expect, it } from "vitest";
import { clipGraphReply, graphRequestShape, toolCallLog } from "./graph-io-log";

describe("graphRequestShape", () => {
  it("logs field names and sizes, not the brief or the cars", () => {
    const request = {
      confirmed_brief: "Shopper CONFIRMED the search brief:\nBudget: $30,000",
      cars: [{ vin: "3GKALMEG2TL267368", asking_price: 28995 }],
      judgments: [],
      check_evidence: [],
    };
    const shape = graphRequestShape(
      JSON.stringify({
        task: "find_shortlist",
        request: JSON.stringify(request),
        reply_format: "Finish the run by calling exactly one of submit_picks or submit_nothing_fits.",
      }),
    );
    expect(shape.task).toBe("find_shortlist");
    expect(shape.requestFields).toMatch(/confirmed_brief:string:/);
    expect(shape.requestFields).toMatch(/cars:array:1/);
    expect(shape.requestFields).toMatch(/judgments:array:0/);
    expect(shape.requestFields).not.toMatch(/3GKALMEG2TL267368/);
    expect(shape.requestFields).not.toMatch(/30,000|28995/);
  });
});

describe("clipGraphReply", () => {
  it("redacts secret-like tokens and cuts a long reply", () => {
    expect(clipGraphReply("Bearer sk-test-aaaaaaaa", 80)).toMatch(/\[redacted\]/i);
    const long = "x".repeat(2_500);
    expect(clipGraphReply(long).endsWith("characters]")).toBe(true);
    expect(clipGraphReply(long).length).toBeLessThan(2_500);
  });
});

describe("toolCallLog", () => {
  it("names the tool and its argument keys, not a long args dump", () => {
    expect(
      toolCallLog([
        { name: "submit_nothing_fits", arguments: JSON.stringify({ reason: "Expected cars and judgments arrays." }) },
      ]),
    ).toMatch(/^submit_nothing_fits\{reason\}:\d+$/);
  });
});
