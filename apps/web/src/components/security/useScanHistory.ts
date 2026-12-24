import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import { rowsIn } from './readListBody';
import { loadErrorFromThrown, readBody, useRead, type LoadError } from '../shared/states';

export type ScanRecord = {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  scanType: 'quick' | 'full' | 'custom';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'expired';
  /** It runs for the server; the device was not reached with its command yet. */
  waitingForDevice?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  threatsFound: number;
  durationSeconds: number | null;
};

/** The history is read device by device, for this many of them. */
const HISTORY_DEVICES = 25;

async function readDeviceScans(deviceId: string, signal: AbortSignal): Promise<ScanRecord[]> {
  const { data } = await readBody<{ data?: ScanRecord[] }>(
    await fetchWithAuth(`/security/scans/${deviceId}?limit=10`, { signal }),
  );
  return rowsIn(data);
}

/** Reads these devices' scans. A device whose read failed is not a device without scans (#2472). */
async function readScansOf(deviceIds: string[], signal: AbortSignal) {
  const results = await Promise.allSettled(deviceIds.map((id) => readDeviceScans(id, signal)));
  // An aborted read is a superseded one, not a failed one.
  const reasons = new Map(results.flatMap((result, i) =>
    result.status === 'rejected' && (result.reason as { name?: unknown } | null)?.name !== 'AbortError'
      ? [[deviceIds[i]!, loadErrorFromThrown(result.reason)] as const] : []));
  const failed = [...reasons.keys()];
  const refused = failed.filter((id) => reasons.get(id)?.kind === 'forbidden');
  if (failed.length > 0 && !signal.aborted) {
    console.error(`[SecurityScanManager] ${failed.length}/${deviceIds.length} scan-history fetches failed`);
  }
  return { scans: results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])), failed, refused };
}

function newestFirst(scans: ScanRecord[]): ScanRecord[] {
  const time = (scan: ScanRecord) => (scan.startedAt ? new Date(scan.startedAt).getTime() : 0);
  return [...new Map(scans.map((scan) => [scan.id, scan])).values()].sort((a, b) => time(b) - time(a));
}

export interface ScanHistory {
  /** Null while it is not known, and after a failure of the whole read with nothing read before. */
  scans: ScanRecord[] | null;
  /** Set beside `scans` when a refresh failed: they are from before it. */
  error: LoadError | null;
  loading: boolean;
  /** Devices whose history could not be read, of `total`. */
  failed: number;
  total: number;
  /** Every one of them was refused, so that a retry cannot help. */
  refused: boolean;
  reload(): void;
  /** Reads only the devices that failed. */
  retryFailed(): Promise<void>;
}

export function useScanHistory(): ScanHistory {
  const read = useRead('/security/status?limit=100', async (url, signal) => {
    const { data } = await readBody<{ data?: { deviceId: string }[] }>(await fetchWithAuth(url, { signal }));
    const ids = rowsIn(data).slice(0, HISTORY_DEVICES).map((device) => device.deviceId);
    return { total: ids.length, ...(await readScansOf(ids, signal)) };
  }, { keepOnFailure: (data) => data.scans.length > 0 });
  // What a retry of the failed devices added, to the read it belongs to.
  const [repaired, setRepaired] = useState<{ base: unknown; scans: ScanRecord[]; failed: string[]; refused: string[] } | null>(null);
  const repairRef = useRef<AbortController | null>(null);
  const base = read.data;
  useEffect(() => () => repairRef.current?.abort(), [base]);

  const extra = repaired && repaired.base === base ? repaired : null;
  const failed = extra?.failed ?? base?.failed ?? [];
  const refused = extra?.refused ?? base?.refused ?? [];
  const known = extra?.scans ?? base?.scans ?? null;
  const retryFailed = useCallback(async () => {
    const controller = new AbortController();
    repairRef.current?.abort();
    repairRef.current = controller;
    const again = await readScansOf(failed, controller.signal);
    if (controller.signal.aborted) return;
    setRepaired({ base, scans: [...(known ?? []), ...again.scans], failed: again.failed, refused: again.refused });
  }, [base, failed, known]);

  return {
    scans: known && newestFirst(known),
    error: read.error,
    loading: read.loading,
    failed: failed.length,
    total: base?.total ?? 0,
    refused: refused.length > 0 && refused.length === failed.length,
    reload: read.reload,
    retryFailed,
  };
}
