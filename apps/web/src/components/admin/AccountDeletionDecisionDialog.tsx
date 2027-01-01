import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError } from './useDialogAction';

export type DeletionDecision = 'approve' | 'reject';

interface Props {
  action: DeletionDecision;
  user: { email: string; name: string };
  busy: boolean;
  error: string | null;
  onClose: () => void;
  /** Gets the note without the spaces around it; empty when there is none. */
  onConfirm: (note: string) => void;
}

const FIELD = 'w-full rounded-md border bg-background text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

/** The decision on a deletion request: the user's email typed out, and for a rejection a note. */
export function AccountDeletionDecisionDialog({ action, user, busy, error, onClose, onConfirm }: Props) {
  const { t } = useTranslation('admin');
  const [typedEmail, setTypedEmail] = useState('');
  const [adminNote, setAdminNote] = useState('');
  const isApprove = action === 'approve';
  const note = adminNote.trim();
  const fieldRef = useRef<HTMLInputElement>(null);
  // The scrolling part comes first in the tab order. Not `autoFocus`: that is before the window noted where focus goes back to.
  useEffect(() => fieldRef.current?.focus(), []);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: typedEmail !== '' || note !== '', busy, onClose });

  return (
    <>
      <ConfirmDialog
        open
        onClose={requestClose}
        onConfirm={() => onConfirm(note)}
        variant={isApprove ? 'destructive' : 'warning'}
        title={isApprove ? t('admin.accountDeletionRequestDetail.confirm.approveTitle') : t('admin.accountDeletionRequestDetail.confirm.rejectTitle')}
        message={isApprove ? t('admin.accountDeletionRequestDetail.confirm.approveDescription') : t('admin.accountDeletionRequestDetail.confirm.rejectDescription')}
        confirmLabel={isApprove ? t('admin.accountDeletionRequestDetail.confirm.approve') : t('admin.accountDeletionRequestDetail.confirm.reject')}
        confirmDisabled={typedEmail.trim() !== user.email || (!isApprove && note === '')}
        isLoading={busy}
        scrollBody
        dialogTestId="deletion-request-decision-dialog"
        confirmTestId="deletion-request-decision-confirm"
      >
        <div className="space-y-3 text-sm">
          <p className="[overflow-wrap:anywhere]">
            {user.name && <span className="font-medium">{user.name} </span>}
            <span className="font-mono">{user.email}</span>
          </p>

          <label htmlFor="confirm-email" className="block font-medium">
            {t('admin.accountDeletionRequestDetail.confirm.emailLabel')}
          </label>
          <input
            id="confirm-email"
            ref={fieldRef}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={typedEmail}
            onChange={(e) => setTypedEmail(e.target.value)}
            readOnly={busy}
            placeholder={user.email}
            className={`${FIELD} h-10 px-3 font-mono`}
          />

          <label htmlFor="admin-note" className="block font-medium">
            {t('admin.accountDeletionRequestDetail.confirm.noteLabel')} {!isApprove && <span className="text-destructive-ink">*</span>}
            {isApprove && <span className="text-muted-foreground"> {t('admin.accountDeletionRequestDetail.confirm.optionalSuffix')}</span>}
          </label>
          <textarea
            id="admin-note"
            rows={3}
            value={adminNote}
            onChange={(e) => setAdminNote(e.target.value)}
            readOnly={busy}
            maxLength={2000}
            placeholder={isApprove
              ? t('admin.accountDeletionRequestDetail.confirm.approvePlaceholder')
              : t('admin.accountDeletionRequestDetail.confirm.rejectPlaceholder')}
            className={`${FIELD} p-2`}
            required={!isApprove}
          />
          <DialogError message={error} />
        </div>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
