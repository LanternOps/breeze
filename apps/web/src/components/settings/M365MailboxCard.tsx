import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { showToast } from '../shared/Toast';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { replaceUrl } from '../../lib/replaceUrl';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { useUnsavedForm } from './unsavedForms';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import InboundOffNote from './InboundOffNote';

interface MailboxConnectionDTO {
  id: string;
  mailboxAddress: string;
  displayName: string | null;
  status: 'pending_consent' | 'connected' | 'error' | 'reauth_required' | 'disabled';
  lastPolledAt: string | null;
  lastMessageAt: string | null;
  verificationError: string | null;
  /**
   * Consecutive transient poll failures while still connected (#8308), parsed
   * from the API's `transientPollFailures: { count, lastAt } | null` (null when
   * healthy, and for Gmail rows). 0 when the API sends null.
   */
  transientPollFailureCount: number;
  /** Pending row whose consent attempt can no longer complete (#6936). */
  consentExpired: boolean;
  /**
   * The first poll after a connect leaves mail already in the inbox alone (#10863).
   * Null when there is nothing to say: a mailbox from before that existed, or an
   * older API.
   */
  connectBaseline: { skippedCount: number; complete: boolean } | null;
  /** ARC sealing domains of inline mail gateways this mailbox trusts (#10862). */
  trustedArcSealers: string[];
}

/** Fixed reason codes the consent callback may redirect back with (#6936). */
const CALLBACK_REASONS = new Set(['binding_mismatch', 'invalid_callback', 'expired']);

const MAILBOX_STATUSES = new Set<MailboxConnectionDTO['status']>([
  'pending_consent',
  'connected',
  'error',
  'reauth_required',
  'disabled',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isMailboxStatus(value: unknown): value is MailboxConnectionDTO['status'] {
  return (
    typeof value === 'string' &&
    MAILBOX_STATUSES.has(value as MailboxConnectionDTO['status'])
  );
}

function parseMailboxConnection(value: unknown): MailboxConnectionDTO | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.mailboxAddress !== 'string' || value.mailboxAddress.length === 0) return null;
  if (!isNullableString(value.displayName)) return null;
  if (!isMailboxStatus(value.status)) return null;
  if (!isNullableString(value.lastPolledAt) || !isNullableString(value.lastMessageAt)) return null;
  const verificationError = 'verificationError' in value ? value.verificationError : null;
  if (!isNullableString(verificationError)) return null;
  // Older API responses omitted the provider. An explicit non-Microsoft row
  // must never use the Microsoft reconnect or retest path.
  if (value.provider !== undefined && value.provider !== 'm365') return null;
  const consentExpired = value.status === 'pending_consent' && value.consentExpired === true;

  return {
    id: value.id,
    mailboxAddress: value.mailboxAddress,
    displayName: value.displayName,
    status: value.status,
    lastPolledAt: value.lastPolledAt,
    lastMessageAt: value.lastMessageAt,
    verificationError,
    transientPollFailureCount: parseTransientPollFailures(value.transientPollFailures),
    consentExpired,
    connectBaseline: parseConnectBaseline(value.connectBaseline),
    trustedArcSealers: Array.isArray(value.trustedArcSealers)
      ? value.trustedArcSealers.filter((s): s is string => typeof s === 'string')
      : [],
  };
}

function parseConnectBaseline(value: unknown): MailboxConnectionDTO['connectBaseline'] {
  if (!isRecord(value)) return null;
  const { skippedCount, completedAt } = value;
  if (typeof skippedCount !== 'number' || !Number.isInteger(skippedCount) || skippedCount < 0) return null;
  if (!isNullableString(completedAt)) return null;
  return { skippedCount, complete: completedAt !== null };
}

const MAX_ARC_SEALERS = 10;
// Client-side courtesy; the API's validator is the rule.
const ARC_SEALER_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function parseArcSealers(draft: string): string[] {
  return [...new Set(draft.split(/[\s,]+/).map((s) => s.toLowerCase()).filter(Boolean))];
}

