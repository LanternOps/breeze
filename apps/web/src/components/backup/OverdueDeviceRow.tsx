import { useTranslation } from 'react-i18next';
import { localizeIsoTimestamps, type OverdueDevice } from './backupDashboardHelpers';
import '../../lib/i18n';

/** One overdue device, in the overview card and in the list of all. */
export function OverdueDeviceRow({ device }: { device: OverdueDevice }) {
  const { t } = useTranslation('backup');
  return (
    <div className="flex items-center justify-between gap-3 rounded-md bg-muted/20 px-4 py-3">
      <div>
        <p className="text-sm font-semibold text-foreground">{device.name}</p>
        <p className="text-xs text-muted-foreground">
          {device.owner ?? 'Unassigned'} {device.schedule ? `- ${device.schedule}` : ''}
        </p>
        {(device.online === false || device.running) && (
          <p className="text-xs text-muted-foreground">
            {device.online === false ? t('backupOverviewContent.run.reason.offline') : t('backupOverviewContent.run.reason.already_running')}
          </p>
        )}
      </div>
      <div className="text-right">
        <p className="text-xs text-muted-foreground">{t('backupOverviewContent.lastBackup')}</p>
        <p className="text-sm font-medium text-destructive">
          {device.lastBackup ? localizeIsoTimestamps(device.lastBackup) : '--'}
        </p>
      </div>
    </div>
  );
}
