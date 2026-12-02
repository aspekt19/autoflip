import { describe, expect, it } from "vitest";
import { chooseRadarReviewRows } from "./radar-review-order";

const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
const codeRank = <T>(list: T[]) => [...list].reverse();

describe("chooseRadarReviewRows", () => {
  it("uses the triage graph's order when it answers", () => {
    const ranked = [rows[1]!, rows[0]!];
    const out = chooseRadarReviewRows({
      rows,
      graphConfigured: true,
      graphOnly: true,
      hasServKey: true,
      triage: { ok: true, ranked },
      codeRank,
    });
    expect(out).toEqual({ ranked, triageFailed: false, usedCodeRank: false });
  });

  it("reviews no car when the triage graph fails, and does not sort in code", () => {
    const out = chooseRadarReviewRows({
      rows,
      graphConfigured: true,
      graphOnly: true,
      hasServKey: true,
      triage: { ok: false, error: "502" },
      codeRank,
    });
    expect(out.ranked).toEqual([]);
    expect(out.triageFailed).toBe(true);
    expect(out.usedCodeRank).toBe(false);
  });

  it("does not use code ranking in graph-only mode when the triage graph is unset", () => {
    const out = chooseRadarReviewRows({
      rows,
      graphConfigured: false,
      graphOnly: true,
      hasServKey: true,
      triage: null,
      codeRank,
    });
    expect(out.ranked).toEqual([]);
    expect(out.triageFailed).toBe(true);
    expect(out.usedCodeRank).toBe(false);
    expect(out.note).toMatch(/graph-only/);
  });

  it("keeps the legacy code sort only when graphs are not the mode", () => {
    const out = chooseRadarReviewRows({
      rows,
      graphConfigured: false,
      graphOnly: false,
      hasServKey: false,
      triage: null,
      codeRank,
    });
    expect(out.usedCodeRank).toBe(true);
    expect(out.triageFailed).toBe(false);
    expect(out.ranked.map((row) => row.id)).toEqual(["c", "b", "a"]);
  });
});
