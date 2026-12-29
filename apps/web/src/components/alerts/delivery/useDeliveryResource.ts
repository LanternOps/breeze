// useDeliveryResource.ts
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
export type ChannelChoice = { id: string; name: string; type: string; enabled: boolean; inherited?: true };
export type InheritedChannelChoice = ChannelChoice & { inherited: true };
/** `error` says why a read failed, so that a refusal is told from a fault; null for an ended session, which goes to the login page. */
type ReadState<T> = { key: string; status: 'loading'|'error'|'success'; error: LoadError | null; data: T[]; inherited: InheritedChannelChoice[];
  /** The list was read before and is still shown, but the newest read of it failed. */
  refreshFailed: boolean };
const loadingState = <T>(key: string): ReadState<T> => ({ key, status: 'loading', error: null, data: [], inherited: [], refreshFailed: false });
export function useDeliveryResource<T>(url: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ReadState<T>>(() => loadingState(''));
  // A save waits for the new list before its form closes, so that the form cannot be opened again with old values.
  const waiting = useRef<Array<() => void>>([]);
  const reload = useCallback(() => new Promise<void>(resolve => { waiting.current.push(resolve); setAttempt(value => value + 1); }), []);
  useEffect(() => {
    let active = true;
    // A list that is on screen stays there while it is read again, with the search, the page and the open form that belong to it.
    setState(shown => shown.key === url && shown.status === 'success' ? shown : loadingState(url));
    void fetchWithAuth(url).then(async response => {
      if (response.status === 401) { void navigateTo('/login', { replace: true }); throw loadErrorFromStatus(401); }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const body = await response.json();
      if (!Array.isArray(body.data)) throw new Error('invalid rail response');
      if (active) setState({ key: url, status: 'success', error: null, data: body.data, inherited: body.inherited ?? [], refreshFailed: false });
    }).catch((err: unknown) => { 
      if (!active) return;
      const error = loadErrorFromThrown(err);
      // What may no longer be read does not stay on screen.
      setState(shown => shown.key === url && shown.status === 'success' && error?.kind !== 'forbidden'
        ? { ...shown, refreshFailed: error !== null }
        : { ...loadingState<T>(url), status: 'error', error });
    }).finally(() => { if (active) waiting.current.splice(0).forEach(done => done()); });
    return () => { active = false; };
  }, [url, attempt]);
  const current: ReadState<T> = state.key === url ? state : loadingState(url);
  return { ...current, reload };
}
