// useDeliveryResource.ts
import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
export type ChannelChoice = { id: string; name: string; type: string; enabled: boolean; inherited?: true };
export type InheritedChannelChoice = ChannelChoice & { inherited: true };
/** `error` says why a read failed, so that a refusal is told from a fault; null for an ended session, which goes to the login page. */
type ReadState<T> = { key: string; status: 'loading'|'error'|'success'; error: LoadError | null; data: T[]; inherited: InheritedChannelChoice[] };
export function useDeliveryResource<T>(url: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ReadState<T>>({ key: '', status: 'loading', error: null, data: [], inherited: [] });
  const reload = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    let active = true;
    setState({ key: url, status: 'loading', error: null, data: [], inherited: [] });
    void fetchWithAuth(url).then(async response => {
      if (response.status === 401) { void navigateTo('/login', { replace: true }); throw loadErrorFromStatus(401); }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const body = await response.json();
      if (!Array.isArray(body.data)) throw new Error('invalid rail response');
      if (active) setState({ key: url, status: 'success', error: null, data: body.data, inherited: body.inherited ?? [] });
    }).catch((err: unknown) => { if (active) setState({ key: url, status: 'error', error: loadErrorFromThrown(err), data: [], inherited: [] }); });
    return () => { active = false; };
  }, [url, attempt]);
  const current: ReadState<T> = state.key === url ? state : { key: url, status: 'loading', error: null, data: [], inherited: [] };
  return { ...current, reload };
}
