import { i18n } from '@/lib/i18n';

/** Why a permanent delete left a device out, in the language of the user. Never the raw code. */
export function purgeSkipReason(code: string): string {
  switch (code) {
    case 'NOT_FOUND':
      return i18n.t('devices:devicesPage.purgeSkipReasons.notFound');
    case 'NOT_REMOVED':
      return i18n.t('devices:devicesPage.purgeSkipReasons.notRemoved');
    case 'UNINSTALL_PENDING':
      return i18n.t('devices:devicesPage.purgeSkipReasons.uninstallPending');
    case 'SITE_ACCESS_DENIED':
      return i18n.t('devices:devicesPage.purgeSkipReasons.siteAccessDenied');
    case 'STATE_CHANGED':
    case 'ORG_CHANGED':
      return i18n.t('devices:devicesPage.purgeSkipReasons.changed');
    case 'BACKUP_PROTECTED':
      return i18n.t('devices:devicesPage.purgeSkipReasons.backupProtected');
    default:
      return i18n.exists(`errors:${code}`)
        ? i18n.t(/* i18n-dynamic */ `errors:${code}`)
        : i18n.t('devices:devicesPage.purgeSkipReasons.other');
  }
}
