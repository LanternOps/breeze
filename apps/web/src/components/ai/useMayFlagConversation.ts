import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';

/**
 * Whether the reader may press the review flag of a conversation, as it stands:
 * setting it asks for organizations:write, taking it away also for partner or
 * system scope. False while either is not known yet. UX only: the routes check again.
 */
export function useMayFlagConversation(isFlagged: boolean): boolean {
  const { can } = usePermissions();
  const session = useJwtClaims();
  if (!can('organizations', 'write')) return false;
  return !isFlagged || (session.status === 'resolved' && (session.claims.scope === 'partner' || session.claims.scope === 'system'));
}
