import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { ObjectAction } from '../../shared/list/types';
import type { SoftwareTitleActionContext } from './registry';
import { titleKeyFromRowId, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

/** "Create Policy": opens the software policy editor with the title as a blocklist entry. */
export function useCreatePolicyTitleAction(ctx: SoftwareTitleActionContext): {
  actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[];
} {
  const { t } = useTranslation('policies');
  const { openPolicies } = ctx;
  const actions = useMemo<ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[]>(
    () => [
      {
        id: 'createPolicy',
        label: t('software.softwareInventory.createPolicy'),
        permission: 'devices:write',
        appliesTo: () => true,
        surfaces: ['row'],
        run: async (targets) => {
          if (targets.mode !== 'ids') throw new Error('Create policy takes one title');
          for (const id of targets.ids) {
            const { name, vendor } = titleKeyFromRowId(id);
            openPolicies({ name, vendor: vendor || undefined, mode: 'blocklist' });
          }
        },
      },
    ],
    [t, openPolicies],
  );
  return { actions };
}