function TrustedArcSealers({
  connection,
  canAdminMailbox,
  blockedReasonId,
  onSaved,
  onUnauthorized,
}: {
  connection: MailboxConnectionDTO;
  canAdminMailbox: boolean;
  /** The id of the text that says why this person cannot change it. Absent = they can. */
  blockedReasonId: string | undefined;
  onSaved: (sealers: string[]) => Promise<void>;
  onUnauthorized: () => void;
}) {
  const { t } = useTranslation('settings');
  const saved = connection.trustedArcSealers.join(', ');
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  /** The text that the last save sent. */
  const [sent, setSent] = useState<string | null>(null);
  // Only at first: a save that empties the list must not close the part with the focus in it.
  const [startsOpen] = useState(saved !== '');

  // Adopt a new server value only when `saved` actually changes. Derived during
  // render (not a mount-time effect) so a late passive effect can never overwrite
  // an edit the user made before it flushed (#11350). Text that was typed since
  // the save, or that is not saved at all, stays.
  const [lastSaved, setLastSaved] = useState(saved);
  if (lastSaved !== saved) {
    setLastSaved(saved);
    if (draft === lastSaved || draft === sent) setDraft(saved);
  }

  const sealers = parseArcSealers(draft);
  useUnsavedForm(sealers.join(', ') !== parseArcSealers(saved).join(', '));

  if (!canAdminMailbox) {
    return saved ? (
      <p className="text-xs text-muted-foreground" data-testid="m365-arc-sealers-readonly">
        {t('m365Mailbox.gatewayLabel')}: {saved}
      </p>
    ) : null;
  }

  const invalid = sealers.find((s) => !ARC_SEALER_RE.test(s));
  const tooMany = sealers.length > MAX_ARC_SEALERS;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSent(draft);
    let savedOk = false;
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/tickets/mailbox/connections/${connection.id}/trusted-arc-sealers`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sealers }),
          }),
        errorFallback: t('m365Mailbox.gatewaySaveFailed'),
        successMessage: t('m365Mailbox.gatewaySaved'),
        onUnauthorized,
      });
      savedOk = true;
    } catch (err) {
      setSent(null);
      if (!(err instanceof ActionError)) handleActionError(err, t('m365Mailbox.gatewaySaveFailed'));
    } finally {
      setSaving(false);
    }
    // Outside the save's error handling: a failed reload is not a failed save.
    if (savedOk) await onSaved(sealers).catch(() => {});
  };

  return (
    <details className="text-xs" open={startsOpen}>
      <summary className="cursor-pointer">{t('m365Mailbox.gatewayTitle')}</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="text-muted-foreground">{t('m365Mailbox.gatewayHint')}</p>
        <p className="text-muted-foreground">{t('m365Mailbox.gatewayWarning')}</p>
        <label className="flex flex-col gap-1">
          <span className="font-medium">{t('m365Mailbox.gatewayLabel')}</span>
          <input
            data-testid="m365-arc-sealers-input"
            className="rounded border bg-background px-2 py-1 text-sm disabled:opacity-50"
            value={draft}
            placeholder={t('m365Mailbox.gatewayPlaceholder')}
            disabled={blockedReasonId !== undefined}
            aria-describedby={blockedReasonId}
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        {invalid ? (
          <p className="text-destructive" data-testid="m365-arc-sealers-invalid">
            {t('m365Mailbox.gatewayInvalid', { value: invalid })}
          </p>
        ) : null}
        {tooMany ? (
          <p className="text-destructive">{t('m365Mailbox.gatewayTooMany', { max: MAX_ARC_SEALERS })}</p>
        ) : null}
        <div>
          <button
            type="button"
            data-testid="m365-arc-sealers-save"
            // `save` sends nothing twice; `disabled` would drop the focus.
            aria-disabled={saving || undefined}
            disabled={Boolean(invalid) || tooMany || blockedReasonId !== undefined}
            aria-describedby={blockedReasonId}
            className="text-sm text-primary hover:underline disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => void save()}
          >
            {t('m365Mailbox.gatewaySave')}
          </button>
        </div>
      </div>
    </details>
  );
}

/** Show the "polls keep failing" note from this many failed sweeps in a row
 * (about four and a half minutes at the 90 s sweep interval), so a single blip
 * stays quiet. */
const TRANSIENT_FAILURE_NOTICE_THRESHOLD = 3;

function parseTransientPollFailures(value: unknown): number {
  if (!isRecord(value)) return 0;
  const count = value.count;
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0;
}

const APP_ID_PLACEHOLDER = '<Breeze Ticketing app id>';

// The API serves the Breeze Ticketing app's public client id at runtime (#6935);
// a build-time PUBLIC_ var never reached prebuilt web images.
function parseAppId(body: unknown): string | null {
  if (!isRecord(body) || typeof body.appId !== 'string') return null;
  const trimmed = body.appId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function powershellSnippet(mailbox: string, appId: string | null): string {
  return [
    '# Run in Exchange Online PowerShell (Connect-ExchangeOnline) as a tenant admin:',
    `New-DistributionGroup -Name "Breeze Ticketing Mailboxes" -Type Security -Members "${mailbox}"`,
    `New-ApplicationAccessPolicy -AppId ${appId ?? APP_ID_PLACEHOLDER} \\`,
    '  -PolicyScopeGroupId "Breeze Ticketing Mailboxes" -AccessRight RestrictAccess \\',
    '  -Description "Restrict Breeze Ticketing to the support mailbox"',
  ].join('\n');
}

function M365MailboxCardContent({ canAdminMailbox }: { canAdminMailbox: boolean }) {
  const { t } = useTranslation('settings');
  // Every route that changes a mailbox asks for partner-wide access too.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const [connections, setConnections] = useState<MailboxConnectionDTO[]>([]);
  const [appId, setAppId] = useState<string | null>(null);
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [address, setAddress] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [rowBusy, setRowBusy] = useState(false);
  // The mailbox the question is about, also when the list is read again.
  const [disconnecting, setDisconnecting] = useState<MailboxConnectionDTO | null>(null);
  // While it is submitted it is not unsaved: the redirect for consent follows.
  useUnsavedForm(!busy && (address.trim() !== '' || displayName.trim() !== ''));

  const onUnauthorized = useCallback(() => {
    navigateTo(loginPathWithNext());
  }, []);

  // Never rejects: a failed re-read after a change is not a failed change. An
  // ended session stays on "Loading": the redirect to the login page follows.
  // `quiet` keeps the list on screen, and with it what is typed in a row; `changedHere`
  // keeps it after a failure too, because the list shows the change already.
  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const refresh = useCallback(async (quiet = false, changedHere = false) => {
    const read = ++readRef.current;
    if (!quiet) setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchWithAuth('/tickets/mailbox/connections');
      if (read !== readRef.current) return;
      if (res.status === 401) return onUnauthorized();
      if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => null));
      const body: unknown = await res.json();
      if (read !== readRef.current) return;
      if (!isRecord(body) || !Array.isArray(body.connections)) throw new Error('unexpected mailbox response');
      setAppId(parseAppId(body));
      setRedirectUri(typeof body.redirectUri === 'string' && body.redirectUri ? body.redirectUri : null);
      setConnections(
        body.connections
          .map(parseMailboxConnection)
          .filter((connection): connection is MailboxConnectionDTO => connection !== null),
      );
      setLoading(false);
    } catch (err) {
      if (read !== readRef.current) return;
      const failure = loadErrorFromThrown(err);
      if (!failure) return;
      if (changedHere && failure.kind !== 'forbidden' && failure.kind !== 'notFound') {
        // Taking the list away would take the focus and typed text with it.
        console.warn('[M365MailboxCard] the mailboxes were not read again', err);
        // This read can have taken the place of a Retry, which had put "Loading" over the list.
        setLoading(false);
        return;
      }
      setLoadError(failure);
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Surface the consent redirect-back status (Plan 1 callback redirects with
  // ?ticketMailbox=connected|needs_policy|error, and an early rejection adds
  // &reason=<code>, #6936), then strip both so a refresh doesn't re-toast.
  // Non-mutating UI — no runAction.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search || '');
    const status = params.get('ticketMailbox');
    if (!status) return;
    const reason = params.get('reason');
    if (status === 'connected') showToast({ type: 'success', message: t('m365Mailbox.connected') });
    else if (status === 'needs_policy')
      showToast({ type: 'warning', message: t('m365Mailbox.consentAttention') });
    else if (status === 'error')
      showToast({
        type: 'error',
        message:
          reason && CALLBACK_REASONS.has(reason)
            ? t(/* i18n-dynamic */ `m365Mailbox.callbackReason.${reason}`)
            : t('m365Mailbox.connectionFailed'),
      });
    params.delete('ticketMailbox');
    params.delete('reason');
    const qs = params.toString();
    replaceUrl(window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash);
  }, [t]);

  const startConsent = useCallback(
    async (mailboxAddress: string, mailboxDisplayName: string | null) => {
      if (!mailboxAddress.trim()) return;
      setBusy(true);
      try {
        const data = await runAction<{ authUrl?: string; connectionId?: string }>({
          request: () =>
            fetchWithAuth('/tickets/mailbox/connect', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                mailboxAddress: mailboxAddress.trim(),
                displayName: mailboxDisplayName?.trim() || undefined,
              }),
            }),
          errorFallback: t('m365Mailbox.consentFailed'),
          onUnauthorized,
        });
        if (data?.authUrl) {
          if (mailboxAddress === address) {
            setAddress('');
            setDisplayName('');
          }
          window.location.assign(data.authUrl);
        }
      } catch (err) {
        if (!(err instanceof ActionError)) handleActionError(err, t('m365Mailbox.consentFailed'));
      } finally {
        setBusy(false);
      }
    },
    [address, onUnauthorized, t],
  );

  const handleSealersSaved = useCallback(
    (id: string, sealers: string[]) => {
      setConnections((shown) => shown.map((c) => (c.id === id ? { ...c, trustedArcSealers: sealers } : c)));
      return refresh(true, true);
    },
    [refresh],
  );

  const handleConnect = useCallback(
    () => startConsent(address, displayName),
    [address, displayName, startConsent],
  );

  const handleRetest = useCallback(
    async ({ id, mailboxAddress: address }: MailboxConnectionDTO) => {
      setRowBusy(true);
      try {
        // A test that ran and failed is a 200 with `ok: false`, not an error.
        const result = await runAction<{ ok?: boolean; error?: string } | null>({
          request: () => fetchWithAuth(`/tickets/mailbox/connections/${id}/retest`, { method: 'POST' }),
          errorFallback: t('m365Mailbox.retestFailed'),
          onUnauthorized,
        });
        if (result?.ok) showToast({ type: 'success', message: t('m365Mailbox.retestPassed', { address }) });
        else {
          showToast({
            type: 'error',
            message: result?.error
              ? t('m365Mailbox.retestFailedBecause', { address, reason: result.error })
              : t('m365Mailbox.retestFailed'),
          });
        }
      } catch (err) {
        if (!(err instanceof ActionError)) handleActionError(err, t('m365Mailbox.retestFailed'));
        else if (err.status === 401) return;
      } finally {
        setRowBusy(false);
      }
      await refresh(true);
    },
    [onUnauthorized, refresh, t],
  );

  const handleDisconnect = useCallback(
    async (id: string) => {
      setRowBusy(true);
      try {
        await runAction({
          request: () => fetchWithAuth(`/tickets/mailbox/connections/${id}`, { method: 'DELETE' }),
          errorFallback: t('m365Mailbox.disconnectFailed'),
          successMessage: t('m365Mailbox.disconnected'),
          onUnauthorized,
        });
        // The question and the row go at once; the list is read behind them.
        setDisconnecting(null);
        setConnections((shown) => shown.filter((connection) => connection.id !== id));
        void refresh(true);
      } catch (err) {
        if (!(err instanceof ActionError)) handleActionError(err, t('m365Mailbox.disconnectFailed'));
      } finally {
        setRowBusy(false);
      }
    },
    [onUnauthorized, refresh, t],
  );

  const visible = connections.filter((c) => c.status !== 'disabled');
  const partnerWideReason = canAdminMailbox && !canManagePartnerWide ? 'm365-partner-wide-reason' : undefined;

  const notePressed = useDialogReturnFocus(disconnecting !== null, disconnecting !== null);

  return (
    <section onClickCapture={notePressed} data-testid="m365-mailbox-card" className="rounded-lg border p-4">
      <h3 className="text-base font-semibold">{t('m365Mailbox.title')}</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        {t('m365Mailbox.description')}
      </p>

      {partnerWideReason ? (
        <p id={partnerWideReason} className="mt-4 rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid="m365-partner-wide-needed">
          {t('m365Mailbox.changeNeedsPartnerWide')}
        </p>
      ) : null}
      <StateRegion label={t('m365Mailbox.title')}>
      {loadError ? (
        <div className="mt-4">
          <LoadErrorState
            error={loadError}
            title={t('m365Mailbox.loadFailed')}
            onRetry={() => void refresh()}
            size="sm"
            testId="m365-mailbox-error"
          />
        </div>
      ) : loading ? (
        <p className="mt-4 text-sm text-muted-foreground" data-state-loading="">{t('common:states.loading')}</p>
      ) : visible.length > 0 ? (
        <ul className="mt-4 space-y-3">
          {visible.map((c) => (
            <li
              key={c.id}
              data-testid="m365-connection"
              className="flex flex-col gap-2 rounded border p-3"
            >
              <div className="flex items-center justify-between">
                <div>
                  <span className="font-medium">{c.mailboxAddress}</span>
                  {c.displayName ? (
                    <span className="ml-2 text-sm text-muted-foreground">{c.displayName}</span>
                  ) : null}
                </div>
                <span className="text-sm" data-testid="m365-status">
                  {c.consentExpired
                    ? t('m365Mailbox.consentNotCompleted')
                    : t(/* i18n-dynamic */ `m365Mailbox.status.${c.status}`)}
                </span>
              </div>
              {c.status === 'connected' ? <InboundOffNote where="m365" /> : null}
              {c.consentExpired ? (
                <p className="text-xs text-destructive" data-testid="m365-consent-expired">
                  {t('m365Mailbox.consentNotCompletedHint')}
                </p>
              ) : null}
              {c.status === 'reauth_required' ? (
                <p className="text-xs text-destructive">
                  {t('m365Mailbox.reauthRequired')}
                </p>
              ) : null}
              {c.status === 'connected' && c.transientPollFailureCount >= TRANSIENT_FAILURE_NOTICE_THRESHOLD ? (
                <p className="text-xs text-destructive" data-testid="m365-poll-failing">
                  {t('m365Mailbox.pollFailing', { failures: c.transientPollFailureCount })}
                </p>
              ) : null}
              {c.status === 'connected' && c.connectBaseline && !c.connectBaseline.complete ? (
                <p className="text-xs text-muted-foreground" data-testid="m365-baseline-running">
                  {t('m365Mailbox.baselineRunning')}
                </p>
              ) : null}
              {c.status === 'connected' && c.connectBaseline?.complete && c.connectBaseline.skippedCount > 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="m365-baseline-note">
                  {t('m365Mailbox.baselineSkipped', { count: c.connectBaseline.skippedCount })}
                </p>
              ) : null}
              {c.status === 'error' && c.verificationError ? (
                <p className="text-xs text-destructive" data-testid="m365-verification-error">
                  {c.verificationError}
                </p>
              ) : null}
              {canAdminMailbox && (c.status === 'error' || c.status === 'pending_consent') ? (
                <details className="text-xs">
                  <summary className="cursor-pointer">{t('m365Mailbox.scopeMailbox')}</summary>
                  <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded bg-muted p-2">
                    {powershellSnippet(c.mailboxAddress, appId)}
                  </pre>
                </details>
              ) : null}
              {c.status !== 'pending_consent' ? (
                <TrustedArcSealers
                  connection={c}
                  canAdminMailbox={canAdminMailbox}
                  blockedReasonId={partnerWideReason}
                  onSaved={(sealers) => handleSealersSaved(c.id, sealers)}
                  onUnauthorized={onUnauthorized}
                />
              ) : null}
              {canAdminMailbox ? (
                <div className="flex gap-3">
                  {c.status === 'error' ? (
                    <button
                      type="button"
                      disabled={busy || rowBusy || !canManagePartnerWide}
                      aria-describedby={partnerWideReason}
                      className="text-sm text-primary hover:underline disabled:opacity-50"
                      onClick={() => void handleRetest(c)}
                    >
                      {t('m365Mailbox.retest')}
                    </button>
                  ) : null}
                  {c.consentExpired ? (
                    <button
                      type="button"
                      data-testid="m365-retry-consent"
                      disabled={busy || !canManagePartnerWide}
                      aria-describedby={partnerWideReason}
                      className="text-sm text-primary hover:underline disabled:opacity-50"
                      onClick={() => startConsent(c.mailboxAddress, c.displayName)}
                    >
                      {t('m365Mailbox.retryConsent')}
                    </button>
                  ) : null}
                  {c.status === 'reauth_required' ? (
                    <button
                      type="button"
                      data-testid="m365-reconnect"
                      disabled={busy || !canManagePartnerWide}
                      aria-describedby={partnerWideReason}
                      className="text-sm text-primary hover:underline disabled:opacity-50"
                      onClick={() => startConsent(c.mailboxAddress, c.displayName)}
                    >
                      {t('m365Mailbox.reconnect')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy || rowBusy || !canManagePartnerWide}
                    aria-describedby={partnerWideReason}
                    className="text-sm text-destructive hover:underline disabled:opacity-50"
                    onClick={() => setDisconnecting(c)}
                  >
                    {t('m365Mailbox.disconnect')}
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">{t('m365Mailbox.empty')}</p>
      )}
      </StateRegion>

      {redirectUri ? (
        <div className="mt-4 text-xs">
          <p className="text-muted-foreground">{t('m365Mailbox.redirectUriLabel')}</p>
          <code
            data-testid="m365-redirect-uri"
            className="mt-1 block overflow-x-auto whitespace-nowrap rounded bg-muted p-2"
          >
            {redirectUri}
          </code>
          <p className="mt-1 text-muted-foreground">{t('m365Mailbox.redirectUriHint')}</p>
        </div>
      ) : null}

      {canAdminMailbox ? (
        <div className="mt-4 flex flex-col gap-2 border-t pt-4">
          <label className="text-sm" htmlFor="m365-address">
            {t('m365Mailbox.address')}
          </label>
          <input
            id="m365-address"
            className="rounded border p-2 text-sm disabled:opacity-50"
            disabled={!canManagePartnerWide}
            aria-describedby={partnerWideReason}
            placeholder={t('m365Mailbox.addressPlaceholder')}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          <label className="text-sm" htmlFor="m365-name">
            {t('m365Mailbox.displayName')}
          </label>
          <input
            id="m365-name"
            className="rounded border p-2 text-sm disabled:opacity-50"
            disabled={!canManagePartnerWide}
            aria-describedby={partnerWideReason}
            placeholder={t('m365Mailbox.namePlaceholder')}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
          <button
            type="button"
            data-testid="m365-connect"
            disabled={busy || !address.trim() || !canManagePartnerWide}
            aria-describedby={partnerWideReason}
            onClick={handleConnect}
            className="mt-1 self-start rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
          >
            {t('m365Mailbox.connect')}
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={disconnecting !== null}
        onClose={() => { if (!rowBusy) setDisconnecting(null); }}
        onConfirm={() => { if (disconnecting) void handleDisconnect(disconnecting.id); }}
        title={t('m365Mailbox.disconnectTitle')}
        message={t('m365Mailbox.disconnectMessage', { address: disconnecting?.mailboxAddress })}
        confirmLabel={t('m365Mailbox.disconnect')}
        isLoading={rowBusy}
        confirmTestId="m365-disconnect-confirm"
        dialogTestId="m365-disconnect-dialog"
      />
    </section>
  );
}

export default function M365MailboxCard() {
  const { can } = usePermissions();
  const canReadMailbox = can('ticket_mailbox', 'read');
  const canAdminMailbox = can('ticket_mailbox', 'admin');

  if (!canReadMailbox) return null;
  return <M365MailboxCardContent canAdminMailbox={canAdminMailbox} />;
}
