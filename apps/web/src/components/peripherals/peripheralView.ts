import { useAuthStore } from '../../stores/auth';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { usePermissions } from '../../lib/permissions';
import { useSiteLimit } from '../../lib/siteLimit';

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

/** What an event says about a peripheral, and what an exception of a policy is matched with. */
export interface PeripheralIdentity {
  vendor?: string | null;
  product?: string | null;
  serialNumber?: string | null;
}
const IDENTITY = ['vendor', 'product', 'serialNumber'] as const;

/** The exception that allows this peripheral already, or -1. Matched as the agent does: every filled field, in any case, and `allow` said outright. */
export const allowedBy = (exceptions: PeripheralPolicy['exceptions'], peripheral: PeripheralIdentity): number =>
  (exceptions ?? []).findIndex((rule) => {
    const filled = IDENTITY.filter((key) => rule[key]);
    return rule.allow === true
      && filled.length > 0
      && !(rule.expiresAt && Date.parse(String(rule.expiresAt)) < Date.now())
      && filled.every((key) => String(rule[key]).toLowerCase() === (peripheral[key] ?? '').toLowerCase());
  });

/** The device classes that a peripheral of this reported type can be of; any class for a type that this page does not know. */
const CLASSES_OF: Record<string, string[]> = { usb: ['storage', 'all_usb'], bluetooth: ['bluetooth'] };

/** A policy in force on one device, as `GET /peripherals/devices/:id/effective` tells it: one for each device class. */
export interface PolicyInForce {
  id: string;
  name: string | null;
  source: string;
  deviceClass: string;
  action: string;
}

/** The policies in force that can block a peripheral of this type, each once. */
export const blockersOf = (inForce: PolicyInForce[], peripheralType: string): PolicyInForce[] =>
  [...new Map(inForce
    .filter(({ action, deviceClass }) => action === 'block' && (CLASSES_OF[peripheralType]?.includes(deviceClass) ?? true))
    .map((policy) => [policy.id, policy])).values()];

/** What an address shows: a tab, and on it a policy or none. */
export const viewOf = (hash: string) => {
  const { tab, params } = parseHashGrammar(hash, PERIPHERAL_TABS);
  return `${tab ?? 'policies'}/${params.policy?.[0] ?? ''}`;
};

/** The address of a policy: the policies tab with that one open, and with the filters of `list` when it stands in that list. */
export const policyHash = (policyId: string, list = '#policies') => {
  const hash = writeHashKeys(list || '#policies', { policy: [policyId] }, PERIPHERAL_TABS);
  return parseHashGrammar(hash, PERIPHERAL_TABS).tab ? hash : `#policies&${hash.slice(1)}`;
};

/** Who may change a policy: a partner-wide one asks for more than the permission, and nobody changes one whose access is limited to some sites. */
export function useMayChangePolicy(): { mayWrite: boolean; /** Known not to have the permission: not merely still being read. */ refused: boolean; /** Has the permission, but not for a whole organization. */ siteLimited: boolean; mayChange: (policy: Pick<PeripheralPolicy, 'orgId'>) => boolean } {
  const { permissions, can } = usePermissions();
  const permitted = can('organizations', 'write');
  const siteLimited = useSiteLimit() === 'limited' && permitted;
  const mayWrite = permitted && !siteLimited;
  const partnerWide = useAuthStore((s) => s.user?.canManagePartnerWide !== false);
  return { mayWrite, refused: permissions !== undefined && !permitted, siteLimited, mayChange: (policy) => mayWrite && (policy.orgId !== null || partnerWide) };
}
