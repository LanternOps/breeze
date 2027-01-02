import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pushUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { claimHashChange } from '@/lib/samePageHistory';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import { useDiscardGuard } from './useDiscardGuard';

/** Provided by the page (`useUnsavedForms().register`); without it `useUnsavedForm` does nothing. */
export const UnsavedFormsContext = createContext<((id: string, dirty: boolean) => void) | null>(null);

/** Tells the page that this card holds edits which are not saved. A card that goes away holds none. */
export function useUnsavedForm(dirty: boolean): void {
  const register = useContext(UnsavedFormsContext);
  const id = useId();
  useEffect(() => {
    register?.(id, dirty);
  }, [register, id, dirty]);
  useEffect(() => () => register?.(id, false), [register, id]);
}

/**
 * The page's one unsaved-changes guard, over its own state and every card below
 * it. `view` is what the hash shows now, `viewOf` what another hash would show:
 * a change of view discards the cards' edits, so it asks first. Change the view
 * from code through `leaveView`, and render `leaveViewDialog` in the page.
 */
export function useUnsavedForms(options: {
  dirty?: boolean;
  view?: string;
  viewOf?: (hash: string) => string;
  /** What `leaveView` asks. Defaults to the sentence about switching to another section. */
  message?: string;
} = {}) {
  const { t } = useTranslation('settings');
  const [dirtyForms, setDirtyForms] = useState<readonly string[]>([]);
  const register = useCallback((id: string, dirty: boolean) => {
    setDirtyForms((current) => {
      if (current.includes(id) === dirty) return current;
      return dirty ? [...current, id] : current.filter((form) => form !== id);
    });
  }, []);
  useUnsavedGuard(options.dirty === true || dirtyForms.length > 0, t('partnerSettingsPage.unsavedConfirm'));

  const change = useRef<() => void>(() => {});
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: dirtyForms.length > 0,
    holdsPage: false,
    onClose: () => change.current(),
    question: {
      title: t('discardChanges.title'),
      message: options.message ?? t('orgSettingsPage.confirmDiscard'),
      confirmLabel: t('discardChanges.confirm'),
    },
  });
  // The hash whose change of view was confirmed.
  const confirmed = useRef<string | null>(null);
  const leaveView = (changeView: () => void) => {
    change.current = () => {
      const { hash } = window.location;
      changeView();
      // The browser reports it later, maybe before the cards have signed off: not a second question.
      if (window.location.hash !== hash) confirmed.current = window.location.hash;
    };
    requestClose();
  };

  const latest = useRef({ ...options, dirty: dirtyForms.length > 0, leaveView });
  latest.current = { ...options, dirty: dirtyForms.length > 0, leaveView };
  // A claim: before the page adopts the new hash, and the cards with their edits are gone.
  useEffect(() => claimHashChange((event) => {
    const { hash } = window.location;
    const { view, viewOf, dirty, leaveView: leave } = latest.current;
    const isConfirmed = confirmed.current === hash;
    confirmed.current = null;
    if (isConfirmed || !dirty || !viewOf || viewOf(hash.replace(/^#/, '')) === view) return false;
    // A hash that was written plainly made an entry without the router's state.
    seedRouterHistoryState();
    // The browser stands on the entry of the new hash. The old address goes on
    // top of it as an entry of its own: written into this one, the next Back
    // would leave the page (#15860).
    pushUrl(event.oldURL);
    leave(() => {
      confirmed.current = hash;
      window.history.back();
    });
    return true;
  }), []);

  return { register, leaveView, leaveViewDialog: discardDialog };
}
