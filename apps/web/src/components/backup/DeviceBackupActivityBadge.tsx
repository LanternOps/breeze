import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useJwtClaims } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { stallState } from './backupJobProgress';
import HashLink from '../shared/HashLink';
import '../../lib/i18n';

const POLL_MS = 30_000;

/**
 * "Backup running" chip for the device header (#11027). Links to the Backup
 * tab, where the progress cards live. Renders nothing while no backup runs,
 * nothing for a job whose device has gone silent (the backup can have ended
 * with its agent, and the job stays `running` until the server gives it up), and
 * nothing when the request fails or would be refused: it is an
 * at-a-glance hint, so a failure must not add noise to the header.
 */
export default function DeviceBackupActivityBadge({ deviceId, orgId }: { deviceId: string; orgId?: string }) {
  const { t } = useTranslation('devices');
  const [running, setRunning] = useState(false);

  const { permissions, can } = usePermissions();
  const session = useJwtClaims();
  const ownOrganization = session.status === 'resolved' && session.claims.scope === 'organization';
  // What `GET /backup/jobs` asks for. While the rights are not known, the server decides.
  const mayAsk = !permissions || can('organizations', 'read') || (ownOrganization && can('backup', 'read'));

  useEffect(() => {
    if (!mayAsk) {
      setRunning(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const check = async (wasRunning: boolean) => {
      let isRunning = false;
      let inList = false;
      let answered = false;
      try {
        const url = `/backup/jobs?deviceId=${encodeURIComponent(deviceId)}&status=running`;
        // Pinned to the device's own organization: the route needs one, and the
        // switcher can be on "All organizations" or another organization.
        const res = await (orgId ? fetchWithAuth(url, { orgIdOverride: orgId }) : fetchWithAuth(url));
        if (res.ok) {
          const payload = await res.json();
          const jobs: Parameters<typeof stallState>[0][] = Array.isArray(payload?.data) ? payload.data : [];
          const now = Date.now();
          inList = jobs.length > 0;
          isRunning = jobs.some((job) => !stallState(job, now).stalled);
          answered = true;
        }
      } catch {
        // Quiet by design: see the component comment.
      }
      if (cancelled) return;
      setRunning(isRunning);
      // A failed check says nothing about a backup that was running, so keep
      // checking and let the badge come back after a blip. So does a silent job:
      // its device can be heard again.
      const keepChecking = inList || (wasRunning && !answered);
      if (keepChecking) timer = setTimeout(() => void check(true), POLL_MS);
    };

    void check(false);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [deviceId, orgId, mayAsk]);

  if (!running) return null;

  return (
    <HashLink
      hash="backup"
      data-testid="device-backup-running-badge"
      title={t('deviceDetails.backupRunningTooltip')}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary-ink hover:bg-primary/15"
    >
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      {t('deviceDetails.backupRunning')}
    </HashLink>
  );
}
