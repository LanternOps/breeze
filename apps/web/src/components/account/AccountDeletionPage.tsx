import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, ShieldAlert } from 'lucide-react';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '../../stores/auth';
import { ActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { FormError } from '../auth/FormMessage';
import { PageHeader } from '../shared/PageHeader';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface PendingRequest {
  requestId: string;
  status: 'pending' | 'processing' | 'completed' | 'cancelled';
  requestedAt: string;
  processBy: string;
  reason: string | null;
}

const REQUEST_URL = '/auth/account-deletion-request';
const REQUIRED_CONFIRMATION = 'DELETE';

const longDate = (input: string) => formatDate(input, { year: 'numeric', month: 'long', day: 'numeric' });

/** What to say beside the form; null when the session ended, which the sign-in page takes over. */
function failureText(err: unknown, fallback: string): string | null {
  if (!(err instanceof ActionError)) return fallback;
  return err.status === 401 ? null : err.message;
}

/** The status in the server's refusal to cancel: its text is the only place that names it. */
const statusInRefusal = (err: ActionError) => /status "(\w+)"/.exec(err.message)?.[1];

export default function AccountDeletionPage() {
  const { t } = useTranslation('common');
  const user = useAuthStore((s) => s.user);

  const read = useRead<{ pending: PendingRequest | null }>(
    REQUEST_URL,
    async (url) => readBody(await fetchWithAuth(url)),
    { keepOnFailure: () => true },
  );
  // The answer to a request or a cancellation counts until the status is read again.
  const [changed, setChanged] = useState<{ since: Date | null; pending: PendingRequest | null } | null>(null);
  const shown = useRef(read.loadedAt);
  shown.current = read.loadedAt;
  // Approved while the person cancelled: the status answers with waiting requests
  // only, so its "none" must not offer a new request while the account is deleted.
  const [approved, setApproved] = useState<PendingRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [reason, setReason] = useState('');

  const pending = approved ?? (changed && changed.since === read.loadedAt ? changed.pending : read.data?.pending) ?? null;
  const recordedId = pending?.requestId;
  // A recorded request ends the form, a cancelled one ends its own error, also
  // when the answer was lost and only the next read says so.
  useEffect(() => {
    if (recordedId) {
      setPassword('');
      setConfirmation('');
      setReason('');
      setSubmitError(null);
    } else setCancelError(null);
  }, [recordedId]);

  // The result takes the place of the button that asked for it. Its heading takes
  // the focus then, and only then: not when the page opens on a waiting request.
  const rootRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLHeadingElement>(null);
  const acted = useRef(false);
  const focusHeadingAfter = useFocusAfterAction(rootRef);
  const status = pending?.status;
  useEffect(() => {
    if (!acted.current || !recordedId) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    acted.current = false;
    resultRef.current?.focus();
  }, [recordedId, status]);

  // The server confirms the request with the password. Absent means not known yet.
  const noPassword = user?.hasPassword === false;

  const passwordId = useId();
  const confirmId = useId();
  const reasonId = useId();
  const formErrId = useId();

  const canSubmit = !busy && password.trim().length > 0
    && confirmation.trim().toUpperCase() === REQUIRED_CONFIRMATION;

  /** What the server answered, until the status is read again: that read also replaces one still on its way. */
  const settle = (answer: PendingRequest | null) => {
    setChanged({ since: shown.current, pending: answer });
    read.reload();
  };

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    acted.current = true;
    setBusy(true);
    setSubmitError(null);
    try {
      const received = await runAction<PendingRequest>({
        request: () => fetchWithAuth(REQUEST_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password, reason: reason.trim() || undefined }),
        }),
        errorFallback: t('account.deletion.errors.submit'),
        // Said beside the form.
        suppressErrorToast: () => true,
        onUnauthorized: handleSessionExpired,
      });
      settle(received);
    } catch (err) {
      setSubmitError(failureText(err, t('account.deletion.errors.submit')));
      if (mayHaveHappened(err)) read.reload();
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel(request: PendingRequest) {
    acted.current = true;
    focusHeadingAfter();
    setBusy(true);
    setCancelError(null);
    try {
      await runAction({
        request: () => fetchWithAuth(`${REQUEST_URL}/${request.requestId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'cancelled' }),
        }),
        successMessage: t('account.deletion.cancelled'),
        errorFallback: t('account.deletion.errors.cancel'),
        suppressErrorToast: () => true,
        onUnauthorized: handleSessionExpired,
      });
      settle(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 409) {
        const status = statusInRefusal(err);
        if (status === 'processing' || status === 'completed') {
          setApproved({ ...request, status });
          return;
        }
        if (status === 'cancelled') {
          settle(null);
          return;
        }
      }
      setCancelError(failureText(err, t('account.deletion.errors.cancel')));
      // After a lost answer or an unknown conflict "none waiting" could also mean
      // approved: the request stays, and cancelling again gets the status.
      if (err instanceof ActionError && err.status === 404) read.reload();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={rootRef} className="mx-auto w-full max-w-2xl space-y-6 px-4 py-12">
      <div className="space-y-2">
        <a
          href="/settings"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('account.backToSettings')}
        </a>
        <PageHeader title={t('account.deletion.title')} description={noPassword && !pending ? undefined : t('account.deletion.description')} />
      </div>

      <ReadRegion read={read} label={t('account.deletion.title')} errorTitle={t('account.deletion.errors.load')} layout="block" testId="account-deletion">
        {() => (pending ? (
        <PendingState headingRef={resultRef} request={pending} onCancel={handleCancel} cancelling={busy} error={cancelError} />
      ) : noPassword ? (
        <p data-testid="account-deletion-no-password" className="rounded-lg border bg-card p-6 text-sm shadow-xs">
          {t('account.deletion.noPassword')}
        </p>
      ) : (
        <form
          onSubmit={handleSubmit}
          className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
          aria-describedby={submitError ? formErrId : undefined}
        >
          <section className="space-y-2 rounded-md border bg-muted/40 p-4 text-sm">
            <p className="font-medium text-foreground">{t('account.signedInAs')}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-muted-foreground">
              <dt>{t('labels.name')}</dt>
              <dd className="text-foreground">{user?.name ?? '—'}</dd>
              <dt>{t('account.email')}</dt>
              <dd className="text-foreground">{user?.email ?? '—'}</dd>
            </dl>
          </section>

          <div
            role="note"
            className="flex gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-foreground"
          >
            <AlertTriangle className="mt-0.5 h-5 w-5 flex-none text-destructive" aria-hidden />
            <div className="space-y-1">
              <p className="font-medium text-destructive">{t('account.deletion.warningTitle')}</p>
              <p className="text-muted-foreground">
                {t('account.deletion.warningDescription')}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor={passwordId} className="text-sm font-medium">
              {t('account.deletion.confirmPassword')}
            </label>
            <input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="space-y-2">
            <label htmlFor={confirmId} className="text-sm font-medium">
              {t('account.deletion.typePrefix')} <span className="font-mono text-destructive">DELETE</span> {t('account.deletion.typeSuffix')}
            </label>
            <input
              id={confirmId}
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              required
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="space-y-2">
            <label htmlFor={reasonId} className="text-sm font-medium">
              {t('account.deletion.reason')}
            </label>
            <textarea
              id={reasonId}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={2000}
              placeholder={t('account.deletion.reasonPlaceholder')}
              className="w-full rounded-md border bg-background p-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div id={formErrId} role="alert" className="empty:sr-only">
            {submitError && (
              <div
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <ShieldAlert className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
                <span>{submitError}</span>
              </div>
            )}
          </div>

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
            <a
              href="/settings"
              className="inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium hover:bg-muted"
            >
              {t('actions.cancel')}
            </a>
            <button
              type="submit"
              disabled={!canSubmit}
              aria-busy={busy || undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy ? t('account.deletion.submitting') : t('account.deletion.submit')}
            </button>
          </div>
        </form>
        ))}
      </ReadRegion>
    </div>
  );
}

function PendingState({
  headingRef,
  request,
  onCancel,
  cancelling,
  error,
}: {
  headingRef: RefObject<HTMLHeadingElement | null>;
  request: PendingRequest;
  onCancel: (request: PendingRequest) => void;
  cancelling: boolean;
  error: string | null;
}) {
  const { t } = useTranslation('common');
  const waiting = request.status === 'pending';
  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex gap-3">
        <CheckCircle2 className="h-6 w-6 flex-none text-primary" aria-hidden />
        <div className="space-y-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{waiting ? t('account.deletion.received') : t('account.deletion.approved')}</h2>
          {waiting ? (
            <p className="text-sm text-muted-foreground">
              {t('account.deletion.processedByPrefix')}{' '}
              <strong className="text-foreground">{longDate(request.processBy)}</strong>.
            </p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">{t('account.deletion.approvedDescription')}</p>
          )}
        </div>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border bg-muted/40 p-4 text-sm">
        <dt className="text-muted-foreground">{t('account.deletion.reference')}</dt>
        <dd className="font-mono text-foreground">{request.requestId}</dd>
        <dt className="text-muted-foreground">{t('account.deletion.submitted')}</dt>
        <dd className="text-foreground">{longDate(request.requestedAt)}</dd>
        <dt className="text-muted-foreground">{t('account.deletion.processesBy')}</dt>
        <dd className="text-foreground">{longDate(request.processBy)}</dd>
      </dl>

      <FormError>{error}</FormError>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
        <a
          href="/"
          className="inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium hover:bg-muted"
        >
          {t('account.returnDashboard')}
        </a>
        {waiting && (
        <button
          type="button"
          onClick={() => onCancel(request)}
          disabled={cancelling}
          className="inline-flex h-10 items-center justify-center rounded-md border border-destructive/40 px-4 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {cancelling ? t('account.deletion.cancelling') : t('account.deletion.cancelRequest')}
        </button>
        )}
      </div>
    </div>
  );
}
