/**
 * Latest filesystem snapshot for ONE scan path, plus that device's recent
 * threshold-triggered scans (spec §8).
 *
 * Two things the 958-line tab got wrong and this fixes (spec §2 defect 9):
 *   - the fetches outlived the component. Every request here rides one
 *     AbortController that the effect's cleanup aborts, so an unmount — or a
 *     volume switch — cancels the in-flight work instead of resolving into a
 *     dead component.
 *   - a failure is a `LoadError`, drawn by the tab in the current language: no
 *     translated text is stored here.
 *
 * `data: null` is NOT an error: it is the honest answer for a volume that has
 * never been scanned, and the caller renders the "run Analyze" empty state.
 * A 404 means the device itself was not found and is surfaced as an error.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import {
  readThresholdEvents,
  type CommandRow,
  type FilesystemSnapshot,
  type ThresholdEvent,
} from './filesystemTabUtils';
import { readBody } from '@/components/shared/states/useRead';
import { loadErrorFromThrown, type LoadError } from '@/components/shared/states/loadError';

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

export function useFilesystemSnapshot(
  deviceId: string,
  scanPath: string | null,
): {
  snapshot: FilesystemSnapshot | null;
  thresholdEvents: ThresholdEvent[];
  loading: boolean;
  error: LoadError | null;
  reload: (options?: { silent?: boolean }) => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<FilesystemSnapshot | null>(null);
  const [thresholdEvents, setThresholdEvents] = useState<ThresholdEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (!scanPath) return;
      // One controller per load; aborting the previous one is what stops a
      // slow request for volume A landing after the user picked volume B.
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      if (!options.silent) setLoading(true);
      setError(null);
      try {
        const [snapshotResponse, commandsResponse] = await Promise.all([
          fetchWithAuth(
            `/devices/${deviceId}/filesystem?path=${encodeURIComponent(scanPath)}`,
            { signal: controller.signal },
          ),
          fetchWithAuth(`/devices/${deviceId}/commands?limit=100`, { signal: controller.signal }),
        ]);

        if (controller.signal.aborted) return;

        const body = await readBody<{ data?: FilesystemSnapshot | null }>(snapshotResponse);
        setSnapshot(body?.data ?? null);

        const commandsBody = await readBody<{ data?: CommandRow[] }>(commandsResponse);
        const rows = Array.isArray(commandsBody?.data) ? commandsBody.data : [];
        if (controller.signal.aborted) return;
        setThresholdEvents(readThresholdEvents(rows));
      } catch (err) {
        if (isAbort(err) || controller.signal.aborted) return;
        setError(loadErrorFromThrown(err));
        setSnapshot(null);
      } finally {
        if (!controller.signal.aborted && !options.silent) setLoading(false);
      }
    },
    [deviceId, scanPath],
  );

  useEffect(() => {
    void load();
    return () => {
      controllerRef.current?.abort();
    };
  }, [load]);

  return { snapshot, thresholdEvents, loading, error, reload: load };
}
