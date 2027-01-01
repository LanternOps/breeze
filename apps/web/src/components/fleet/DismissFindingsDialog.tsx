import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { ConfirmDialog } from '../shared/ConfirmDialog';

interface Props {
  count: number;
  /** False for findings of several organizations: the one reason is stored on the findings of each, and the dialog says so. */
  canNote: boolean;
  running: boolean;
  onConfirm(note: string): void;
  onClose(): void;
}

/** The one question before several findings are dismissed, with the reason, as for a single one. */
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
      confirmDisabled={note.trim() === ''}
      variant="warning"
      title={t('fleetFindingFilters.dismiss.title', { count, formatted: formatNumber(count) })}
      message={t('fleetFindingFilters.dismiss.message')}
      confirmLabel={t('fleetFindingFilters.dismiss.action')}
      confirmTestId="findings-dismiss-confirm"
      dialogTestId="findings-dismiss-dialog"
    >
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
        {canNote ? t('fleetFindingFilters.dismiss.reasonOnEach') : t('fleetFindingFilters.dismiss.reasonSeveralOrganizations')}
      </p>
    </ConfirmDialog>
  );
}
