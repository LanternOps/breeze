import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';

/** `locked`: the flag is set, and the reader may set one but not take it away. It stays, as a state. */
export type FlagAccess = 'none' | 'locked' | 'open';

/**
 * What the reader may do with the review flag of a conversation, as it stands:
 * setting it asks for organizations:write, taking it away also for partner or
 * system scope. `none` while that is not known yet. UX only: the routes check again.
 */
export function useMayFlagConversation(isFlagged: boolean): FlagAccess {
  const { can } = usePermissions();
  const session = useJwtClaims();
  if (!can('organizations', 'write')) return 'none';
  if (!isFlagged) return 'open';
  if (session.status !== 'resolved') return 'none';
  return session.claims.scope === 'partner' || session.claims.scope === 'system' ? 'open' : 'locked';
}
