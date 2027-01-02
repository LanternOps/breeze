import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PREVIEW_REASON_MAX_LENGTH, PREVIEW_REASON_MIN_LENGTH } from '@breeze/shared';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '../../lib/i18n';

export interface PreviewDialogFeature {
  name: string;
  description: string;
}

export interface PreviewDialogProps {
  open: boolean;
  feature: PreviewDialogFeature;
  partnerName: string;
  onClose: () => void;
  /** Called with the trimmed reason once it has at least PREVIEW_REASON_MIN_LENGTH characters. */
  onConfirm: (reason: string) => void;
  /** The write is in flight: Confirm shows progress and Cancel waits. */
  isLoading?: boolean;
}

/**
 * The switch-on and switch-off confirmations of Administration → Preview features.
 * Both ask for a written reason (trimmed, PREVIEW_REASON_MIN_LENGTH to
 * PREVIEW_REASON_MAX_LENGTH characters, as the API requires), which is kept in the
 * audit log. Switching on is a warning (the feature is not finished); switching off
 * is destructive (the feature disappears for the partner).
 */
function PreviewReasonDialog({
  mode,
  open,
  feature,
  partnerName,
  onClose,
  onConfirm,
  isLoading = false,
}: PreviewDialogProps & { mode: 'on' | 'off' }) {
  const { t } = useTranslation('admin');
  const [reason, setReason] = useState('');
  const reasonId = useId();
  const hintId = useId();

  // Every opening starts with an empty reason: a reason belongs to one change.
  useEffect(() => {
    if (open) setReason('');
  }, [open]);

  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Not `autoFocus`: that is before the window noted where focus goes back to (see ReasonDialog).
  useEffect(() => {
    if (open) fieldRef.current?.focus();
  }, [open]);

  const trimmed = reason.trim();
  const reasonOk = trimmed.length >= PREVIEW_REASON_MIN_LENGTH && trimmed.length <= PREVIEW_REASON_MAX_LENGTH;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: open && reason !== '', busy: isLoading, closesOnHash: false, onClose });
  const vars = { feature: feature.name, partner: partnerName };

  return (
    <>
      <ConfirmDialog
        open={open}
        onClose={requestClose}
        onConfirm={() => {
          if (reasonOk) onConfirm(trimmed);
        }}
        variant={mode === 'on' ? 'warning' : 'destructive'}
        title={mode === 'on' ? t('previewFeatures.dialog.onTitle', vars) : t('previewFeatures.dialog.offTitle', vars)}
        message={mode === 'on' ? feature.description : t('previewFeatures.dialog.offMessage')}
        confirmLabel={mode === 'on' ? t('previewFeatures.dialog.onConfirm') : t('previewFeatures.dialog.offConfirm')}
        confirmDisabled={!reasonOk}
        isLoading={isLoading}
        confirmTestId="preview-dialog-confirm"
        dialogTestId="preview-dialog-body"
      >
        {mode === 'on' && (
          <p className="mb-3 text-sm font-medium text-foreground" data-testid="preview-dialog-unsupported">
            {t('previewFeatures.dialog.unsupported')}
          </p>
        )}
        <label htmlFor={reasonId} className="mb-1 block text-sm font-medium text-foreground">
          {t('previewFeatures.dialog.reasonLabel')}
        </label>
        <textarea
          id={reasonId}
          ref={fieldRef}
          data-testid="preview-dialog-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={PREVIEW_REASON_MAX_LENGTH}
          rows={3}
          aria-describedby={hintId}
          className="w-full rounded-md border bg-background px-3 py-2 text-sm text-foreground dark:[color-scheme:dark]"
        />
        <p id={hintId} className="mt-1 text-xs text-muted-foreground">
          {t('previewFeatures.dialog.reasonHint', { min: PREVIEW_REASON_MIN_LENGTH })}
        </p>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}

export function SwitchOnPreviewDialog(props: PreviewDialogProps) {
  return <PreviewReasonDialog mode="on" {...props} />;
}

export function SwitchOffPreviewDialog(props: PreviewDialogProps) {
  return <PreviewReasonDialog mode="off" {...props} />;
}
