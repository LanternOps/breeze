/**
 * The approval history of AI governance, with the entry of one action request
 * open: `/ai-risk#approvals&intent=<id>`. Without an id, the tab.
 */
export const approvalEntryHref = (intentId: string | null): string =>
  `/ai-risk#approvals${intentId ? `&intent=${encodeURIComponent(intentId)}` : ''}`;
