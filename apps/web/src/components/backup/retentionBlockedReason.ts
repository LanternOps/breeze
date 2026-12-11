/**
 * What keeps retention from removing a snapshot, as `retentionBlockedReason`
 * on GET /backup/snapshots reports it.
 */
export type RetentionBlockedReason = 'legal_hold' | 'policy_legal_hold' | 'immutable_until' | 'last_restorable';

const MESSAGE_KEYS: Record<RetentionBlockedReason, string> = {
  legal_hold: 'retentionBlocked.legalHold',
  policy_legal_hold: 'retentionBlocked.policyLegalHold',
  immutable_until: 'retentionBlocked.immutable',
  last_restorable: 'retentionBlocked.lastRestorePoint',
};

/** The `backup` namespace key of the sentence for a reason; a reason this build does not know gets a generic one. */
export function retentionBlockedMessageKey(reason: string): string {
  return (MESSAGE_KEYS as Record<string, string | undefined>)[reason] ?? 'retentionBlocked.unknown';
}
