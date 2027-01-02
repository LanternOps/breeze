import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { handleActionError } from '../../lib/runAction';
import { formatDateTime } from '../../lib/dateTimeFormat';
import { autopayButton } from './autopayUi';
import { readAutopay, mutateAutopay, methodLabel, needsAttentionReason, skippedAutopayReason, type AutopayRow } from './autopayClient';
import { useBillingStepUp, suppressBillingStepUpToast } from './useBillingStepUp';
const actionResults = { pause: 'autopay.result.paused', resume: 'autopay.result.resumed', turn_off: 'autopay.result.turnedOff' } as const;
/** The resources and the access that Stripe lists for a restricted key. The
 *  names of the resources are Stripe's own, as in its API, in every language. */
const STRIPE_PERMISSIONS: Record<string, { resource: string; access: 'read' | 'write' }> = {
  customers_write: { resource: 'Customers', access: 'write' },
  setup_intents_write: { resource: 'SetupIntents', access: 'write' },
  payment_intents_write: { resource: 'PaymentIntents', access: 'write' },
  payment_methods_write: { resource: 'PaymentMethods', access: 'write' },
  mandates_read: { resource: 'Mandates', access: 'read' },
};
const { primary: primaryButton, secondary: secondaryButton, danger: dangerButton } = autopayButton;
export default function OrgAutopayCard({ orgId }: { orgId: string }) {
  // A new organization gets fresh state, including confirmations and action results.
  return <OrgAutopayCardContent key={orgId} orgId={orgId} />;
}
function OrgAutopayCardContent({ orgId }: { orgId: string }) {
  const generation = useRef(0);
  const { t } = useTranslation('billing');
  const [row, setRow] = useState<AutopayRow | null>(null); const [error, setError] = useState(false);
  const [recipient, setRecipient] = useState(''); const [busy, setBusy] = useState(false);
  const [warning,setWarning]=useState(false);
  const [off, setOff] = useState(false); const [result, setResult] = useState('');
  // Sending the request to an address other than the billing contact asks for a second factor.
  const stepUp = useBillingStepUp();
  const load = useCallback(async () => {
    const current = generation.current;
    try {
      const next = await readAutopay<AutopayRow>(`/orgs/${orgId}/autopay`);
      if (current !== generation.current) return;
      setRow(next); setError(false);
    } catch {
      if (current === generation.current) setError(true);
    }
  }, [orgId]);
  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load]);
  async function act(action: 'request' | 'pause' | 'resume' | 'turn_off') {
    if (busy) return; setBusy(true);
    const current = generation.current;
    try {
      if (action === 'request') {
        const sentTo = t('autopay.requestSentTo', { email: recipient.trim() || row?.billingContact?.email?.trim() || '' });
        const override = recipient.trim();
        const outcome = await stepUp.run(stepUpGrant => mutateAutopay<{ requested: string[]; skipped: { orgId: string; reason: string }[] }>(
          '/billing/autopay/requests', { orgIds: [orgId], ...(override ? { recipientOverride: override } : {}),
            ...(stepUpGrant ? { stepUpGrant } : {}) }, 'POST', sentTo, suppressBillingStepUpToast));
        // Closed at the confirmation: no request was sent.
        if (!outcome.confirmed || current !== generation.current) return;
        const response = outcome.value;
        setWarning(response.skipped.length>0);
        setResult(response.skipped.map(item => skippedAutopayReason(item.reason)).join(', ') || sentTo);
      } else {
        const done = t(/* i18n-dynamic */ actionResults[action]);
        await mutateAutopay(`/orgs/${orgId}/autopay`, { action }, 'PATCH', done);
        if (current !== generation.current) return;
        setWarning(false);setResult(done);
      }
      setOff(false); await load();
    } catch (e) {
      if (current === generation.current) handleActionError(e, t('autopay.error'));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  const stripePermission = (code: string): string => {
    const known = STRIPE_PERMISSIONS[code];
    if (!known) return code;
    return known.access === 'read'
      ? t('autopay.stripePermission.read', { resource: known.resource })
      : t('autopay.stripePermission.write', { resource: known.resource });
  };
  if (error) return <p data-testid="autopay-org-error" role="alert">{t('autopay.error')}</p>;
  if (!row) return <p>{t('autopay.loading')}</p>;
  const requested = row.status === 'requested'; const active = row.enrollment?.status === 'active';
  const canRequest = !active && row.enrollment?.status !== 'paused';
  const email = recipient.trim() || row.billingContact?.email || '';
  const stripeReady = !!row.stripeReadiness?.ready;
  const hasRecipient = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  // What the disabled "Send request" points at for its reason.
  const requestOffWhy = !stripeReady ? 'autopay-stripe-not-ready' : !hasRecipient ? 'autopay-request-why' : undefined;
  const effectiveFrom = row.enrollment?.effectiveFrom;
  return <section data-testid="autopay-org-card" className="space-y-3 rounded-lg border bg-card p-6">
    <h2 className="text-lg font-semibold">{t('autopay.enrollmentTitle')}</h2>
    <p data-testid="autopay-status" className="text-sm font-medium">{t(/* i18n-dynamic */ `autopay.status.${row.status}`)}</p>
    {(row.requestNoticeStatus==='failed'||row.requestNoticeStatus==='handler_failed')&&<p role="alert" data-testid="autopay-request-delivery" className="text-sm text-amber-800 dark:text-amber-200">{t('autopay.requestDeliveryFailed')}</p>}
    {row.method && <p className="text-sm">{methodLabel(row.method)}</p>}
    {row.method?.status === 'pending_verification' && <p className="text-sm">{t('autopay.pending')}</p>}
    {effectiveFrom && <p data-testid="autopay-effective" className="text-sm text-muted-foreground">
      {t('autopay.effective', { date: formatDateTime(effectiveFrom, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>}
    {row.enrollment?.needsAttentionReason && <p role="alert" data-testid="autopay-attention-reason" className="text-sm text-amber-800 dark:text-amber-200">
      {needsAttentionReason(row.enrollment.needsAttentionReason)}</p>}
    {!stripeReady && <p id="autopay-stripe-not-ready" role="alert" data-testid="autopay-stripe-not-ready" className="text-sm text-amber-800 dark:text-amber-200">{t('autopay.stripeNotReady', {permissions:row.stripeReadiness?.missing.map(stripePermission).join(', ') || t('autopay.stripeDisconnected')})}</p>}
    {canRequest && <label className="block text-sm font-medium">{t('autopay.recipient')}<input data-testid="autopay-recipient" type="email" value={recipient}
      className="mt-1 block w-full rounded-md border bg-background px-3 py-1.5 text-sm font-normal"
      placeholder={row.billingContact?.email ?? ''} onChange={e => setRecipient(e.target.value)} /></label>}
    {canRequest && stripeReady && !hasRecipient && <p id="autopay-request-why" className="text-xs text-muted-foreground">{t('autopay.skipNoContact')}</p>}
    <div className="flex flex-wrap gap-2">
      {canRequest && <button type="button" data-testid="autopay-request" className={primaryButton} disabled={busy || !!requestOffWhy} aria-describedby={requestOffWhy} onClick={() => void act('request')}>
        {t(/* i18n-dynamic */ requested ? 'autopay.resend' : 'autopay.request')}</button>}
      {active && <button type="button" data-testid="autopay-pause" className={secondaryButton} disabled={busy} onClick={() => void act('pause')}>{t('autopay.pause')}</button>}
      {row.enrollment?.status === 'paused' && <button type="button" data-testid="autopay-resume" className={primaryButton} disabled={busy} onClick={() => void act('resume')}>{t('autopay.resume')}</button>}
      {row.enrollment && row.enrollment.status !== 'cancelled' && <button type="button" data-testid="autopay-turn-off" className={secondaryButton} disabled={busy} onClick={() => setOff(true)}>{t('autopay.turnOff')}</button>}
    </div>
    {off && <div data-testid="autopay-off-confirm" className="space-y-2 rounded-md border p-3"><p className="text-sm">{t('autopay.processingWarning')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-testid="autopay-off-confirm-submit" className={dangerButton} disabled={busy} onClick={() => void act('turn_off')}>{t('autopay.turnOff')}</button>
        <button type="button" data-testid="autopay-off-cancel" className={secondaryButton} onClick={() => setOff(false)}>{t('autopay.cancel')}</button>
      </div></div>}
    {stepUp.prompt}
    {result && <p role={warning?'alert':'status'} className={warning?'text-sm text-amber-800 dark:text-amber-200':'text-sm'} data-testid="autopay-org-result">{result}</p>}
  </section>;
}
