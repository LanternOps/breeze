import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { applyNavPinEdits, savedNavPins, type NavPinEdit } from '../../lib/navPins';
import { ActionError } from '../../lib/runAction';
import { saveUserPreferences } from '../../lib/userPreferences';
import { showToast } from '../shared/Toast';

/** The account's list as it is now: another browser may have changed it since this one signed in. */
async function readAccountPins(userId: string): Promise<string[] | null> {
  const response = await fetchWithAuth('/users/me');
  if (response.status === 401) return null; // the sign-in redirect handles it
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const me = await response.json() as { id?: unknown; preferences?: { navPins?: unknown } | null };
  return me.id === userId ? savedNavPins(me.preferences?.navPins) : null;
}

/**
 * The user's pinned pages, with pins and unpins shown at once and saved behind.
 *
 * What waits to be saved is the edits, not a list: each save puts them on the
 * account's current list, one save at a time. So a slow or failed save takes
 * back its own edits only, and pins made in another browser are kept.
 */
export function useNavPins(hydrated: boolean): { list: string[]; untouched: boolean; setPinned: (href: string, pinned: boolean) => void } {
  const { t } = useTranslation();
  const userId = useAuthStore((s) => s.user?.id);
  // In the persisted auth store before the server render can know it: the
  // defaults until mounted (#7498).
  const stored = useAuthStore((s) => s.user?.preferences?.navPins);
  const saved = hydrated ? stored : undefined;

  const waiting = useRef<NavPinEdit[]>([]);
  const [edits, setEdits] = useState<NavPinEdit[]>([]);
  const saving = useRef(false);
  const currentUser = useRef(userId);
  const put = useCallback((next: NavPinEdit[]) => {
    waiting.current = next;
    setEdits(next);
  }, []);
  useEffect(() => {
    currentUser.current = userId;
    if (waiting.current.length > 0) put([]);
  }, [userId, put]);

  const saveWaiting = async () => {
    if (saving.current) return;
    saving.current = true;
    try {
      while (waiting.current.length > 0 && currentUser.current) {
        const owner = currentUser.current;
        const batch = waiting.current;
        try {
          const pins = await readAccountPins(owner);
          // Signed out, or someone else signed in meanwhile: not theirs to save.
          if (pins !== null && currentUser.current === owner) {
            await saveUserPreferences({ navPins: applyNavPinEdits(pins, batch) }, t('layout.sidebar.pinSaveFailed'));
          }
        } catch (err) {
          // runAction has shown an ActionError, or the sign-in redirect handles a 401.
          if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('layout.sidebar.pinSaveFailed') });
        }
        put(waiting.current.filter((edit) => !batch.includes(edit)));
      }
    } finally {
      saving.current = false;
    }
  };

  const setPinned = (href: string, pinned: boolean) => {
    put([...waiting.current, { href, pinned }]);
    void saveWaiting();
  };

  return {
    list: applyNavPinEdits(savedNavPins(saved), edits),
    untouched: edits.length === 0 && !Array.isArray(saved),
    setPinned,
  };
}
