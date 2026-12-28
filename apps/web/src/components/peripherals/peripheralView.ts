import { useAuthStore } from '../../stores/auth';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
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

/** The address of a policy: the policies tab with that one open, and with the filters of `list` when it stands in that list. */
export const policyHash = (policyId: string, list = '#policies') => {
  const hash = writeHashKeys(list || '#policies', { policy: [policyId] }, PERIPHERAL_TABS);
  return parseHashGrammar(hash, PERIPHERAL_TABS).tab ? hash : `#policies&${hash.slice(1)}`;
};

/** Who may change a policy: a partner-wide one asks for more than the permission. */
export function useMayChangePolicy(): { mayWrite: boolean; mayChange: (policy: Pick<PeripheralPolicy, 'orgId'>) => boolean } {
  const mayWrite = usePermissions().can('organizations', 'write');
  const partnerWide = useAuthStore((s) => s.user?.canManagePartnerWide !== false);
  return { mayWrite, mayChange: (policy) => mayWrite && (policy.orgId !== null || partnerWide) };
}
