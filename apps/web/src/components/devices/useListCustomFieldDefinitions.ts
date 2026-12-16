/**
 * Custom field definitions for a device list's organization (#14214).
 *
 * `orgId` is the organization the list's options are read for
 * (`listOptionsOrg.ts`); `null`, or the switcher's own organization, reads the
 * shared cache in the switcher's scope, as every other surface does. Any other
 * organization is read for itself and cached by organization.
 */
import { useEffect } from 'react';
import { useOrgStore } from '../../stores/orgStore';
import {
  useCustomFieldDefinitionsStore,
  type CustomFieldDefinition,
} from '../../stores/customFieldDefinitions';
import { useListOptionsOrgId } from './listOptionsOrg';

const NONE: CustomFieldDefinition[] = [];

export function useCustomFieldDefinitionsFor(orgId: string | null): CustomFieldDefinition[] {
  const switcherOrgId = useOrgStore((s) => s.currentOrgId);
  // The switcher's own organization is the shared cache: same request, read once.
  const pinnedOrgId = orgId !== null && orgId !== switcherOrgId ? orgId : null;
  const switcherDefinitions = useCustomFieldDefinitionsStore((s) => s.definitions);
  const fetchForSwitcher = useCustomFieldDefinitionsStore((s) => s.fetchCustomFieldDefinitions);
  const pinned = useCustomFieldDefinitionsStore((s) => (pinnedOrgId ? s.byOrg[pinnedOrgId] : undefined));
  const fetchForOrg = useCustomFieldDefinitionsStore((s) => s.fetchCustomFieldDefinitionsForOrg);
  const pinnedRead = pinned !== undefined;

  useEffect(() => {
    if (pinnedOrgId === null) {
      void fetchForSwitcher();
      return;
    }
    // Absent = never read, or dropped by a scope change: read it (again). A
    // failed read stays failed until the next scope change, as the shared one does.
    if (!pinnedRead) void fetchForOrg(pinnedOrgId);
  }, [pinnedOrgId, pinnedRead, fetchForSwitcher, fetchForOrg]);

  if (pinnedOrgId === null) return switcherDefinitions;
  return pinned?.definitions ?? NONE;
}

/** The definitions for the organization of the list this component is in. */
export function useListCustomFieldDefinitions(): CustomFieldDefinition[] {
  return useCustomFieldDefinitionsFor(useListOptionsOrgId());
}
