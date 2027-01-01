import { i18n } from '@/lib/i18n';

// apps/web/src/lib/scopeConfirmMessage.ts
//
// Composes a confirmation message that always names the target scope and count,
// so a tech can never fire a fleet action without seeing WHO it hits. The
// multi-org phrasing is intentionally heavier — acting across customers should
// read as a bigger deal.
export function scopeConfirmMessage({
  action,
  deviceCount,
  orgNames,
}: {
  action: string;
  deviceCount: number;
  orgNames: string[];
}): string {
  if (orgNames.length <= 1) {
    const org = orgNames[0] ?? i18n.t('common:scopeConfirm.selectedOrg');
    return i18n.t('common:scopeConfirm.oneOrg', { action, count: deviceCount, org });
  }
  return i18n.t('common:scopeConfirm.severalOrgs', { action, count: deviceCount, orgs: orgNames.length, names: orgNames.join(', ') });
}
