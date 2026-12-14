import { useCallback, useEffect, useRef, useState } from 'react';
import { HardDrive } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DeviceVolumeHistoryResponse } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { createCancellableRequest, type CancellableRequest } from '../../../lib/cancellableRequest';
import { parseDeviceVolumeHistoryResponse, STORAGE_RANGES, utcToday, type StorageRange } from './storageCardModel';
import StorageVolumeBlock from './StorageVolumeBlock';

type Props = {
  deviceId: string;
  /** Set by `#performance/storage`: scroll the card into view. */
  focused?: boolean;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'loaded'; response: DeviceVolumeHistoryResponse };

// Short range labels are literals, as in DevicePerformanceGraphs; "All" is translated.
const SHORT_RANGE_LABELS: Record<Exclude<StorageRange, 'all'>, string> = { '30d': '30d', '90d': '90d', '1y': '1y' };

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/**
 * Per-volume space in use over time with a projected full date (disk space
 * over time, #13090). Lives on the device Performance tab; a failed history
 * request stays inside this card and does not affect the rest of the tab.
 */
export default function DeviceStorageCard({ deviceId, focused = false }: Props) {
  const { t } = useTranslation('devices');
  const [range, setRange] = useState<StorageRange>('90d');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const rootRef = useRef<HTMLElement>(null);
  const requestRef = useRef<CancellableRequest | null>(null);
  const scrolledForFocusRef = useRef(false);

  const load = useCallback(async () => {
    // A newer load supersedes the one in flight; its late response is dropped.
    requestRef.current?.cancel();
    const request = createCancellableRequest();
    requestRef.current = request;
    setState({ status: 'loading' });
    try {
      const response = await fetchWithAuth(`/devices/${deviceId}/disks/history?range=${range}`, {
        signal: request.signal,
      });
      if (!response.ok) throw new Error(`Storage history request failed with ${response.status}`);
      const parsed = parseDeviceVolumeHistoryResponse(await response.json());
      if (request.cancelled) return;
      setState({ status: 'loaded', response: parsed });
    } catch (err) {
      if (request.cancelled) return;
      console.error('[DeviceStorageCard] failed to load storage history', err);
      setState({ status: 'error' });
    } finally {
      request.settle();
    }
  }, [deviceId, range]);

  useEffect(() => {
    void load();
    return () => requestRef.current?.cancel();
  }, [load]);

  // Scroll once per transition to focused, after the first load settles so the
  // card's own height is known. Changing range while focused does not re-scroll.
  useEffect(() => {
    if (!focused) {
      scrolledForFocusRef.current = false;
      return;
    }
    if (scrolledForFocusRef.current || state.status === 'loading') return;
    scrolledForFocusRef.current = true;
    rootRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }, [focused, state.status]);

  const today = utcToday();

  return (
    <section ref={rootRef} data-testid="device-storage-card" className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <HardDrive className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-lg font-semibold">{t('deviceStorageCard.title')}</h2>
        </div>
        <div className="flex items-center gap-2" role="group" aria-label={t('deviceStorageCard.rangeAria')}>
          {STORAGE_RANGES.map((option) => (
            <button
              key={option}
              type="button"
              data-testid={`device-storage-range-${option}`}
              aria-pressed={range === option}
              onClick={() => setRange(option)}
              className={`rounded-md border px-3 py-1.5 text-sm font-medium transition ${
                range === option
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-muted text-muted-foreground hover:border-muted-foreground hover:text-foreground'
              }`}
            >
              {option === 'all' ? t('deviceStorageCard.rangeAll') : SHORT_RANGE_LABELS[option]}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4">
        {state.status === 'loading' ? (
          <div className="flex items-center justify-center py-12">
            <div className="text-center">
              <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
              <p className="mt-3 text-sm text-muted-foreground">{t('common:states.loading')}</p>
            </div>
          </div>
        ) : state.status === 'error' ? (
          <div
            data-testid="device-storage-error"
            className="flex flex-col items-center gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-6 text-center"
          >
            <p className="text-sm text-destructive">{t('deviceStorageCard.loadError')}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {t('common:actions.retry')}
            </button>
          </div>
        ) : state.response.data.length === 0 ? (
          <p
            data-testid="device-storage-empty"
            className="rounded-md border border-dashed px-3 py-8 text-center text-sm text-muted-foreground"
          >
            {t('deviceStorageCard.empty')}
          </p>
        ) : (
          <div className="space-y-4">
            {state.response.data.map((volume) => (
              <StorageVolumeBlock key={volume.volumeId} volume={volume} all={state.response.data} today={today} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
