import type { TFunction } from 'i18next';
import { formatDate } from '@/lib/dateTimeFormat';

export function formatPatchRelativeTime(isoString: string, t: TFunction<'patches'>): string {
  const date = new Date(isoString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return t('patches:patchComplianceView.relative.justNow');
  if (diffMins < 60) return t('patches:patchComplianceView.relative.minutesAgo', { count: diffMins });
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return t('patches:patchComplianceView.relative.hoursAgo', { count: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return t('patches:patchComplianceView.relative.daysAgo', { count: diffDays });
  return formatDate(date);
}

export function formatLastActivity(installed: string | null | undefined, scanned: string | null | undefined, t: TFunction<'patches'>): { label: string; tooltip: string } {
  const inst = installed ? new Date(installed).getTime() : 0;
  const scan = scanned ? new Date(scanned).getTime() : 0;
  if (!inst && !scan) {
    return {
      label: t('patches:patchComplianceView.emptyValue'),
      tooltip: t('patches:patchComplianceView.activity.noActivity'),
    };
  }
  if (inst >= scan) {
    const label = formatPatchRelativeTime(installed!, t);
    return {
      label: t('patches:patchComplianceView.activity.installed', { time: label }),
      tooltip: scanned
        ? t('patches:patchComplianceView.activity.lastScanned', { time: formatPatchRelativeTime(scanned, t) })
        : t('patches:patchComplianceView.activity.noScan'),
    };
  }
  const label = formatPatchRelativeTime(scanned!, t);
  return {
    label: t('patches:patchComplianceView.activity.scanned', { time: label }),
    tooltip: installed
      ? t('patches:patchComplianceView.activity.lastInstalled', { time: formatPatchRelativeTime(installed, t) })
      : t('patches:patchComplianceView.activity.noInstall'),
  };
}
