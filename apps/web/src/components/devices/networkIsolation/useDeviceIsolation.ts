import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';
import type { IsolationListResponse } from './types';

/**
 * Poll observed state while the window is visible, and at once when the person comes
 * back to it; a refresh failure must not erase a known release control.
 */
export function useDeviceIsolation(deviceId: string, enabled = true) {
  const [result, setResult] = useState<{ deviceId: string; data: IsolationListResponse } | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    // Asked again later, the first answer is new: it loads from the first render on.
    if (!enabled) { setLoading(true); return; }
    let cancelled = false;
    let latestRequest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    setError(false);
    async function load() {
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      // Only the newest request counts: one from before the window was hidden may answer last.
      const request = ++latestRequest;
      const outdated = () => cancelled || request !== latestRequest;
      try {
        const response = await fetchWithAuth(`/devices/${deviceId}/network-isolation`);
        if (!response.ok) throw new Error('isolation_list_failed');
        const data: IsolationListResponse = await response.json();
        if (!Array.isArray(data.episodes) || typeof data.startEligibility?.allowed !== 'boolean') throw new Error('invalid_isolation_list');
        if (!outdated()) { setResult({ deviceId, data }); setError(false); }
      } catch {
        if (!outdated()) setError(true);
      } finally {
        if (!outdated()) { setLoading(false); timer = setTimeout(() => void load(), 15_000); }
      }
    }
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void load();
    return () => { cancelled = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [deviceId, revision, enabled]);
  return { data: result?.deviceId === deviceId ? result.data : null, error, loading: enabled && loading, refresh };
}
