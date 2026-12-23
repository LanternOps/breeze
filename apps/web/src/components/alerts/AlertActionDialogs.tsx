import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import SuppressAlertDialog from './SuppressAlertDialog';
import type { ActionableAlert, AlertActions } from './useAlertActions';

type AlertActionDialogsProps<A extends ActionableAlert> = {
  actions: Pick<
    AlertActions<A>,
    | 'suppressTarget' | 'cancelSuppress' | 'confirmSuppress'
    | 'dismissTarget' | 'cancelDismiss' | 'confirmDismiss'
    | 'resolveNoteTarget' | 'cancelResolveNote' | 'resolve'
  >;
};

/** The questions `useAlertActions` asks, the same on every page that acts on one alert. */
export default function AlertActionDialogs<A extends ActionableAlert>({ actions }: AlertActionDialogsProps<A>) {
  const { t } = useTranslation('alerts');
  const { suppressTarget, dismissTarget, resolveNoteTarget } = actions;
  return (
    <>
      {suppressTarget && (
        <SuppressAlertDialog
          alertTitle={suppressTarget.title}
          onCancel={actions.cancelSuppress}
          onConfirm={(until) => void actions.confirmSuppress(suppressTarget, until)}
        />
      )}
      {dismissTarget && (
        <ConfirmDialog
          open
          onClose={actions.cancelDismiss}
          onConfirm={() => void actions.confirmDismiss(dismissTarget)}
          title={t('alertActions.dismissTitle')}
          message={(
            <>
              <span className="block font-medium text-foreground [overflow-wrap:anywhere]">{dismissTarget.title}</span>
              {t('alertsPage.dismissedAlertsAreHiddenForGoodWarranty')}
            </>
          )}
          confirmLabel={t('alertList.dismissPermanently')}
          confirmTestId="alert-dismiss-confirm"
        />
      )}
      {resolveNoteTarget && (
        <ResolveNoteDialog
          key={resolveNoteTarget.id}
          title={resolveNoteTarget.title}
          onCancel={actions.cancelResolveNote}
          onConfirm={(note) => void actions.resolve(resolveNoteTarget, note)}
        />
      )}
    </>
  );
}

function ResolveNoteDialog({ title, onCancel, onConfirm }: {
  title: string;
  onCancel: () => void;
  onConfirm: (note: string) => void;
}) {
  const { t } = useTranslation('alerts');
  const [note, setNote] = useState('');
  return (
    <Dialog
      open
      onClose={onCancel}
      title={t('alertActions.resolveWithNote')}
      labelledBy="resolve-note-title"
      maxWidth="md"
      className="p-6"
      dismissOnBackdrop={note.trim() === ''}
    >
      <h2 id="resolve-note-title" className="text-lg font-semibold">{t('alertActions.resolveWithNote')}</h2>
      <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('alertActions.noteFor', { title })}</p>
      <label htmlFor="alert-resolve-note" className="mt-4 block text-sm font-medium">{t('alertActions.resolutionNote')}</label>
      <textarea
        id="alert-resolve-note"
        data-testid="alert-resolve-note"
        autoFocus
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        className="mt-1 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
      <div className="mt-5 flex justify-end gap-3">
        <button type="button" onClick={onCancel} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          onClick={() => onConfirm(note.trim())}
          data-testid="alert-resolve-note-confirm"
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          {t('alertList.resolve')}
        </button>
      </div>
    </Dialog>
  );
}
