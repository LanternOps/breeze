import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { type NetworkChangeEvent } from './networkTypes';

interface AcknowledgeChangesDialogProps {
  /** The changes that were ticked when the question was asked; null while it is closed. */
  changes: readonly NetworkChangeEvent[] | null;
  note: string;
  onNote: (note: string) => void;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** The route takes no longer note. */
const NOTE_LENGTH = 2000;

/** Asks before the ticked changes are acknowledged, with room for one note on all of them. */
export default function AcknowledgeChangesDialog({ changes, note, onNote, busy, onClose, onConfirm }: AcknowledgeChangesDialogProps) {
  const { t } = useTranslation('discovery');
  const id = useId();
  const title = t('networkChangesPanel.acknowledgeQuestion.title', { count: changes?.length ?? 0 });
  // Only the page is held. Closing asks nothing: the panel keeps the note for the next time.
  useDiscardGuard({ dirty: changes !== null && note.trim() !== '', busy, onClose });
  return (
    <Dialog open={changes !== null} onClose={() => { if (!busy) onClose(); }} title={title} labelledBy={`${id}-title`} maxWidth="lg" className="p-6">
      <div className="space-y-4" data-testid="changes-acknowledge-dialog">
        <div>
          <h2 id={`${id}-title`} className="text-lg font-semibold">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('networkChangesPanel.acknowledgeQuestion.message')}</p>
        </div>
        <ul
          // It scrolls, so the keyboard has to reach it.
          tabIndex={0}
          aria-label={t('networkChangesPanel.title')}
          className="max-h-40 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
        >
          {changes?.map((change) => (
            <li key={change.id} className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                {change.hostname && <span className="mr-2 font-medium">{change.hostname}</span>}
                <span className="font-mono text-xs">{change.ipAddress}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{t(/* i18n-dynamic */ `networkEvents.type.${change.eventType}`)}</span>
            </li>
          ))}
        </ul>
        <div>
          <label htmlFor={`${id}-note`} className="mb-1 block text-sm font-medium">{t('networkChangesPanel.acknowledgeQuestion.note')}</label>
          <textarea
            id={`${id}-note`}
            value={note}
            onChange={(event) => onNote(event.target.value)}
            maxLength={NOTE_LENGTH}
            rows={3}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            data-testid="changes-acknowledge-note"
          />
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50">
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            data-testid="changes-acknowledge-confirm"
          >
            {busy ? t('networkChangesPanel.actions.acknowledging') : t('networkChangeDetailModal.actions.acknowledge')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
