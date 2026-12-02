import { describe, expect, it } from "vitest";
import {
  buildRadarGuardInput,
  normalizeRadarGuardRequest,
  radarGuardWatchesFromSearches,
  RADAR_GUARD_REPLY_FORMAT,
  RADAR_GUARD_TASK,
} from "./graph-radar-guard-request";
import { decodeGraphReplyFormat, validateTaskGraphInput } from "./graph-task-input";

describe("radar_guard request shape", () => {
  it("builds task=radar_guard, watches JSON, and reply_format allow or block", () => {
    const watches = radarGuardWatchesFromSearches([
      {
        id: "w1",
        name: "Dallas SUVs",
        mode: "personal",
        criteria: { zip: "75201", priceMax: 20_000, freeText: "family SUV under 20k" },
      },
    ]);
    expect(watches).toEqual([
      {
        id: "w1",
        label: "Dallas SUVs",
        mode: "personal",
        zip: "75201",
        budget: 20_000,
        brief: "family SUV under 20k",
      },
    ]);
    const input = buildRadarGuardInput(watches);
    expect(input.task).toBe(RADAR_GUARD_TASK);
    expect(JSON.parse(input.request)).toEqual({ watches });
    expect(decodeGraphReplyFormat(input.reply_format)).toBe(RADAR_GUARD_REPLY_FORMAT);
    expect(validateTaskGraphInput(input)).toEqual([]);
  });

  it("keeps an already structured watches payload and wraps plain text as one brief", () => {
    const structured = JSON.stringify({ watches: [{ id: "w1", label: "A", mode: "personal", zip: "75201", budget: 1, brief: "" }] });
    expect(normalizeRadarGuardRequest(structured)).toBe(structured);
    expect(JSON.parse(normalizeRadarGuardRequest("Dallas SUVs personal 75201 20000"))).toEqual({
      watches: [{ id: "scan", label: "", mode: "", zip: "", budget: null, brief: "Dallas SUVs personal 75201 20000" }],
    });
  });
});
