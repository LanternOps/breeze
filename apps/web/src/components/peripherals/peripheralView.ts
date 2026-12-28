import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';

export const PERIPHERAL_TABS = ['policies', 'activity'] as const;
export type PeripheralTab = (typeof PERIPHERAL_TABS)[number];

export interface PeripheralPolicy {
  id: string;
  /** null = partner-wide ("All organizations") policy (#2131) */
  orgId?: string | null;
  name: string;
  deviceClass: string;
  action: string;
  isActive: boolean;
  exceptions?: Array<Record<string, unknown>>;
  targetType?: string;
  targetIds?: { siteIds?: string[]; groupIds?: string[]; deviceIds?: string[] } | null;
  createdAt?: string;
}

/** The address of a policy: the policies tab with that one open. */
export const policyHash = (policyId: string) => `#policies&policy=${encodeURIComponent(policyId)}`;

/** Who may change a policy: a partner-wide one asks for more than the permission. */
export function useMayChangePolicy(): { mayWrite: boolean; mayChange: (policy: Pick<PeripheralPolicy, 'orgId'>) => boolean } {
  const mayWrite = usePermissions().can('organizations', 'write');
  const partnerWide = useAuthStore((s) => s.user?.canManagePartnerWide !== false);
  return { mayWrite, mayChange: (policy) => mayWrite && (policy.orgId !== null || partnerWide) };
}
