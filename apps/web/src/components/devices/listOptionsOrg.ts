/**
 * The organization a device list's filter options are read for (#14214).
 *
 * A list pinned to one organization (an organization record's Devices tab)
 * reads its rows for that organization, whatever the organization switcher
 * points at. Its filter toolbar offers custom fields, device groups and saved
 * filters, and those must belong to the same organization as the rows.
 * `DeviceListView` provides the organization from its own `context`, so the
 * list's scope is the one source for its rows and its options. A list whose
 * organization is the switcher's (the Devices page), a list over all
 * organizations, and a toolbar outside a list get `null`: their reads run in
 * the switcher's scope, as before.
 */
import { createContext, useContext } from 'react';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';

export const ListOptionsOrgContext = createContext<string | null>(null);

/** The organization the list's options are read for; `null` = the switcher's. */
export function useListOptionsOrgId(): string | null {
  return useContext(ListOptionsOrgContext);
}

/**
 * The organization a list's options are read for, when it is not the
 * switcher's: the list's own, when the list is scoped to one other than
 * `switcherOrgId`.
 */
export function listOptionsOrgId(context: DeviceListContext, switcherOrgId: string | null): string | null {
  return context.scope === 'org' && context.orgId !== switcherOrgId ? context.orgId : null;
}

/** `fetchWithAuth` options that run a read in `orgId`, or none to use the switcher's scope. */
export function optionsOrgInit(orgId: string | null): { orgIdOverride: string } | undefined {
  return orgId ? { orgIdOverride: orgId } : undefined;
}
