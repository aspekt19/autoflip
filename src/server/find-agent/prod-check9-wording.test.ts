import { describe, expect, it } from "vitest";
import { briefForConfirmation, formatShopperBriefCard, type ShopperBrief } from "@/domain/shopper-brief";
import { lowercaseMidSentenceThisYear } from "@/domain/buyer-text";
import { plainDecisionEngineText } from "@/domain/find-buyer-copy";
import {
  graphCarLabel,
  polishPublishedReason,
  resolveFindDecideGraphSlots,
} from "@/server/find-decide-graph-input";
import fixture from "./fixtures/prod-check9-288b611f.json";

/**
 * Prod check 9 (run 288b611f, 2026-11-28 13:48 Europe/Kirov). Evidence from the
 * persisted session (31d8558f), not a guess:
 *
 * - The graph wrote: "At the same $13,995 ask, this Sentra has 20,791 miles…; car_4 has fewer miles…"
 *   rewriteAmbiguousPickMention always inserted a capital "This <label>", so the published reason
 *   read "At the same $13,995 ask, This 2025 Nissan Sentra ($13,995, 20,791 mi)…". The "same ask"
 *   referred to another shortlisted Sentra at $13,995 (…312167, 48,119 mi) without naming it.
 * - SERV put "Please confirm this radius and provide a Dallas-area ZIP code" in brief.notes.
 *   Confirm copied pendingBrief as-is, so the question still showed on the confirmed card.
 */

const PICK = fixture.pickKey;
const SAME_ASK = "3N1AB8CV5SY312167";
const CAR4 = "3N1AB8CV7SY400105";

describe("prod check 9 wording (288b611f)", () => {
  it("names the pick mid-sentence in lowercase and names the visible same-ask car", () => {
    const labels = new Map(
      fixture.shortlist.map((row) => [row.key, graphCarLabel(row)] as const),
    );
    const payload = {
      decide: { pickKey: PICK, confidenceWhy: fixture.graphRawReason, reasons: [] },
      challenge: { agree: true, issues: [] },
    };
    const out = resolveFindDecideGraphSlots(payload, new Map(Object.entries(fixture.slotToKey)), labels, fixture.shortlist)!;
    const why = (out.decide as { confidenceWhy: string }).confidenceWhy;
    expect(why).not.toMatch(/ask, This /);
    expect(why).toContain("this 2025 Nissan Sentra ($13,995, 20,791 mi)");
    expect(why).toContain("At the same $13,995 ask as the 2025 Nissan Sentra (48,119 mi)");
    expect(why).toContain("2025 Nissan Sentra ($14,750, 9,354 mi)");
    expect(why).not.toContain("car_4");
    expect(why).not.toMatch(/This 2025 Nissan Sentra \(\$13,995, 20,791 mi\) has 20,791 miles/);
    // Decision and meaning stay the same: pick, accident, and the lower-mile alternative.
    expect(why).toMatch(/reported accident/i);
    expect(why).toMatch(/fewer miles/i);
    expect((out.decide as { pickKey: string }).pickKey).toBe(PICK);
  });

  it("drops a same-ask phrase when that other car is not on the shortlist", () => {
    const visible = fixture.shortlist.filter((row) => row.key !== SAME_ASK);
    const why = polishPublishedReason(fixture.publishedReasonBeforeFix, { pickKey: PICK, visible });
    expect(why).not.toMatch(/At the same \$13,995 ask/i);
    expect(why.startsWith("This 2025 Nissan Sentra ($13,995, 20,791 mi)")).toBe(true);
    expect(why).toContain("2025 Nissan Sentra ($14,750, 9,354 mi)");
  });

  it("fixes the stored mid-sentence capital when the existing run is re-rendered", () => {
    const shown = plainDecisionEngineText(fixture.publishedReasonBeforeFix);
    expect(shown).toContain("At the same $13,995 ask, this 2025 Nissan Sentra ($13,995, 20,791 mi)");
    expect(shown).not.toMatch(/ask, This 2025/);
    expect(lowercaseMidSentenceThisYear(fixture.publishedReasonBeforeFix)).toBe(shown);
  });

  it("keeps the question on a pending brief and strips it once the brief is confirmed", () => {
    const brief = fixture.confirmedBrief as ShopperBrief;
    const pending = formatShopperBriefCard(brief);
    expect(pending).toContain("Please confirm this radius and provide a Dallas-area ZIP code");
    expect(pending).toContain("Search within 50 miles of Dallas, TX.");

    const confirmed = formatShopperBriefCard(brief, { confirmed: true });
    expect(confirmed).toContain("Search within 50 miles of Dallas, TX.");
    expect(confirmed).not.toMatch(/Please confirm this radius/i);
    expect(confirmed).not.toMatch(/provide a Dallas-area ZIP/i);

    const stored = briefForConfirmation(brief);
    expect(stored.notes).toBe("Search within 50 miles of Dallas, TX.");
    expect(stored.summary).toBe(brief.summary);
  });
});
