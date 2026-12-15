import { useTranslation } from 'react-i18next';

/**
 * Marks a partner-wide device group (no owning organization). A leaf module
 * with no store imports, so pickers outside the device pages can show it.
 */
export function AllOrgsBadge({ groupId }: { groupId: string }) {
  const { t } = useTranslation('devices');
  return <span data-testid={`group-owner-badge-${groupId}`} className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{t('partnerGroups.allOrgs')}</span>;
}
