import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction } from '../../lib/runAction';
import { formatNumber } from '../../lib/i18n/format';
import { ErrorState } from '../shared/states';
import { showToast } from '../shared/Toast';
import { PlatformAdminOnly } from './PlatformAdminOnly';
import { whatHappens } from './TrustActionDialog';
import { codeLabel, domainStateLabel, ipSourceLabel, suspendLeftoversText, type SuspendLeftovers } from './serverCodeLabels';
import { DialogError, useDialogAction } from './useDialogAction';
// Initializes the shared i18next singleton before the island renders translated text.
import '../../lib/i18n';

type T = TFunction<'admin'>;
type InvalidReason = 'bad_signature' | 'expired' | 'used' | 'operator_mismatch';
type TrustAction = 'approve' | 'suspend';

interface EvidenceCard {
  partner: {
    id: string;
    name: string;
    slug: string;
    plan: string;
    status: string;
    trustState: string;
  };
  signup: { ip: string | null; ipClass: string; asn: number | null; source?: string | null };
  identity: {
    userName: string | null;
    userEmail: string | null;
    cardholderName: string | null;
    namesMatch: boolean | null;
  };
  billing: {
    distinctPaymentMethods: number;
    failedAttempts: number;
    region: string | null;
  };
  devices: Array<{
    hostname: string;
    enrollmentIpClass: string;
    isVirtual: boolean;
    enrollmentIp: string | null;
  }>;
  denials24h: number;
  sendingDomains: Array<{ domain: string; status: string; verifiedAt: string | null }>;
  matchedSuspendedAxes: Array<'email_domain' | 'billing_card_fingerprint'>;
}

type ValidPreview = {
  valid: true;
  action: TrustAction;
  partner: { id: string; name: string; slug: string; plan: string; trustState: string };
  card: EvidenceCard;
};

type PageState =
  | { kind: 'loading' }
  | { kind: 'signedOut' }
  | { kind: 'forbidden' }
  | { kind: 'invalid'; reason: InvalidReason }
  | { kind: 'error' }
  | { kind: 'ready'; preview: ValidPreview }
  /** `trustState`: null for a suspension, which is a state of the account. `left`: what it could not end. */
  | { kind: 'success'; action: TrustAction; trustState: string | null; left: string[] };

/** The answer to a suspension, and to one that was not finished everywhere. */
type ActionAnswer = SuspendLeftovers & { trustState?: string; error?: unknown };

/** The server's one answer to a wrong code, too many of them, and a link that is no longer good. */
const REFUSED = 'Invalid or expired trust action';

const invalidText = (t: T, reason: InvalidReason): string => ({
  expired: t('admin.trustAct.invalid.expired'),
  used: t('admin.trustAct.invalid.used'),
  operator_mismatch: t('admin.trustAct.invalid.operator_mismatch'),
  bad_signature: t('admin.trustAct.invalid.bad_signature'),
}[reason] ?? t('admin.trustAct.invalid.bad_signature'));

