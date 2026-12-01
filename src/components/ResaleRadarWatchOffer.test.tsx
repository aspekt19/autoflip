// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { ResaleRadarWatchOffer } from "./ResaleRadarWatchOffer";

afterEach(() => cleanup());

/** Live Flip 16: "No car reached $1,500 profit this time" sat next to an Inspect-first pick with an unknown profit. */
describe("the Deal Radar offer on a Flip result says what the result showed", () => {
  it("a pick with an unknown profit: unknown, not missed", () => {
    render(<ResaleRadarWatchOffer sessionId="s" targetProfitUsd={1500} pickProfitUsd={null} hasPick />);
    expect(screen.getByText(/The pick's profit could not be calculated, so whether it reaches \$1,500 is unknown\./)).toBeInTheDocument();
    expect(screen.queryByText(/No car reached/)).toBeNull();
  });
  it("a pick below the target; no pick; a pick that reaches it", () => {
    const { rerender } = render(<ResaleRadarWatchOffer sessionId="s" targetProfitUsd={1500} pickProfitUsd={900} hasPick />);
    expect(screen.getByText(/The pick's calculated profit is below \$1,500\./)).toBeInTheDocument();
    rerender(<ResaleRadarWatchOffer sessionId="s" targetProfitUsd={1500} pickProfitUsd={null} hasPick={false} />);
    expect(screen.getByText(/No car was published this time\./)).toBeInTheDocument();
    rerender(<ResaleRadarWatchOffer sessionId="s" targetProfitUsd={1500} pickProfitUsd={2100} hasPick />);
    expect(screen.queryByText(/is below \$|is unknown\.|No car/)).toBeNull();
  });
});
