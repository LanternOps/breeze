import { create } from 'zustand';
import { runMediaPreflight } from './mediaPreflight';

/**
 * The media check for the dashboard's Connect Desktop buttons: at most once per
 * page load for all of them. A button starts it when the pointer or the focus
 * reaches it, never by being drawn, since lists draw many.
 */
export const useSharedPreflight = create<{ state: 'pending' | 'ok' | 'unsupported' }>(() => ({ state: 'pending' }));

let started = false;

export function startSharedPreflight(): void {
  if (started) return;
  started = true;
  void runMediaPreflight().then(({ ok }) => useSharedPreflight.setState({ state: ok ? 'ok' : 'unsupported' }));
}
