import { useTranslation } from 'react-i18next';
import { writeHashKeys } from '@/lib/hashParams';
import BackupPageLink from './BackupPageLink';
import '../../lib/i18n';

/** The job list of the backup page, searched for a name. Its filter has no device, so the link says "search". */
const jobSearchHash = (name: string): string => writeHashKeys('#overview', { q: [name] }, ['overview']).slice(1);

/** Says that a device has more jobs than its history shows, and where they are. */
export default function DeviceJobHistoryLimit({ shown, deviceName }: {
  shown: number;
  /** Null when the name is not known, or the person may not open the list. */
  deviceName: string | null;
}) {
  const { t } = useTranslation('backup');
  return (
    <p className="mt-3 break-words text-xs text-muted-foreground" data-testid="device-backup-jobs-limit">
      {t('deviceBackupTab.jobsLimit', { count: shown })}{' '}
      {deviceName && <BackupPageLink hash={jobSearchHash(deviceName)}>{t('deviceBackupTab.searchAllJobs', { device: deviceName })}</BackupPageLink>}
    </p>
  );
}
