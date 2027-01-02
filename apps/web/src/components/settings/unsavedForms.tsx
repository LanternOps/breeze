import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { passHashChange } from '@/lib/unsavedWork';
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

  const { view, viewOf } = options;
  const change = useRef<() => void>(() => {});
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: dirtyForms.length > 0,
    holdsPage: false,
    belowWindows: true,
    closesOnHash: viewOf ? (next) => viewOf(next) !== view : false,
    onClose: () => change.current(),
    question: {
      title: t('discardChanges.title'),
      message: options.message ?? t('orgSettingsPage.confirmDiscard'),
      confirmLabel: t('discardChanges.confirm'),
    },
  });
  const leaveView = (changeView: () => void) => {
    change.current = () => {
      const { hash } = window.location;
      changeView();
      // The browser reports it later, maybe before the cards have signed off: not a second question.
      if (window.location.hash !== hash) passHashChange(window.location.hash);
    };
    requestClose();
  };

  return { register, leaveView, leaveViewDialog: discardDialog };
}
