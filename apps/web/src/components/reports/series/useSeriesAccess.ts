import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '../../../stores/auth';

/**
 * Why this person may not change or delete a multi-org report, or null. The
 * routes (`routes/reports/series.ts`) ask for `reports:write` / `reports:delete`
 * and for access to all organizations. Not said while the grants are being read.
 */
export function useSeriesAccess(): { writeReason: string | null; deleteReason: string | null } {
  const { t } = useTranslation('reports');
  const { permissions, can } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const reason = (action: 'write' | 'delete') => {
    if (!canManagePartnerWide) return t('reports.reportActions.locked.allOrganizations');
    return permissions !== undefined && !can('reports', action) ? t('reports.reportActions.locked.permission') : null;
  };
  return { writeReason: reason('write'), deleteReason: reason('delete') };
}
