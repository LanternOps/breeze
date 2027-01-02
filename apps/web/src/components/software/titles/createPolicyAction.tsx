import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import type { ObjectAction } from '../../shared/list/types';
import { AddToPolicyDialog } from './AddToPolicyDialog';
import type { SoftwareTitleActionProvider } from './registry';
import { useSiteLimited } from './useSiteLimited';
import { titleKeyFromRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

/** The policy form draws every rule, so one opening takes a list a person can still read. */
export const POLICY_FORM_MAX_TITLES = 100;

/**
 * "Create Policy" opens the software policy editor with the titles as
 * blocklist entries, "Add to existing policy" opens the chosen policy with the
 * titles added (#15264). Neither writes: the editor is saved by the person.
 */
export const usePolicyEditorTitleActions: SoftwareTitleActionProvider = (ctx) => {
  const { t } = useTranslation('policies');
  const { openPolicies, scope, orgId, siteId } = ctx;
  const { can } = usePermissions();
  const siteLimited = useSiteLimited(orgId, siteId);
  const canWrite = can('devices', 'write') && !siteLimited;
  const [adding, setAdding] = useState<{ orgId: string; titles: SoftwareTitleKey[] } | null>(null);
  const actions = useMemo<ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[]>(() => {
    // No bulk action at all, so the list offers no ticks either.
    if (!canWrite) return [];
    const shared = {
      permission: 'devices:write',
      appliesTo: () => true as const,
      surfaces: ['row', 'bulk'] as Array<'row' | 'bulk'>,
      matching: false,
      maxTargets: POLICY_FORM_MAX_TITLES,
    };
    return [
      {
        ...shared,
        id: 'createPolicy',
        label: t('software.softwareInventory.createPolicy'),
        run: async (targets) => {
          if (targets.mode !== 'ids') throw new Error('Create policy takes ticked titles');
          openPolicies({ titles: targets.ids.map(titleKeyFromRowId), mode: 'blocklist' });
        },
      },
      {
        ...shared,
        id: 'addToPolicy',
        label: t('software.addToPolicy.action'),
        blockedReason: scope === 'all' ? t('software.softwareInventory.chooseOrganizationToChange') : undefined,
        run: async (targets) => {
          if (targets.mode !== 'ids' || !orgId) throw new Error('Add to policy takes ticked titles of one organization');
          setAdding({ orgId, titles: targets.ids.map(titleKeyFromRowId) });
        },
      },
    ];
  }, [t, openPolicies, scope, orgId, canWrite]);
  return {
    actions,
    // Another organization in the header: the titles are not of that one.
    element: adding && adding.orgId === orgId && (
      <AddToPolicyDialog
        orgId={adding.orgId}
        onClose={() => setAdding(null)}
        onChoose={(policyId) => {
          setAdding(null);
          openPolicies({ titles: adding.titles, policyId });
        }}
      />
    ),
  };
};
