/**
 * Stored "Not reviewed" copy from earlier Radar checks can claim the review "did not finish"
 * and "will retry on next Check" even when the review was never started, or after a later
 * check already ran. Rewrite that legacy wording; never invent a new verdict.
 */
export function honestRadarNotReviewedWhy(why: string, retryScheduled: boolean): string {
  let text = why.trim();
  text = text.replace(
    /Not reviewed\s*[—-]\s*SERV verdict_decide did not finish\s*\(will retry on next Check\)\.?\s*/gi,
    "Not reviewed — the review step did not run on that check. ",
  );
  text = text.replace(/\s*\(will retry on next Check\)/gi, "");
  text = text.replace(/;\s*will retry on next Check/gi, "");
  if (!retryScheduled) {
    text = text.replace(/\s*will retry on next Check\.?/gi, "");
  }
  return text.replace(/\s+/g, " ").trim();
}
