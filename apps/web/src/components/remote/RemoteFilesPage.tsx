import { useState, useEffect } from 'react';
import { ArrowLeft, Monitor, Loader2, AlertCircle } from 'lucide-react';
import FileManager from './FileManager';
import { getInitialFilePath, type DeviceOs } from './filePathUtils';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import Breadcrumbs from '../layout/Breadcrumbs';
import { RemoteDeviceLine } from './RemoteDeviceLine';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

type Device = {
  id: string;
  hostname: string;
  osType: string;
  osVersion: string;
  status: string;
  displayName?: string;
  orgId?: string | null;
  orgName?: string | null;
};

type RemoteFilesPageProps = {
  deviceId: string;
};

export default function RemoteFilesPage({ deviceId }: RemoteFilesPageProps) {
  const { t } = useTranslation('remote');
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  const [device, setDevice] = useState<Device | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchDevice = async () => {
      try {
        const response = await fetchWithAuth(`/devices/${deviceId}`);

        if (!response.ok) {
          if (response.status === 404) {
            throw new Error(stableT('remoteFilesPage.errors.deviceNotFound'));
          }
          throw new Error(stableT('remoteFilesPage.errors.fetchDevice'));
        }

        const data = await response.json();
        setDevice(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : stableT('remoteFilesPage.errors.generic'));
      } finally {
        setLoading(false);
      }
    };

    fetchDevice();
  }, [deviceId, stableT]);

  const handleBack = () => {
    // Always return to this device's detail page. This page can be opened from
    // the devices list, the remote launcher, or device detail, so this is an
    // intentional, fixed destination rather than a true "back": history.back()
    // was unreliable across those origins (it lands on intermediate SPA history
    // entries) and dead-ends on a direct visit.
    void navigateTo(`/devices/${deviceId}`);
  };

  const handleError = (errorMessage: string) => {
    console.error('File manager error:', errorMessage);
  };

  const getInitialPath = (): string => {
    if (!device) return '/';
    const osMap: Record<string, DeviceOs> = { windows: 'windows', macos: 'macos', darwin: 'macos', linux: 'linux' };
    const os = osMap[device.osType] ?? 'linux';
    return getInitialFilePath(os);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center u-min-h-px-400">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center u-min-h-px-400 gap-4">
        <AlertCircle className="h-12 w-12 text-destructive-ink" />
        <h2 className="text-lg font-semibold">{t('remoteFilesPage.errorTitle')}</h2>
        <p className="text-muted-foreground">{error}</p>
        <button
          type="button"
          onClick={handleBack}
          className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('common:actions.back')}
        </button>
      </div>
    );
  }

  if (!device) {
    return (
      <div className="flex flex-col items-center justify-center u-min-h-px-400 gap-4">
        <Monitor className="h-12 w-12 text-muted-foreground" />
        <h2 className="text-lg font-semibold">{t('remoteFilesPage.deviceNotFoundTitle')}</h2>
        <p className="text-muted-foreground">{t('remoteFilesPage.deviceNotFoundDescription')}</p>
        <button
          type="button"
          onClick={handleBack}
          className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('common:actions.back')}
        </button>
      </div>
    );
  }

  const deviceLine = {
    displayName: device.displayName,
    hostname: device.hostname,
    orgId: device.orgId,
    orgName: device.orgName,
  };

  if (device.status !== 'online') {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={handleBack}
            aria-label={t('common:actions.back')}
            className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{t('remoteFilesPage.title')}</h1>
            <RemoteDeviceLine deviceId={deviceId} {...deviceLine} />
          </div>
        </div>

        <div className="flex flex-col items-center justify-center u-min-h-px-400 gap-4 rounded-lg border bg-card p-8">
          <AlertCircle className="h-12 w-12 text-warning-ink" />
          <h2 className="text-lg font-semibold">{t('remoteFilesPage.deviceOfflineTitle')}</h2>
          <p className="text-muted-foreground text-center max-w-md">
            {t('remoteFilesPage.deviceOfflineDescription', { status: device.status })}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
          >
            {t('remoteFilesPage.refreshStatus')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: t('remoteFilesPage.breadcrumbs.devices'), href: '/devices' },
        { label: device.displayName || device.hostname, href: `/devices/${deviceId}` },
        { label: t('remoteFilesPage.breadcrumbs.fileManager') }
      ]} />
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={handleBack}
          aria-label={t('common:actions.back')}
          className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('remoteFilesPage.title')}</h1>
          <RemoteDeviceLine deviceId={deviceId} {...deviceLine}>
            <span>{device.osType} {device.osVersion}</span>
          </RemoteDeviceLine>
        </div>
      </div>

      <FileManager
        deviceId={deviceId}
        deviceHostname={device.displayName || device.hostname}
        initialPath={getInitialPath()}
        osType={device.osType}
        onError={handleError}
        className="u-min-h-px-600"
      />
    </div>
  );
}
