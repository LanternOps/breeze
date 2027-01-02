import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';

/**
 * Whether the person may make Quick Support codes, the one rule of every
 * `/remote/support-sessions` route: `remote:access`, and a partner (or the
 * platform inside one), since the code hangs off the partner. `undefined`
 * while that is not known.
 */
export function useMayQuickSupport(): boolean | undefined {
  const { permissions, can } = usePermissions();
  const jwt = useJwtClaims();
  if (permissions && !can('remote', 'access')) return false;
  if (!permissions || jwt.status !== 'resolved') return undefined;
  const { scope, partnerId } = jwt.claims;
  return (scope === 'partner' || scope === 'system') && partnerId !== null;
}
