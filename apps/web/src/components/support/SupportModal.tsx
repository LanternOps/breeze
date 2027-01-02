import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { handleActionError, runAction } from '../../lib/runAction';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function SupportModal({ open, onClose }: Props) {
  const { t } = useTranslation('common');
  const { user } = useAuthStore();
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Sent or discarded: the next request starts empty.
  const closeEmpty = () => {
    setSubject('');
    setMessage('');
    onClose();
  };
  // The header outlives the page: who left gave the text up, and the window went with the page.
  useEffect(() => { document.addEventListener('astro:after-swap', closeEmpty); return () => document.removeEventListener('astro:after-swap', closeEmpty); });
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: subject.trim() !== '' || message.trim() !== '',
    busy: submitting,
    closesOnHash: false,
    onClose: closeEmpty,
  });

  const submit = async () => {
    if (!subject.trim() || !message.trim()) return;
    setSubmitting(true);
    const sendFailed = t('longTail.support.SupportModal.errors.sendFailed');
    const reasons: Record<string, string> = {
      not_configured: t('longTail.support.SupportModal.errors.notConfigured'),
      upstream_unavailable: t('longTail.support.SupportModal.errors.upstreamUnavailable'),
      upstream_invalid_response: t('longTail.support.SupportModal.errors.upstreamInvalidResponse'),
      rate_limited: t('longTail.support.SupportModal.errors.rateLimited'),
      invalid_body: t('longTail.support.SupportModal.errors.invalidBody'),
    };
    try {
      await runAction({
        request: () => fetchWithAuth('/support', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subject: subject.trim(), message: message.trim() }),
        }),
        errorFallback: sendFailed,
        successMessage: t('longTail.support.SupportModal.toasts.sent'),
        friendly: (code) => reasons[code] ?? sendFailed,
        // The route passes on the support service's own status: its 401 is no ended session.
        treatUnauthorizedAsError: true,
      });
      closeEmpty();
    } catch (err) {
      console.error('[support] send failed', err);
      handleActionError(err, sendFailed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        title={t('longTail.support.SupportModal.title')}
        labelledBy="support-title"
        className="max-h-full overflow-y-auto p-6"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 id="support-title" className="text-base font-semibold">{t('longTail.support.SupportModal.title')}</h2>
          <button
            type="button"
            onClick={requestClose}
            className="rounded p-1 hover:bg-muted"
            aria-label={t('common:actions.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">
          {t('longTail.support.SupportModal.sendingAs')}{' '}
          <span className="font-medium">{user?.name}</span> &lt;{user?.email}&gt;
        </p>
        <div className="space-y-3">
          <div>
            <label htmlFor="support-subject" className="mb-1 block text-sm font-medium">
              {t('longTail.support.SupportModal.subject')}
            </label>
            <input
              id="support-subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              maxLength={300}
              // Success empties both fields: nothing may be added meanwhile. Not disabled, so the focus stays.
              readOnly={submitting}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              placeholder={t('longTail.support.SupportModal.subjectPlaceholder')}
            />
          </div>
          <div>
            <label htmlFor="support-message" className="mb-1 block text-sm font-medium">
              {t('longTail.support.SupportModal.message')}
            </label>
            <textarea
              id="support-message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={10_000}
              readOnly={submitting}
              rows={8}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              placeholder={t('longTail.support.SupportModal.messagePlaceholder')}
            />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={requestClose}
            className="rounded-md border px-4 py-2 text-sm hover:bg-muted"
            disabled={submitting}
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={submitting || !subject.trim() || !message.trim()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? t('longTail.support.SupportModal.sending') : t('longTail.support.SupportModal.send')}
          </button>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
