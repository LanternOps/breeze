import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import SuppressAlertDialog from './SuppressAlertDialog';
import type { ActionableAlert, AlertActions } from './useAlertActions';

type AlertActionDialogsProps<A extends ActionableAlert> = {
  actions: Pick<
    AlertActions<A>,
    | 'suppressTarget' | 'cancelSuppress' | 'confirmSuppress'
    | 'dismissTarget' | 'cancelDismiss' | 'confirmDismiss'
    | 'resolveTarget' | 'cancelResolve' | 'resolve' | 'submittingIds'
  >;
};

/** The questions `useAlertActions` asks, the same on every page that acts on one alert. */
export default function AlertActionDialogs<A extends ActionableAlert>({ actions }: AlertActionDialogsProps<A>) {
  const { t } = useTranslation('alerts');
  const { suppressTarget, dismissTarget, resolveTarget } = actions;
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
              {t('alertsPage.dismissedAlertsAreHiddenWarranty')}
            </>
          )}
          confirmLabel={t('alertList.dismissPermanently')}
          confirmTestId="alert-dismiss-confirm"
        />
      )}
      {resolveTarget && (
        <ResolveDialog
          key={resolveTarget.id}
          title={resolveTarget.title}
          submitting={actions.submittingIds.has(resolveTarget.id)}
          onCancel={actions.cancelResolve}
          onConfirm={(note) => void actions.resolve(resolveTarget, note)}
        />
      )}
    </>
  );
}

function ResolveDialog({ title, submitting, onCancel, onConfirm }: {
  title: string;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: (note: string) => void;
}) {
  const { t } = useTranslation('alerts');
  const [note, setNote] = useState('');
  // Once sent there is nothing left to cancel; the answer closes the dialog.
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: note.trim() !== '', busy: submitting, onClose: onCancel });
  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('alertActions.resolveTitle')}
      labelledBy="resolve-alert-title"
      maxWidth="md"
      className="p-6"
    >
      {/* One line and a form, so that Enter sends. */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!submitting) onConfirm(note.trim());
        }}
      >
        <h2 id="resolve-alert-title" className="text-lg font-semibold">{t('alertActions.resolveTitle')}</h2>
        <p className="mt-1 text-sm font-medium [overflow-wrap:anywhere]">{title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('alertActions.resolveMessage')}</p>
        <label htmlFor="alert-resolve-note" className="mt-4 block text-sm font-medium">{t('alertActions.resolutionNote')}</label>
        <input
          type="text"
          id="alert-resolve-note"
          data-testid="alert-resolve-note"
          autoFocus
          autoComplete="off"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            // The key that opened the question, still held, is not an answer to it.
            if (e.key === 'Enter' && e.repeat) e.preventDefault();
          }}
          className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <div className="mt-5 flex justify-end gap-3">
          <button type="button" onClick={requestClose} disabled={submitting} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50">
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            data-testid="alert-resolve-confirm"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? t('common:states.processing') : t('alertList.resolve')}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}
