import '@/lib/i18n';
import { useId, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { deviceLabelWithHostname } from '../../lib/deviceDisplayLabel';
import { navigateTo } from '@/lib/navigation';
import type { ElevationRequest } from './types';
import { requestTarget } from './requestTarget';
import { DialogHeader, ErrorAlert, btnGhostClass, inputClass } from './ui';

/** What the server says of a revoked elevation: `cleanup_pending` until the device confirmed the end. */
export interface RevokeAnswer {
  enforcementStatus?: string;
}

export default function PamRevokeModal({
  request,
  onClose,
  onActioned,
}: {
  request: ElevationRequest;
  onClose: () => void;
  /** Without an answer when the elevation had ended already. */
  onActioned: (answer?: RevokeAnswer) => void;
}) {
  const { t } = useTranslation('security');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: reason.trim() !== '', busy: submitting, onClose });
  const reasonId = useId();
  const titleId = useId();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !reason.trim()) return;
    setSubmitting(true);
    setError(null);

    try {
      const answer = await runAction<RevokeAnswer>({
        request: () =>
          fetchWithAuth(`/pam/elevation-requests/${request.id}/revoke`, {
            method: 'POST',
            body: JSON.stringify({ reason: reason.trim() }),
          }),
        errorFallback: t('pamPamRevokeModal.errors.revokeFailed', {
          defaultValue: 'Failed to revoke elevation',
        }),
        successMessage: t('pamPamRevokeModal.toasts.revoked', { defaultValue: 'Elevation revoked' }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      onActioned(answer);
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        if (err.status === 409) {
          // Already ended (race with expiry/another admin). runAction already
          // toasted the server message — just refresh the list, no extra toast.
          onActioned();
          return;
        }
        setError(err.message);
      } else {
        setError(
          err instanceof Error
            ? err.message
            : t('pamPamRevokeModal.errors.network', { defaultValue: 'Network error' }),
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = t('pamPamRevokeModal.title', { defaultValue: 'Revoke active elevation' });

  return (
    <>
    <Dialog open onClose={requestClose} title={modalTitle} labelledBy={titleId} maxWidth="md">
      <DialogHeader id={titleId} title={modalTitle} />
      <form onSubmit={handleSubmit} className="space-y-4 p-6">
        <p className="wrap-anywhere text-sm text-muted-foreground">
          <Trans
            i18nKey="pamPamRevokeModal.description"
            ns="security"
            values={{
              target: requestTarget(t, request),
              device: deviceLabelWithHostname(request.deviceDisplayName, request.deviceHostname, request.deviceId),
            }}
            defaults="Revokes the elevation for <target>{{target}}</target> on <device>{{device}}</device>. The access ends once the device confirms it."
            components={{
              target: <span className="font-medium text-foreground" />,
              device: <span className="font-medium text-foreground" />,
            }}
          />
        </p>

        <div>
          <label htmlFor={reasonId} className="mb-1 block text-sm font-medium">
            {t('pamPamRevokeModal.form.reasonRequired', { defaultValue: 'Reason (required)' })}
          </label>
          <textarea
            id={reasonId}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={2000}
            rows={3}
            required
            data-testid="pam-revoke-reason"
            className={inputClass}
            placeholder={t('pamPamRevokeModal.form.reasonPlaceholder', {
              defaultValue: 'Recorded in the audit trail',
            })}
          />
        </div>

        {error && <ErrorAlert>{error}</ErrorAlert>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={requestClose} disabled={submitting} className={btnGhostClass}>
            {t('common:actions.cancel', { defaultValue: 'Cancel' })}
          </button>
          <button
            type="submit"
            disabled={submitting || !reason.trim()}
            data-testid="pam-revoke-submit"
            className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-2 text-sm font-medium text-white shadow-xs transition-colors hover:bg-red-700 disabled:pointer-events-none disabled:opacity-50"
          >
            {submitting
              ? t('pamPamRevokeModal.actions.revoking', { defaultValue: 'Revoking…' })
              : t('pamPamRevokeModal.actions.revokeElevation', {
                  defaultValue: 'Revoke elevation',
                })}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}
