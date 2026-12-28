import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWithAuth } from "../../../stores/auth";
import { loadErrorFromThrown, type LoadError } from "@/components/shared/states/loadError";
import { readBody } from "@/components/shared/states/useRead";

/** Mirrors `FilesystemVolume` in `apps/api/src/services/filesystemVolumes.ts`. */
export type FilesystemVolume = {
  mountPoint: string;
  /** The normalised key: send this back as `?path=` / `{ path }`. */
  scanPath: string;
  fsType: string | null;
  /** Null when the device has reported no disk row for this volume. */
  totalGb: number | null;
  usedGb: number | null;
  freeGb: number | null;
  usedPercent: number | null;
  isOsRoot: boolean;
  scanState: {
    lastRunMode: string;
    lastBaselineCompletedAt: string | null;
    hasCheckpoint: boolean;
  } | null;
  latestSnapshot: {
    id: string;
    capturedAt: string;
    partial: boolean;
    cleanupEstimateBytes: number;
  } | null;
};

/**
 * The device's scannable volumes.
 *
 * Every request owns an AbortController tied to unmount (spec §8) — the tab's
 * existing poll loop survives unmount today, which is defect 9, and the fix
 * starts with not repeating it here.
 */
export function useFilesystemVolumes(deviceId: string): {
  volumes: FilesystemVolume[];
  loading: boolean;
  error: LoadError | null;
  reload: () => Promise<void>;
} {
  const [volumes, setVolumes] = useState<FilesystemVolume[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const response = await fetchWithAuth(
        `/devices/${deviceId}/filesystem/volumes`,
        { signal: controller.signal },
      );
      const body = await readBody<{ data?: FilesystemVolume[] }>(response);
      if (controller.signal.aborted) return;
      setVolumes(Array.isArray(body?.data) ? body.data : []);
      setError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(loadErrorFromThrown(err));
      setVolumes([]);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    void reload();
    return () => abortRef.current?.abort();
  }, [reload]);

  return { volumes, loading, error, reload };
}
