import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { jobsOfDeviceHash } from './backupJobFilter';
import BackupPageLink from './BackupPageLink';
import '../../lib/i18n';

/** The device whose record is open (`/devices/<id>`), or null before the page is mounted and on any other page. */
function useDeviceOfRecord(): string | null {
  const [deviceId, setDeviceId] = useState<string | null>(null);
  useEffect(() => {
    const id = /^\/devices\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
    setDeviceId(id ? decodeURIComponent(id) : null);
  }, []);
  return deviceId;
}

/** Says that a device has more jobs than its history shows, and links to all of them. */
export default function DeviceJobHistoryLimit({ shown, deviceName }: {
  shown: number;
  /** Null when the name is not known, or the person may not open the list. */
  deviceName: string | null;
}) {
  const { t } = useTranslation('backup');
  const deviceId = useDeviceOfRecord();
  return (
    <p className="mt-3 break-words text-xs text-muted-foreground" data-testid="device-backup-jobs-limit">
      {t('deviceBackupTab.jobsLimit', { count: shown })}{' '}
      {deviceId && deviceName && <BackupPageLink hash={jobsOfDeviceHash(deviceId)}>{t('deviceBackupTab.allDeviceJobs', { device: deviceName })}</BackupPageLink>}
    </p>
  );
}
