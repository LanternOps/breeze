import { useCallback, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { useOrgStore } from '@/stores/orgStore';

/**
 * The click of a link to a page that reads the header's organization: it
 * switches to this one first (the pattern of OrgDevicesTab's "Add device").
 * A modified or middle click keeps the anchor's default.
 */
export function useSwitchToOrgFirst(orgId: string, orgName: string | undefined) {
  const { t } = useTranslation('organizations');
  return useCallback(
    (event: MouseEvent<HTMLAnchorElement>, destination?: string) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const href = destination ?? event.currentTarget.getAttribute('href');
      if (!href) return;
      event.preventDefault();
      if (useOrgStore.getState().currentOrgId === orgId) {
        void navigateTo(href);
        return;
      }
      void applyOrgSwitch(orgId, t('orgRecord.actions.workHereToast', { orgName: orgName ?? orgId }), href);
    },
    [orgId, orgName, t],
  );
}
