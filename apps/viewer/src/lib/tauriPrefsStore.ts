// Where the native viewer keeps the per-device preferences: the Tauri store
// plugin, a JSON file in the viewer's app-data folder. What is stored there is
// up to devicePrefs.ts in @breeze/remote-desktop-ui.

import type { PrefsStore } from '@breeze/remote-desktop-ui';

const STORE_FILE = 'viewer-prefs.json';

type Log = (message: string) => void;
const defaultLog: Log = (m) => console.warn('[devicePrefs]', m);

let tauriStore: Promise<PrefsStore | null> | null = null;

/**
 * The viewer's prefs store, shared by every session window (the plugin hands
 * back the same store for the same file). Null when the plugin is unavailable.
 */
export function getTauriPrefsStore(log: Log = defaultLog): Promise<PrefsStore | null> {
  if (!tauriStore) {
    tauriStore = import('@tauri-apps/plugin-store')
      .then(({ load }) => load(STORE_FILE, { defaults: {}, autoSave: 200 }))
      .then((store): PrefsStore => ({
        get: (key) => store.get(key),
        set: (key, value) => store.set(key, value),
      }))
      .catch((err) => {
        log(`store unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
  }
  return tauriStore;
}
