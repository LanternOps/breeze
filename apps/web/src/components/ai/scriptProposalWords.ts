/** What the reviewer recommends, in words. */
export const REVIEW_VERDICT_KEY: Record<string, string> = {
  approve: 'ai:scriptProposal.reviewVerdictApprove',
  changes: 'ai:scriptProposal.reviewVerdictChanges',
  reject: 'ai:scriptProposal.reviewVerdictReject',
};

/** Whole minutes remaining until `iso`, floored at `0m` once it has passed. */
export function formatRemaining(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  const minutes = Math.max(0, Math.floor(ms / 60000));
  return `${minutes}m`;
}
