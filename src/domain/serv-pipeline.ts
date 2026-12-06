/**
 * Public pipeline map for the "Where SERV runs" page.
 * Execution evidence is shown separately from this implementation map.
 */

export type ServPipelineStep = {
  id: string;
  surface: "Find" | "Check" | "Resale" | "Deal Radar" | "Report";
  name: string;
  by: "SERV" | "code";
  detail: string;
};

export const PIPELINE_STEPS: readonly ServPipelineStep[] = [
  {
    id: "find_intake",
    surface: "Find",
    name: "Intake and brief confirmation (F_INTAKE)",
    by: "SERV",
    detail: "A graph interprets the shopper's note, asks for missing material details, and submits a structured brief for the shopper to confirm before inventory search.",
  },
  {
    id: "find_search",
    surface: "Find",
    name: "Search planning (F_SEARCH)",
    by: "SERV",
    detail: "A graph chooses when to search inventory and which filters to use, and may ask for market-comparison evidence. Code runs each tool call it asks for.",
  },
  {
    id: "find_execute",
    surface: "Find",
    name: "Provider lookups, arithmetic and hard limits",
    by: "code",
    detail: "Runs the requested tools, normalizes provider results, records source provenance, and enforces the hard limits in the confirmed brief (budget, distance, VIN validity).",
  },
  {
    id: "find_triage",
    surface: "Find",
    name: "Which cars go on (F_TRIAGE)",
    by: "SERV",
    detail: "Runs only when more cars pass the hard limits than the review capacity. A graph picks which cars are reviewed; code does not rank them. When the set already fits, this step is skipped.",
  },
  {
    id: "find_screen",
    surface: "Find",
    name: "Screening with public-record evidence (F_SCREEN)",
    by: "SERV",
    detail: "After code runs the free public-record checks the graph asked for, a graph screens the cars and names the ones worth a final decision, each with a reason.",
  },
  {
    id: "find_settle",
    surface: "Find",
    name: "Terminal decision (F_DECIDE)",
    by: "SERV",
    detail: "A graph chooses the pick, or says nothing fits, from code-computed facts. Code checks the submitted VINs and figures before the result is delivered.",
  },
  {
    id: "check_price",
    surface: "Check",
    name: "Lookups and price calculations",
    by: "code",
    detail: "Reads the listing, decodes the VIN, queries recall, complaint, crash-rating and fuel-economy sources, and computes the market-price context from comparable asking prices.",
  },
  {
    id: "check_verdict",
    surface: "Check",
    name: "Check decision (C_CHECK)",
    by: "SERV",
    detail: "A graph reviews the calculated facts and gives the verdict. Dollar amounts remain those computed by the application.",
  },
  {
    id: "resale_plan",
    surface: "Resale",
    name: "Intake and search planning (R_INTAKE, R_SEARCH)",
    by: "SERV",
    detail: "Graphs confirm the flip brief and choose the inventory searches. Code runs the searches.",
  },
  {
    id: "resale_pnl",
    surface: "Resale",
    name: "Acquisition and resale economics",
    by: "code",
    detail: "Calculates taxes, fees, title costs, reconditioning allowance, expected resale and profit; the graphs receive these figures rather than inventing them. Unknown inputs stay unknown.",
  },
  {
    id: "resale_pick",
    surface: "Resale",
    name: "Triage, screening and decision (R_TRIAGE, R_SCREEN, R_DECIDE)",
    by: "SERV",
    detail: "R_TRIAGE runs when the set is over the review capacity, R_SCREEN when more than five cars remain, and R_DECIDE makes the final call from the code-computed figures.",
  },
  {
    id: "radar_price_gate",
    surface: "Deal Radar",
    name: "Price-evidence calculation",
    by: "code",
    detail: "Calculates comparable-price evidence for new or changed inventory on a saved watch. Candidates without enough verified price evidence are not sent on for an alert decision.",
  },
  {
    id: "radar_judge",
    surface: "Deal Radar",
    name: "Triage and alert decision (D_TRIAGE, D_ALERT)",
    by: "SERV",
    detail: "D_TRIAGE picks which candidates are reviewed and D_ALERT decides whether to alert or skip. A failed or unusable review creates no alert.",
  },
  {
    id: "report_gates",
    surface: "Report",
    name: "Safety and consistency gates",
    by: "code",
    detail: "Checks hard safety conditions, title evidence and VIN/listing consistency before a suggested action can be shown.",
  },
] as const;
