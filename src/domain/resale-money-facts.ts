import type { ResaleCandidatePnl } from "./resale-pnl";
import { resaleMaxAskUsd } from "./resale-chat-card";
import type { MoneyFacts } from "./prose-money-check";

/** The figures our software computed for one flip candidate, by the meaning prose may give them (all at the ask). */
export function resaleMoneyFacts(row: ResaleCandidatePnl): MoneyFacts {
  const l = row.listing;
  const allIn =
    Number.isFinite(row.askingUsd) && row.salesTaxUsd != null && row.titleFeeAssumptionUsd != null && row.reconUsd != null
      ? row.askingUsd + row.salesTaxUsd + row.titleFeeAssumptionUsd + row.reconUsd
      : null;
  return {
    key: row.vin.toUpperCase(),
    car: `${l.year} ${l.make} ${l.model}${l.trim ? ` ${l.trim}` : ""}`,
    values: {
      ask: [row.askingUsd],
      max_buy: [resaleMaxAskUsd(row)],
      resale: [row.resaleLowUsd, row.resaleMidUsd, row.resaleHighUsd],
      profit: [row.profitLowUsd, row.profitMidUsd, row.profitHighUsd, row.rankingProfitMidUsd],
      target: [row.targetProfitUsd],
      sales_tax: [row.salesTaxUsd],
      fees: [row.titleFeeAssumptionUsd],
      repairs: [row.reconUsd],
      all_in: [allIn],
    },
  };
}
