import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';

interface Props {
  count: number;
  /** How many findings the question was asked for and is not about any more: they left the list or were closed meanwhile. */
  gone: number;
  /** The one reason is stored on the findings of each of them, and the dialog says so. */
  severalOrganizations: boolean;
  running: boolean;
  onConfirm(note: string): void;
  onClose(): void;
}

/** The one question before several findings are dismissed, with the reason, as for a single one. */
export default function DismissFindingsDialog({ count, gone, severalOrganizations, running, onConfirm, onClose }: Props) {
  const { t } = useTranslation('common');
  const [note, setNote] = useState('');
  const noteId = useId();
  // The requests run on; closing would say that they were stopped.
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: note.trim() !== '', busy: running, onClose });
  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('fleetFindingFilters.dismiss.title', { count, formatted: formatNumber(count) })}
      labelledBy={`${noteId}-title`}
      describedBy={`${noteId}-message`}
      maxWidth="md"
      className="p-6"
    >
      <div data-testid="findings-dismiss-dialog">
        <h2 id={`${noteId}-title`} className="text-base font-semibold [overflow-wrap:anywhere]">{t('fleetFindingFilters.dismiss.title', { count, formatted: formatNumber(count) })}</h2>
        <p id={`${noteId}-message`} className="mb-4 mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('fleetFindingFilters.dismiss.message')}</p>
        <p role="status" data-testid="findings-dismiss-gone" className={gone > 0 ? 'mb-3 text-sm text-foreground' : undefined}>
          {gone > 0 && t('fleetFindingFilters.dismiss.someGone', { count: gone, formatted: formatNumber(gone) })}
        </p>
        <label htmlFor={noteId} className="mb-1 block text-sm font-medium">{t('longTail.fleet.FindingDrawer.dismiss.notesLabel')}</label>
        <textarea
          id={noteId}
          aria-describedby={`${noteId}-hint`}
          data-testid="findings-dismiss-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          readOnly={running}
          required
          rows={3}
          maxLength={2000}
          placeholder={t('longTail.fleet.FindingDrawer.dismiss.notesPlaceholder')}
          className="w-full rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <p id={`${noteId}-hint`} className="mt-1 text-xs text-muted-foreground">
          {severalOrganizations ? t('fleetFindingFilters.dismiss.reasonSeveralOrganizations') : t('fleetFindingFilters.dismiss.reasonOnEach')}
        </p>
      </div>
      <div className="mt-6 flex shrink-0 justify-end gap-3">
        <button
          type="button"
          onClick={requestClose}
          aria-disabled={running}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {t('actions.cancel')}
        </button>
        <button
          type="button"
          onClick={running || note.trim() === '' ? undefined : () => onConfirm(note.trim())}
          aria-disabled={running || note.trim() === ''}
          aria-busy={running}
          data-testid="findings-dismiss-confirm"
          className="rounded-md px-4 py-2 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {running ? t('states.processing') : t('fleetFindingFilters.dismiss.action')}
        </button>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
