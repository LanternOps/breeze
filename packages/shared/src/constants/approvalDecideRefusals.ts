/**
 * The `reason` an approval decide's 410 "Expired" answer carries when the
 * request closed because the thing it was for (a PAM elevation, a diagnostic
 * read grant or an AI tool execution) was removed. The 409 answer for such a
 * request after the expiry reaper set it to 'expired' carries it too. An
 * ordinary expiry carries no `reason`. Shared by the API, which sets it, and
 * the web client, which shows a specific message for it. Leaf module, no
 * imports.
 */
export const APPROVAL_TARGET_REMOVED_REASON = 'target_removed' as const;
