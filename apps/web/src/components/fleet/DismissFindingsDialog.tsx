import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { ConfirmDialog } from '../shared/ConfirmDialog';

interface Props {
  count: number;
  /** False for findings of several organizations: a note about one would be stored on another's finding. */
  canNote: boolean;
  running: boolean;
  onConfirm(note: string): void;
  onClose(): void;
}

/** The one question before several findings are dismissed, with a note for each of them. */
export default function DismissFindingsDialog({ count, canNote, running, onConfirm, onClose }: Props) {
  const { t } = useTranslation('common');
  const [note, setNote] = useState('');
  const noteId = useId();
  return (
    <ConfirmDialog
      open
      // The requests run on; closing would say that they were stopped.
      onClose={() => { if (!running) onClose(); }}
      onConfirm={() => onConfirm(note.trim())}
      isLoading={running}
      variant="warning"
      title={t('fleetFindingFilters.dismiss.title', { count, formatted: formatNumber(count) })}
      message={t('fleetFindingFilters.dismiss.message')}
      confirmLabel={t('fleetFindingFilters.dismiss.action')}
      confirmTestId="findings-dismiss-confirm"
      dialogTestId="findings-dismiss-dialog"
    >
      {canNote ? (
        <>
          <label htmlFor={noteId} className="mb-1 block text-sm font-medium">{t('fleetFindingFilters.dismiss.note')}</label>
          <textarea
            id={noteId}
            aria-describedby={`${noteId}-hint`}
            data-testid="findings-dismiss-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            readOnly={running}
            rows={3}
            maxLength={2000}
            placeholder={t('longTail.fleet.FindingDrawer.dismiss.notesPlaceholder')}
            className="w-full rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
          <p id={`${noteId}-hint`} className="mt-1 text-xs text-muted-foreground">{t('fleetFindingFilters.dismiss.noteOnEach')}</p>
        </>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="findings-dismiss-no-note">{t('fleetFindingFilters.dismiss.noteOneOrganization')}</p>
      )}
    </ConfirmDialog>
  );
}
