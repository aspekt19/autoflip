/**
 * Shopper-facing sentence for one SERV graph, used on Find, Resale, Radar and Check trails and in the decision
 * journal. One table for both, so a graph added to the chain cannot show a trail row without a sentence
 * (F_SCREEN did: its rows read "; new run." on the run page).
 */
export function graphTrailSentence(graphName: string | null | undefined): string | null {
  switch ((graphName ?? "").trim().toUpperCase()) {
    case "F_INTAKE":
    case "R_INTAKE":
      return "SERV took in the brief and confirmed the search limits.";
    case "F_SEARCH":
    case "R_SEARCH":
      return "SERV planned the inventory searches and gathered matching listings.";
    case "F_TRIAGE":
    case "R_TRIAGE":
    case "D_TRIAGE":
      return "SERV chose which matching cars were worth a careful review.";
    case "F_SCREEN":
    case "F_SHORTLIST":
    case "R_SCREEN":
      return "SERV screened the eligible cars before the final review.";
    case "F_DECIDE":
    case "R_DECIDE":
      return "The review graph made the final decision.";
    case "D_ALERT":
      return "SERV decided whether a watched car is worth an alert.";
    case "C_CHECK":
      return "SERV reviewed this car and made the Check decision.";
    default:
      return null;
  }
}
