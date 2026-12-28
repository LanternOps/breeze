import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import type { Device } from '../deviceTypes';
import { useDeviceIsolation } from './useDeviceIsolation';
import { releaseEligibility, startEligibility, refusalKey } from './isolationEligibility';
import IsolateDialog from './IsolateDialog';
import ReleaseDialog from './ReleaseDialog';
import type { IsolationEpisode } from './types';

export interface IsolationMenuItem {
  label: string;
  /** Why it cannot run now, as the server says. */
  reason?: string;
  testId: string;
  /** Opens the dialog that asks. */
  open: () => void;
}

/** Isolate or Release for the device's menu, and the dialog it opens. Asks the server only while `asking`: the menu is open, or one of them is chosen and waits for the answer. */
export function useIsolationMenu(device: Device, permitted: boolean, asking: boolean, onActed?: () => void) {
  const { t } = useTranslation('devices');
  const { data, error, loading, refresh } = useDeviceIsolation(device.id, permitted && asking);
  const [dialog, setDialog] = useState<'start' | IsolationEpisode | null>(null);
  const episode = data?.episodes.find(row => releaseEligibility(row).visible);
  const deviceName = deviceLabelWithHostname(device.displayName, device.hostname);
  const done = () => {
    refresh();
    onActed?.();
  };
  const start = startEligibility(error ? null : data);
  const blocked = !episode && !start.enabled;
  const label = episode ? t(/* i18n-dynamic */ device.status === 'offline' ? 'networkIsolation.release_queued' : 'networkIsolation.release') : t('networkIsolation.isolate');
  const reason = blocked ? t(/* i18n-dynamic */ refusalKey(start.reason ?? 'unavailable')) : undefined;
  const item: IsolationMenuItem | null = permitted ? {
    label,
    reason,
    testId: episode ? 'device-isolation-release' : 'device-isolation-start',
    open: () => { if (!blocked) setDialog(episode ?? 'start'); },
  } : null;
  const modal = !permitted || !dialog ? null : dialog === 'start'
    ? <IsolateDialog key={device.id} deviceId={device.id} deviceName={deviceName} serverOs={/server/i.test(device.osVersion) || device.deviceRole === 'server'} deadManUnsupported={!error && data?.startEligibility.deadManUnsupported === true} onClose={() => setDialog(null)} onSuccess={done} />
    : <ReleaseDialog key={dialog.id} deviceId={device.id} deviceName={deviceName} episode={dialog} offline={device.status === 'offline'} onClose={() => setDialog(null)} onSuccess={done} />;
  // `fresh`: the answer is from this time of asking, not from an earlier one.
  return { item, dialog: modal, fresh: asking && !loading };
}
