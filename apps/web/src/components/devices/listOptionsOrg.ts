/**
 * The organization a device list's filter options are read for (#14214).
 *
 * A list pinned to one organization (an organization record's Devices tab)
 * reads its rows for that organization, whatever the organization switcher
 * points at. Its filter toolbar offers custom fields, device groups and saved
 * filters, and those must belong to the same organization as the rows.
 * `DeviceListView` provides the organization from its own `context`, so the
 * list's scope is the one source for its rows and its options. A list over all
 * organizations while the switcher names one gets `EVERY_ORGANIZATION`: its
 * reads name no organization, as its rows do not. A list whose scope is the
 * switcher's (the Devices page) and a toolbar outside a list get `null`: their
 * reads run in the switcher's scope.
 */
import { createContext, useContext } from 'react';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { EVERY_ORGANIZATION, optionsOrgOverride } from '../../lib/deviceList/optionsOrg';

export const ListOptionsOrgContext = createContext<string | null>(null);

/** The organization the list's options are read for, or `EVERY_ORGANIZATION`; `null` = the switcher's scope. */
export function useListOptionsOrgId(): string | null {
  return useContext(ListOptionsOrgContext);
}

/**
 * What a list's options are read for, when it is not the switcher's scope: the
 * list's own organization, or every organization for a list over all of them.
 */
export function listOptionsOrgId(context: DeviceListContext, switcherOrgId: string | null): string | null {
  if (context.scope === 'all') return switcherOrgId === null ? null : EVERY_ORGANIZATION;
  return context.orgId !== switcherOrgId ? context.orgId : null;
}

/** `fetchWithAuth` options that run a read in `orgId`, or none to use the switcher's scope. */
export function optionsOrgInit(orgId: string | null): { orgIdOverride: string | null } | undefined {
  return orgId ? { orgIdOverride: optionsOrgOverride(orgId) } : undefined;
}
