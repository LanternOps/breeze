/**
 * What keeps retention from removing a snapshot, as `retentionBlockedReason`
 * on GET /backup/snapshots reports it.
 */
export type RetentionBlockedReason = 'legal_hold' | 'policy_legal_hold' | 'immutable_until' | 'last_restorable' | 'last_complete';

const MESSAGE_KEYS: Record<RetentionBlockedReason, string> = {
  legal_hold: 'retentionBlocked.legalHold',
  policy_legal_hold: 'retentionBlocked.policyLegalHold',
  immutable_until: 'retentionBlocked.immutable',
  last_restorable: 'retentionBlocked.lastRestorePoint',
  last_complete: 'retentionBlocked.lastComplete',
};

/** The `backup` namespace key of the sentence for a reason; a reason this build does not know gets a generic one. */
export function retentionBlockedMessageKey(reason: string): string {
  return (MESSAGE_KEYS as Record<string, string | undefined>)[reason] ?? 'retentionBlocked.unknown';
}

/**
 * Whether to say why retention keeps the snapshot. A snapshot kept while a large
 * backup is saved in parts says so in place of its expiry, and that is the reason
 * it is kept past it.
 */
export function showsRetentionBlockedReason(snapshot: { retentionBlockedReason?: string | null; seedProtectedSince?: string | null }): boolean {
  const { retentionBlockedReason: reason, seedProtectedSince } = snapshot;
  return !!reason && !(seedProtectedSince && (reason === 'last_restorable' || reason === 'last_complete'));
}