function Fact({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return <div><dt className="text-muted-foreground">{label}</dt><dd className="font-medium" data-testid={testId}>{children}</dd></div>;
}

/** The queue is where the same partner can be decided on without this link, which works once. */
function QueueLink() {
  const { t } = useTranslation('admin');
  return <a href="/admin/trust-queue" className="text-sm font-medium text-primary underline underline-offset-4">{t('admin.trustAct.openQueue')}</a>;
}

export default function TrustActionPage() {
  const { t } = useTranslation('admin');
  const [state, setState] = useState<PageState>({ kind: 'loading' });
  /** The error stays on screen while it is read again, so that Retry keeps focus. */
  const [reading, setReading] = useState(true);
  const [token, setToken] = useState('');
  const [totp, setTotp] = useState('');
  const { busy, error, run } = useDialogAction();
  /** The server broke off, or its answer did not arrive: the last try may have been done. */
  const [unclear, setUnclear] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const outcomeRef = useRef<HTMLHeadingElement>(null);

  /** Once the page is gone nobody reads it: a toast then says the outcome. */
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);

  // Only the newest read may answer, and none after the page is gone.
  const readSeq = useRef(0);

  const load = useCallback(async () => {
    setReading(true);
    const seq = ++readSeq.current;
    const queryToken = new URLSearchParams(window.location.search).get('token') ?? '';
    setToken(queryToken);
    try {
      const response = await fetchWithAuth(
        `/admin/trust/act/preview?token=${encodeURIComponent(queryToken)}`,
      );
      if (seq !== readSeq.current) return;
      if (response.status === 401 || response.status === 403) {
        setState({ kind: response.status === 401 ? 'signedOut' : 'forbidden' });
        return;
      }
      if (!response.ok) {
        setState({ kind: 'error' });
        return;
      }
      const body = await response.json() as ValidPreview | { valid: false; reason: InvalidReason };
      if (seq !== readSeq.current) return;
      setState(body.valid ? { kind: 'ready', preview: body } : { kind: 'invalid', reason: body.reason });
    } catch {
      if (seq === readSeq.current) setState({ kind: 'error' });
    } finally {
      if (seq === readSeq.current) setReading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { readSeq.current += 1; };
  }, [load]);

  // The form is gone with the outcome, and the focus with it.
  const succeeded = state.kind === 'success';
  useEffect(() => { if (succeeded) outcomeRef.current?.focus(); }, [succeeded]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (state.kind !== 'ready' || totp.length !== 6 || busy) return;
    const { action, partner: { name } } = state.preview;
    const suspends = action === 'suspend';
    const notFinished = t('admin.trustQueue.partialSuspend', { name });
    const succeed = (answer: ActionAnswer | null | undefined) => {
      const leftovers = suspends ? suspendLeftoversText(t, name, answer) : null;
      if (!onPage.current) {
        if (leftovers) showToast({ type: 'warning', duration: 0, message: leftovers });
        return;
      }
      setState({
        kind: 'success',
        action,
        trustState: suspends ? null : answer?.trustState ?? null,
        left: [answer?.error === 'partial_suspend' ? notFinished : null, leftovers].filter((text) => text !== null),
      });
    };
    const done = suspends ? t('admin.trustQueue.done.suspend') : t('admin.trustQueue.done.approve');
    // Said when no answer came, or one without a reason.
    const errorFallback = t('admin.trustAct.unclear');
    setUnclear(false);
    const result = await run(errorFallback, (options) => runAction<ActionAnswer | null>({
      ...options,
      request: () => fetchWithAuth('/admin/trust/act', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, totp }),
      }),
      errorFallback,
      friendly: (code) => (code === 'partial_suspend' ? notFinished : code === REFUSED ? t('admin.trustAct.refused') : undefined),
      // The page says it in its heading, which takes the focus.
      successMessage: () => (onPage.current ? '' : done),
    }));
    if (result.ok) {
      succeed(result.data);
      return;
    }
    const answer = result.body as ActionAnswer | null | undefined;
    if (answer?.error === 'partial_suspend') {
      // The partner is suspended all the same, and the link is used up.
      succeed(answer);
      return;
    }
    setUnclear(result.status === 0 || result.status >= 500);
    // What is typed next takes the place of this code: one that was checked is not accepted again.
    codeRef.current?.focus();
    codeRef.current?.select();
  };

  if (state.kind === 'loading') {
    return <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t('admin.trustAct.loading')}</p>;
  }
  if (state.kind === 'forbidden') {
    return <PlatformAdminOnly title={t('pages:titles.adminTrustAct')} testId="trust-action-requires-platform-admin" />;
  }
  if (state.kind === 'signedOut') {
    return <p role="alert" className="rounded-lg border bg-card p-6">{t('admin.trustQueue.requiresPlatformAdmin')}</p>;
  }
  if (state.kind === 'invalid') {
    return <p role="alert" className="rounded-lg border bg-card p-6">{invalidText(t, state.reason)}</p>;
  }
  if (state.kind === 'error') {
    return <ErrorState testId="trust-action-error" title={t('admin.trustAct.loadFailed')} busy={reading} onRetry={() => void load()} />;
  }
  if (state.kind === 'success') {
    return (
      <div className="rounded-lg border bg-card p-6" data-testid="trust-action-success">
        <h1 ref={outcomeRef} tabIndex={-1} className="text-xl font-semibold focus:outline-hidden">
          {state.action === 'suspend' ? t('admin.trustQueue.done.suspend') : t('admin.trustQueue.done.approve')}
        </h1>
        {state.trustState && (
          <p className="mt-2 text-sm text-muted-foreground">{t('admin.trustQueue.columns.trustState')}: <strong className="text-foreground">{codeLabel(t, 'trustState', state.trustState)}</strong></p>
        )}
        {state.left.length > 0 && (
          <div role="alert" className="mt-4 space-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm [overflow-wrap:anywhere]">
            {state.left.map((text) => <p key={text}>{text}</p>)}
            <QueueLink />
          </div>
        )}
      </div>
    );
  }

  const { preview } = state;
  const { card } = preview;
  const suspends = preview.action === 'suspend';
  const orMissing = (value: string | number | null) => value ?? t('admin.trustQueue.notAvailable');
  const yesOrNo = (value: boolean) => (value ? t('admin.trustQueue.yes') : t('admin.trustQueue.no'));

  return (
    <div className="mx-auto max-w-4xl space-y-6 [overflow-wrap:anywhere]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          {suspends ? t('admin.trustQueue.dialog.title.suspend', { name: preview.partner.name }) : t('admin.trustQueue.dialog.title.approve', { name: preview.partner.name })}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('admin.trustAct.description')}</p>
      </div>

      <section className="rounded-lg border bg-card p-6" aria-labelledby="partner-summary-heading">
        <h2 id="partner-summary-heading" className="text-lg font-semibold">{t('admin.trustAct.summary')}</h2>
        <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <Fact label={t('admin.trustQueue.columns.partner')}>{preview.partner.name} ({preview.partner.slug})</Fact>
          <Fact label={t('admin.trustQueue.columns.plan')}>{preview.partner.plan}</Fact>
          <Fact label={t('admin.trustQueue.columns.trustState')}>{codeLabel(t, 'trustState', preview.partner.trustState)}</Fact>
          <Fact label={t('admin.trustQueue.columns.signupIp')}>{codeLabel(t, 'ipClass', card.signup.ipClass)}</Fact>
          <Fact label={t('admin.trustAct.asn')}>{orMissing(card.signup.asn)}</Fact>
          <Fact label={t('admin.trustAct.ipSource')} testId="trust-action-ip-source">{ipSourceLabel(t, card.signup.ipClass, card.signup.source)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.denials')}>{formatNumber(card.denials24h)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.sendingDomains')} testId="trust-action-sending-domains">
            {card.sendingDomains.length
              ? card.sendingDomains.map((d) => `${d.domain} (${domainStateLabel(t, d.status)})`).join(', ')
              : t('admin.trustQueue.none')}
          </Fact>
        </dl>
      </section>

      <section className="rounded-lg border bg-card p-6" aria-labelledby="identity-billing-heading">
        <h2 id="identity-billing-heading" className="text-lg font-semibold">{t('admin.trustAct.identity')}</h2>
        <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
          <Fact label={t('admin.trustQueue.evidence.userName')}>{orMissing(card.identity.userName)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.cardholderName')}>{orMissing(card.identity.cardholderName)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.namesMatch')}>{card.identity.namesMatch === null ? t('admin.trustQueue.notAvailable') : yesOrNo(card.identity.namesMatch)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.paymentMethods')}>{formatNumber(card.billing.distinctPaymentMethods)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.paymentFailures')}>{formatNumber(card.billing.failedAttempts)}</Fact>
          <Fact label={t('admin.trustQueue.evidence.matchedAxes')}>
            {card.matchedSuspendedAxes.length
              ? card.matchedSuspendedAxes.map((axis) => codeLabel(t, 'matchedAxis', axis)).join(', ')
              : t('admin.trustQueue.none')}
          </Fact>
        </dl>
      </section>

      <section className="overflow-hidden rounded-lg border bg-card" aria-labelledby="devices-heading">
        <h2 id="devices-heading" className="p-6 pb-3 text-lg font-semibold">{t('admin.trustQueue.evidence.devices')}</h2>
        {card.devices.length === 0 ? (
          <p className="px-6 pb-6 text-sm text-muted-foreground">{t('admin.trustQueue.evidence.noDevices')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-6 py-3">{t('admin.trustQueue.evidence.hostname')}</th>
                  <th className="px-6 py-3">{t('admin.trustQueue.evidence.enrollmentIpClass')}</th>
                  <th className="px-6 py-3">{t('admin.trustQueue.evidence.virtual')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {card.devices.map((device, index) => (
                  <tr key={`${device.hostname}-${index}`}>
                    <td className="px-6 py-3 font-medium">{device.hostname}</td>
                    <td className="px-6 py-3">{codeLabel(t, 'ipClass', device.enrollmentIpClass)}</td>
                    <td className="px-6 py-3">{yesOrNo(device.isVirtual)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form onSubmit={submit} className="rounded-lg border bg-card p-6">
        <p
          id="trust-action-consequence"
          data-testid="trust-action-consequence"
          className={`mb-4 text-sm ${suspends ? 'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2' : ''}`}
        >
          {whatHappens(t, preview.action, { name: preview.partner.name, deviceCount: card.devices.length }, false)}
        </p>
        <label htmlFor="trust-action-totp" className="block text-sm font-medium">{t('admin.trustAct.code')}</label>
        <input
          ref={codeRef}
          id="trust-action-totp"
          data-testid="trust-action-totp"
          type="text"
          inputMode="numeric"
          pattern="[0-9]{6}"
          autoComplete="one-time-code"
          autoFocus
          aria-describedby="trust-action-consequence"
          maxLength={6}
          value={totp}
          onChange={(event) => setTotp(event.target.value.replace(/\D/g, '').slice(0, 6))}
          readOnly={busy}
          className="mt-2 h-10 w-48 rounded-md border bg-background px-3 font-mono text-lg tracking-widest"
          required
        />
        {error && (
          <div className="mt-4 space-y-2">
            <DialogError message={unclear ? t('admin.trustAct.unclear') : error} />
            <QueueLink />
          </div>
        )}
        <button
          type="submit"
          data-testid="trust-action-confirm"
          disabled={totp.length !== 6 || busy}
          className={`mt-4 block rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 ${
            suspends
              ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
              : 'bg-primary text-primary-foreground'
          }`}
        >
          {busy ? t('common:states.processing') : suspends ? t('admin.trustQueue.actions.suspend') : t('admin.trustQueue.actions.approve')}
        </button>
      </form>
    </div>
  );
}
