import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';

/**
 * #1459: distinct software names for the filter picker, fetched server-side
 * (debounced) as the user types so the picker searches the real inventory
 * instead of falling back to free-text. Passing a defined array also flips
 * SoftwareMultiSelect out of its `noBackend` CSV fallback.
 */
export function useSoftwareNameOptions(readInit?: Parameters<typeof fetchWithAuth>[1]) {
  const [softwareOptions, setSoftwareOptions] = useState<string[]>([]);
  // The last read failed: no names are not "no matches".
  const [softwareFailed, setSoftwareFailed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    abortRef.current?.abort();
  }, []);
  const onSoftwareSearch = useCallback((q: string) => {
    // An answer for the former text must not come back, also after the field was cleared.
    abortRef.current?.abort();
    if (timerRef.current) clearTimeout(timerRef.current);
    const term = q.trim();
    if (!term) {
      setSoftwareOptions([]);
      setSoftwareFailed(false);
      return;
    }
    timerRef.current = setTimeout(async () => {
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      try {
        const res = await fetchWithAuth(
          `/software-inventory/names?q=${encodeURIComponent(term)}`,
          { signal: ctrl.signal, ...readInit }
        );
        if (!res.ok) throw new Error(`Software names answered ${res.status}`);
        const body = await res.json();
        if (ctrl.signal.aborted) return;
        setSoftwareOptions(Array.isArray(body.data) ? body.data : []);
        setSoftwareFailed(false);
      } catch (err) {
        if (ctrl.signal.aborted) return;
        console.warn('Failed to fetch software names:', err);
        setSoftwareOptions([]);
        setSoftwareFailed(true);
      }
    }, 250);
  }, [readInit]);
  return { softwareOptions, softwareFailed, onSoftwareSearch };
}
