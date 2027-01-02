// What a section shows when its page was changed elsewhere while the person was editing (see trustDraft.ts).
// It never says WHO changed it: that can be the customer in the portal or a colleague.
import { useCallback, useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { showToast } from '@/components/shared/Toast';
import type { SaveOutcome } from './trustDraft';

/** Both values of one field, with the choice between them. Saving waits until it is made. */
export function TrustConflictChoice({ field, saved, own, onUseSaved, onKeepMine, disabled = false, focus = false, testId }: {
  field: string;
  saved: ReactNode;
  own: ReactNode;
  onUseSaved: () => void;
  onKeepMine: () => void;
  disabled?: boolean;
  /** Take the focus on appearing: after a Save the person pressed, never after a change in another section. */
  focus?: boolean;
  testId: string;
}) {
  const { t } = useTranslation('trustCenter');
  const id = useId();
  const wanted = useRef(focus);
  const box = useCallback((node: HTMLDivElement | null) => { if (node && wanted.current) node.focus(); }, []);
  const button = 'rounded-md border bg-background px-3 py-1.5 text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50';
  return (
    <div
      ref={box}
      tabIndex={-1}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-values`}
      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
      data-testid={testId}
    >
      <p id={`${id}-title`} role="alert" className="font-medium">{t('conflict.title', { field })}</p>
      <dl id={`${id}-values`} className="grid gap-2 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">{t('conflict.saved')}</dt>
          <dd className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words" data-testid={`${testId}-saved`}>{saved}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">{t('conflict.own')}</dt>
          <dd className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words" data-testid={`${testId}-own`}>{own}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={disabled} onClick={onUseSaved} aria-describedby={`${id}-title`} className={button} data-testid={`${testId}-use`}>{t('conflict.useSaved')}</button>
        <button type="button" disabled={disabled} onClick={onKeepMine} aria-describedby={`${id}-title`} className={button} data-testid={`${testId}-keep`}>{t('conflict.keepMine')}</button>
      </div>
    </div>
  );
}

/** Names the untouched fields that now show a newer saved value. The region stays mounted so it is announced. */
export function TrustTakenOver({ fields, testId }: { fields: string[]; testId: string }) {
  const { t, i18n } = useTranslation('trustCenter');
  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(fields);
  return (
    <p role="status" className={fields.length > 0 ? 'text-sm text-muted-foreground' : 'sr-only'} data-testid={testId}>
      {fields.length > 0 ? t('conflict.takenOver', { fields: names }) : ''}
    </p>
  );
}

/**
 * The toast for a save that ended without `runAction` having said so. A conflict speaks for itself in the form; when
 * the person has left the tab meanwhile there is no form, and no typed text either: then a toast names the section.
 */
export function useSaveOutcomeToast(section: string): (outcome: SaveOutcome, savedMessage: string) => void {
  const { t } = useTranslation('trustCenter');
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  return useCallback((outcome, savedMessage) => {
    if (outcome === 'settled') showToast({ type: 'success', message: savedMessage });
    if (outcome !== 'conflict' && outcome !== 'unread' && outcome !== 'stale') return;
    if (!here.current) showToast({ type: 'error', message: t('conflict.notSavedAway', { section }) });
    else if (outcome === 'unread') showToast({ type: 'error', message: t('conflict.unread') });
    else if (outcome === 'stale') showToast({ type: 'error', message: t('conflict.changedAgain') });
  }, [section, t]);
}
