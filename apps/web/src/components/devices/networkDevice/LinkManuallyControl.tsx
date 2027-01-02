// The one manual-override control this surface adds beyond Unlink: for the
// case auto-link can't handle (cross-subnet discovery — no MAC visible, IPs
// don't match), let a human assert the identity link directly. Site-scoped
// on purpose: the link route requires same-org AND same-site
// (discovery.ts:1458-1464), so an unscoped device list would offer choices
// guaranteed to 403.

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../../hooks/useDeviceOptions';
import { ActionError } from '../../../lib/runAction';
import { DeviceOptionPicker } from '../../filters/DeviceOptionPicker';
import { useNetworkAssetMutations } from './settings/useNetworkAssetMutations';

export function LinkManuallyControl({
  assetId,
  siteId,
  onLinked,
}: {
  assetId: string;
  siteId: string | null;
  onLinked: () => void | Promise<void>;
}) {
  const { t } = useTranslation('devices');
  const { link } = useNetworkAssetMutations();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<string>();

  const devices = useDeviceOptions({
    siteId: siteId ?? undefined,
    search,
    includeIds: deviceId ? [deviceId] : [],
    enabled: open && Boolean(siteId),
  });

  const openPicker = () => {
    setOpen(true);
    setError(siteId ? undefined : t('networkDeviceDetailPage.linkManuallyErrors.noSite'));
  };
  const closePicker = () => {
    setOpen(false);
    setSearch('');
    setDeviceId('');
    setError(undefined);
  };

  const handleLink = useCallback(async () => {
    if (!deviceId) return;
    setLinking(true);
    setError(undefined);
    let linked = false;
    try {
      await link(assetId, deviceId);
      linked = true;
      setOpen(false);
      setSearch('');
      setDeviceId('');
    } catch (err) {
      // runAction's message is already extractApiError's output — reuse it
      // for the inline error instead of a second, possibly different string.
      setError(err instanceof ActionError ? err.message : t('networkDeviceDetailPage.toasts.linkFailed'));
    } finally {
      setLinking(false);
    }
    // The link itself succeeded and was toasted; a failed refresh afterwards is
    // not a link failure, so it stays outside the try above (the picker is
    // already closed and could not show an inline error anyway).
    if (linked) await Promise.resolve(onLinked()).catch(() => undefined);
  }, [deviceId, assetId, link, onLinked, t]);

  if (!open) {
    return (
      <button
        type="button"
        data-testid="network-detail-link-manually"
        onClick={openPicker}
        className="text-xs text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t('networkDeviceDetailPage.linkManually')}
      </button>
    );
  }

  return (
    <div className="mt-1 space-y-2 rounded-md border bg-background p-3" data-testid="network-detail-link-manually-picker">
      {siteId && (
        <DeviceOptionPicker
          result={devices}
          selectedIds={deviceId ? [deviceId] : []}
          onSelectedIdsChange={(ids) => setDeviceId(ids[0] ?? '')}
          search={search}
          onSearchChange={setSearch}
          selectionMode="single"
          disabled={linking}
        />
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="network-detail-link-manually-submit"
          onClick={() => void handleLink()}
          disabled={linking || !deviceId || !devices.canSubmit}
          className="h-7 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {linking ? t('networkDeviceDetailPage.linkManuallyLinking') : t('common:actions.save')}
        </button>
        <button
          type="button"
          onClick={closePicker}
          disabled={linking}
          className="text-xs text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('common:actions.cancel')}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive" data-testid="network-detail-link-manually-error">
          {error}
        </p>
      )}
    </div>
  );
}
