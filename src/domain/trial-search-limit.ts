/**
 * The test-mode search-session limit and its buyer copy, in one place so the page notice and the API's 403 message
 * cannot drift (live 3 Dec: the page said "up to 2" while the API said "12", because the account had 10 granted).
 * Safe to import from client components.
 */
export const TRIAL_SEARCH_LIMIT_PER_ACCOUNT = 2;
export const TRIAL_SEARCH_CONTACT_EMAIL = "gerassyk@gmail.com";

/** Page notice: states the default every account starts with and that an account may have been given more. */
export function trialSearchNoticeText(): string {
  return `Each account starts with ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT} new Find or Resale search sessions in total (combined, not ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT} each) while Lemonless is in test mode. Extra sessions can be granted to an account, so yours may be higher. Need additional access or want to share feedback? Email`;
}

/** API message once an account has used all its sessions; `limit` is that account's own total (default plus grants). */
export function trialSearchLimitMessage(limit: number): string {
  const grants =
    limit > TRIAL_SEARCH_LIMIT_PER_ACCOUNT
      ? ` (the default is ${TRIAL_SEARCH_LIMIT_PER_ACCOUNT}; ${limit - TRIAL_SEARCH_LIMIT_PER_ACCOUNT} more were granted to this account)`
      : "";
  return `You've reached the temporary limit of ${limit} Find or Resale search sessions per account${grants} (combined) while Lemonless is in test mode. For additional access or to share feedback, email ${TRIAL_SEARCH_CONTACT_EMAIL}.`;
}
