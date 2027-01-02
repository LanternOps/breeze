import { useCallback } from 'react';
import type { FlowSummaryDto } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { useAuthStore } from '../../stores/auth';

/**
 * Whether the viewer may change a flow, as far as its owner decides it: one for
 * all organizations is changed only by a partner or system viewer who may
 * manage partner-wide state (`canManagePartnerWide` absent = capable). UX only:
 * the API re-checks, and the permission is asked for separately.
 */
export function useMayChangeFlow(): (flow: Pick<FlowSummaryDto, 'ownerScope'>) => boolean {
  const jwt = useJwtClaims();
  const scope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const partnerWide = (scope === 'partner' || scope === 'system') && canManagePartnerWide !== false;
  return useCallback(({ ownerScope }) => ownerScope !== 'partner' || partnerWide, [partnerWide]);
}
