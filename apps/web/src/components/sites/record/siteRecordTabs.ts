import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { hasPermission } from '@/lib/permissions';
import type { Permission } from '@/stores/auth';

/**
 * The site record's tab registry (#14515, spec 2026-12-19 §4.1).
 *
 * Declaration order is render order: `visibleTabs` filters, it never reorders.
 */
export const SITE_RECORD_TABS = ['overview', 'devices', 'policies', 'details'] as const;

export type SiteRecordTab = (typeof SITE_RECORD_TABS)[number];

type Grant = { resource: PermissionResource; action: PermissionAction };

/**
 * Grants that unlock each tab, ANY-of. An EMPTY array means "no extra grant",
 * not "ungated": reaching the record at all needs `sites:read`, and Overview
 * and Details are served by that same read. Every tab has an entry so a tab
 * added later cannot become ungated by omission (pinned by a test).
 *
 * Devices and Policies read device lists and `assignments/target`, both of
 * which the API gates on `devices:read`.
 */
export const TAB_PERMISSION: Record<SiteRecordTab, ReadonlyArray<Grant>> = {
  overview: [],
  devices: [{ resource: 'devices', action: 'read' }],
  policies: [{ resource: 'devices', action: 'read' }],
  details: [],
};

const TAB_IDS = new Set<string>(SITE_RECORD_TABS);

/**
 * `'#devices'` / `'devices'` → `'devices'`; a list's own `&key=value` hash keys
 * and a nested `/selection` keep the owning tab; anything else → undefined.
 */
export function tabFromHash(hash: string): SiteRecordTab | undefined {
  const raw = hash.replace(/^#/, '').split(/[/&]/)[0] ?? '';
  return TAB_IDS.has(raw) ? (raw as SiteRecordTab) : undefined;
}

/**
 * Which tabs this user sees, in declaration order. `permissions` is undefined
 * while `/users/me` is in flight; gated tabs stay hidden until it resolves
 * rather than appearing and vanishing.
 */
export function visibleTabs(permissions: Permission[] | undefined): SiteRecordTab[] {
  return SITE_RECORD_TABS.filter((tab) => {
    const grants = TAB_PERMISSION[tab];
    if (grants.length === 0) return true;
    return grants.some((g) => hasPermission(permissions, g.resource, g.action));
  });
}
