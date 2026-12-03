import { TRIAL_SEARCH_CONTACT_EMAIL, trialSearchNoticeText } from "@/domain/trial-search-limit";

export function TrialSearchNotice() {
  return (
    <p className="hint" role="note">
      <strong>Test mode limit:</strong> {trialSearchNoticeText()} <strong>{TRIAL_SEARCH_CONTACT_EMAIL}</strong>.
    </p>
  );
}
