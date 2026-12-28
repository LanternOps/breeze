import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Dialog } from '@/components/shared/Dialog';
import { showToast } from '@/components/shared/Toast';
import { useJwtClaims } from '@/lib/authScope';
import { StepUpMintError, type StepUpReauth } from '@/lib/mfaStepUp';
import { ActionError, runAction } from '@/lib/runAction';
import { submitOnEnter } from '@/lib/submitOnEnter';
import { detectBrowserTimezone, discoverStepUpTier, fetchWispThread, isNoActiveGrant, mintWispGrantStepUp, WispPreviewError } from '@/lib/wispGrant';
import { fetchWithAuth } from '@/stores/auth';
import type { WispState } from '@/stores/aiStore';
import type { ReauthTier } from '@/components/settings/StepUpPrompt';

export type WispGrantStepUpModalProps = {
  open: boolean;
  /** The org a "This organization" grant is for (the header's selected org). */
  defaultOrgId: string | null;
  onClose(): void;
  onGranted(w: NonNullable<WispState>): void;
  /**
   * A refresh committed, before the thread read `onGranted` depends on. The caller
   * merges the switch here, so a failed thread read cannot leave it showing off
   * for a grant that is on, with no way to turn it off (#10973).
   */
  onRefreshed?(grant: { unattendedReads?: boolean; unattendedEventLogs?: boolean; assessmentAutonomy?: string }): void;
  /**
   * Refresh an existing grant (same handshake, its own scope) instead of
   * creating one. `unattendedReads` turns that switch on in the same refresh
   * (#10973); without it the server keeps the switch as the grant has it.
   * `unattendedEventLogs` adds the named event logs to it: with the switch when
   * it is being turned on, alone when it is already on.
   */
  refresh?: { grantId: string; orgId: string | null; unattendedReads?: true; unattendedEventLogs?: true; assessmentAutonomy?: 'act_within_policy' };
};

type GrantDto = { id: string; orgId: string | null; unattendedReads?: boolean; unattendedEventLogs?: boolean; assessmentAutonomy?: string };

const isStepUpRequired = (err: unknown): boolean =>
  err instanceof ActionError && err.status === 403 && err.code === 'STEP_UP_REQUIRED';

/**
 * Turn on (or refresh) Wisp: the grant is created with a `wisp_grant` step-up
 * bound to the server's ceiling hash (w00 A4: preview → mint → submit). A
 * `403 STEP_UP_REQUIRED` means the reach changed between preview and submit;
 * the handshake is re-run once with a fresh preview, then reported.
 */
export default function WispGrantStepUpModal({ open, defaultOrgId, onClose, onGranted, onRefreshed, refresh }: WispGrantStepUpModalProps) {
  const { t } = useTranslation('ai');
  const claims = useJwtClaims();
  const partnerToken = claims.status === 'resolved' && claims.claims.scope === 'partner';
  const partnerId = claims.status === 'resolved' ? claims.claims.partnerId : null;

  // Set before the modal opens (not only by the reset below), so the live-grant
  // probe never reads a scope the user was not offered.
  const initialScope: 'org' | 'partner' = defaultOrgId || !partnerToken ? 'org' : 'partner';
  const [scope, setScope] = useState<'org' | 'partner'>(initialScope);
  const [tier, setTier] = useState<ReauthTier | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const [factorFailed, setFactorFailed] = useState(false);
  // Whether the chosen scope already has a live grant, keyed by the scope it
  // was read for so a scope switch never shows the previous scope's answer.
  const [probe, setProbe] = useState<{ key: string; live: boolean } | null>(null);

  useEffect(() => {
    setScope(initialScope);
    if (!open) return;
    setCode('');
    setError(null);
    setTier(null);
    setFactorFailed(false);
    let cancelled = false;
    discoverStepUpTier()
      .then((next) => { if (!cancelled) setTier(next); })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.warn('[wisp] step-up factor discovery failed', err);
        setFactorFailed(true);
      });
    return () => { cancelled = true; };
  }, [open, initialScope]);

  const orgId = refresh ? refresh.orgId : scope === 'org' ? defaultOrgId : null;
  const enablingUnattendedReads = refresh?.unattendedReads === true;
  const addingEventLogs = refresh?.unattendedEventLogs === true;
  const raisingLevel = refresh?.assessmentAutonomy === 'act_within_policy';
  const title = raisingLevel
    ? t('wisp.modal.actingTitle')
    : enablingUnattendedReads
    ? t('wisp.modal.unattendedReadsTitle')
    : addingEventLogs
    ? t('wisp.modal.eventLogsTitle')
    : refresh ? t('wisp.modal.refreshTitle') : t('wisp.modal.title');
  const missingOrg = !refresh && scope === 'org' && !defaultOrgId;
  const scopeKey = orgId ?? '*';
  // Only "turn on" can re-enter a grant; a refresh always takes a new proof.
  const probes = open && !refresh && !missingOrg;

  // One live grant per scope (W02 ONE_LIVE_PER_SCOPE_INDEX): a grant made
  // earlier (before a reload, another tab) is re-entered, not re-created, and
  // re-entering needs no new proof — so find out before asking for one (#10105).
  // A failed read is no answer, never "live": the step-up stays, and a grant
  // that does exist surfaces as 409 ALREADY_ACTIVE at submit.
  useEffect(() => {
    if (!probes) {
      setProbe(null);
      return;
    }
    let cancelled = false;
    fetchWispThread(orgId).then(
      () => { if (!cancelled) setProbe({ key: scopeKey, live: true }); },
      (err: unknown) => {
        if (cancelled) return;
        if (!isNoActiveGrant(err)) console.warn('[wisp] live-grant probe failed; asking for the step-up', err);
        setProbe({ key: scopeKey, live: false });
      },
    );
    return () => { cancelled = true; };
  }, [probes, orgId, scopeKey]);

  const grant: 'checking' | 'live' | 'none' = !probes
    ? 'none'
    : probe?.key !== scopeKey
      ? 'checking'
      : probe.live ? 'live' : 'none';
  const reenter = grant === 'live';
  const canConfirm = reenter
    ? !busy
    : !busy && grant === 'none' && !!partnerId && !missingOrg && (tier === 'passkey' || (tier === 'totp' && code.length === 6));
  // Both can apply at once (a grant that ended, on an account whose factor
  // lookup failed): show both, so "confirm it is you" is never left unexplained.
  const factorError = factorFailed && !reenter ? t('wisp.modal.stepUpUnavailable') : null;
  const shownErrors = [...new Set([error, factorError].filter((m): m is string => !!m))];
  /** A message is about the scope it was raised for. */
  const chooseScope = (next: 'org' | 'partner') => {
    setScope(next);
    setError(null);
  };

  /** Open the grant's thread, then report "on" — never "on" for a thread that did not open. */
  const finish = async (successMessage: string, opts: { reentry?: boolean } = {}) => {
    let state: NonNullable<WispState>;
    try {
      // The scope the user chose, not the response body: it is what /wisp/thread is keyed by.
      state = await fetchWispThread(orgId);
    } catch (err) {
      if (opts.reentry && isNoActiveGrant(err)) {
        // The grant ended (expired, revoked) while the modal was open: back to
        // the step-up, which creates a new one.
        if (live.current) {
          setProbe({ key: scopeKey, live: false });
          setError(t('wisp.modal.grantEnded'));
        }
        return;
      }
      // The grant exists; only its thread failed to open. Re-opening the modal
      // finds it through the live-grant probe (no second grant).
      console.error('[wisp] grant ok but its thread did not open', err);
      showToast({ type: 'error', message: t('wisp.toast.threadFailed') });
      if (live.current) onClose();
      return;
    }
    // Raising the level: say so only when the server's own read shows it took (never on a 2xx alone).
    if (raisingLevel && state.assessmentAutonomy !== 'act_within_policy') {
      if (live.current) {
        setCode('');
        setError(t('wisp.modal.levelNotAvailable'));
      }
      return;
    }
    showToast({ type: 'success', message: successMessage });
    if (live.current) onGranted(state);
  };

  const submit = async () => {
    if (!canConfirm) return;
    if (reenter) {
      setBusy(true);
      setError(null);
      try {
        await finish(t('wisp.toast.on'), { reentry: true });
      } finally {
        if (live.current) setBusy(false);
      }
      return;
    }
    if (!partnerId || !tier) return;
    setBusy(true);
    setError(null);
    const reauth: StepUpReauth = tier === 'passkey' ? { method: 'passkey' } : { method: 'totp', code };
    const errorFallback = raisingLevel
      ? t('wisp.toast.actingOnFailed')
      : enablingUnattendedReads
      ? t('wisp.toast.unattendedReadsOnFailed')
      : addingEventLogs
      ? t('wisp.toast.eventLogsOnFailed')
      : refresh ? t('wisp.toast.refreshFailed') : t('wisp.toast.onFailed');
    const successMessage = raisingLevel
      ? t('wisp.toast.actingOn')
      : enablingUnattendedReads
      ? t('wisp.toast.unattendedReadsOn')
      : addingEventLogs
      ? t('wisp.toast.eventLogsOn')
      : refresh ? t('wisp.toast.refreshed') : t('wisp.toast.on');
    const attempt = async (): Promise<GrantDto> => {
      const stepUpGrantId = await mintWispGrantStepUp({
        partnerId,
        orgId,
        reauth,
        ...(refresh ? { refreshGrantId: refresh.grantId } : {}),
        ...(enablingUnattendedReads ? { unattendedReads: true } : {}),
        ...(addingEventLogs ? { unattendedEventLogs: true } : {}),
        ...(raisingLevel ? { assessmentAutonomy: 'act_within_policy' as const } : {}),
      });
      const browserTimezone = detectBrowserTimezone();
      const dto = await runAction<GrantDto>({
        request: () =>
          refresh
            ? fetchWithAuth(`/wisp/grants/${refresh.grantId}/refresh`, {
              method: 'POST',
              body: JSON.stringify({
                stepUpGrantId,
                ...(enablingUnattendedReads ? { unattendedReads: true } : {}),
                ...(addingEventLogs ? { unattendedEventLogs: true } : {}),
                ...(raisingLevel ? { assessmentAutonomy: 'act_within_policy' } : {}),
              }),
            })
            : fetchWithAuth('/wisp/grants', {
              method: 'POST',
              body: JSON.stringify({ orgId, stepUpGrantId, ...(browserTimezone ? { browserTimezone } : {}) }),
            }),
        errorFallback,
        // Handled below rather than toasted: a stale proof (re-verify) and an
        // already-live grant for this scope (reopen it).
        suppressErrorToast: (status, errorCode) =>
          (status === 403 && errorCode === 'STEP_UP_REQUIRED') || (status === 409 && errorCode === 'ALREADY_ACTIVE')
          // W03b: said in the dialog, in words, instead of the server's text.
          || (raisingLevel && (errorCode === 'step_up_unavailable' || errorCode === 'level_not_available' || errorCode === 'grant_changed')),
      });
      if (refresh) onRefreshed?.(dto);
      return dto;
    };
    try {
      try {
        await attempt();
      } catch (err) {
        // A grant made after the live-grant probe (another tab): open it.
        if (err instanceof ActionError && err.status === 409 && err.code === 'ALREADY_ACTIVE') {
          await finish(successMessage);
          return;
        }
        if (!isStepUpRequired(err)) throw err;
        // Reach changed between preview and submit. A TOTP code is single-use
        // (the server records its time step), so ask for a fresh one; a
        // passkey can simply run the ceremony again, once.
        if (tier !== 'passkey') {
          if (live.current) {
            setCode('');
            setError(t('wisp.modal.reverify'));
          }
          return;
        }
        await attempt();
      }
      await finish(successMessage);
    } catch (err) {
      if (!live.current) return;
      if (isStepUpRequired(err)) setError(t('wisp.modal.stepUpUnavailable'));
      else if (err instanceof StepUpMintError) {
        setError(err.code === 'invalid_factor' ? t('wisp.modal.invalidCode') : t('wisp.modal.stepUpUnavailable'));
      } else if (err instanceof WispPreviewError) {
        // The preview refuses a raise in words too, never the server's text.
        if (raisingLevel && (err.code === 'step_up_unavailable' || err.code === 'level_not_available' || err.code === 'grant_changed')) {
          setCode('');
          setError(
            err.code === 'step_up_unavailable' ? t('wisp.modal.actingNeedsFactor')
              : err.code === 'level_not_available' ? t('wisp.modal.levelNotAvailable')
                : t('wisp.modal.grantChanged'),
          );
        } else setError(err.message);
      }
      else if (err instanceof ActionError) {
        // runAction already toasted it (401 is the auth redirect's job); the modal stays open.
        // A refresh that lost a race has spent its proof, and a TOTP code is single-use.
        if (err.status === 409 && (err.code === 'NOT_ACTIVE' || err.code === 'grant_changed')) setCode('');
        // W03b: a raise the server would not take. The proof is spent whichever it was.
        if (raisingLevel && (err.code === 'step_up_unavailable' || err.code === 'level_not_available' || err.code === 'grant_changed')) {
          setCode('');
          setError(
            err.code === 'step_up_unavailable' ? t('wisp.modal.actingNeedsFactor')
              : err.code === 'level_not_available' ? t('wisp.modal.levelNotAvailable')
                : t('wisp.modal.grantChanged'),
          );
        }
      } else {
        console.error('[wisp] grant step-up failed', err);
        setError(t('wisp.modal.stepUpUnavailable'));
      }
    } finally {
      if (live.current) setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? () => {} : onClose} title={title} maxWidth="md" className="p-5">
      <div data-testid="wisp-grant-modal" className="space-y-4">
        <h2 className="text-base font-semibold">{title}</h2>
        {!reenter && <p className="text-sm text-muted-foreground">{t('wisp.modal.explain')}</p>}
        {raisingLevel && <p className="text-sm text-muted-foreground" data-testid="wisp-grant-acting-explain">{t('wisp.modal.actingExplain')}</p>}
        {addingEventLogs && (
          <div className="space-y-1 text-sm text-muted-foreground" data-testid="wisp-grant-event-logs">
            <ul className="list-disc space-y-0.5 pl-5">
              {enablingUnattendedReads && (
                <>
                  <li>{t('wisp.settings.unattendedReads.registryKey')}</li>
                  <li>{t('wisp.settings.unattendedReads.registryValue')}</li>
                  <li>{t('wisp.settings.unattendedReads.securityLog')}</li>
                </>
              )}
              <li>{t('wisp.settings.unattendedReads.eventLogs')}</li>
              {enablingUnattendedReads && <li>{t('wisp.settings.unattendedReads.deviceNote')}</li>}
            </ul>
            <p>{t('wisp.settings.unattendedReads.eventLogsNote')}</p>
          </div>
        )}
        {(enablingUnattendedReads || addingEventLogs) && (
          <p className="text-sm text-muted-foreground">{t('wisp.settings.unattendedReads.applies')}</p>
        )}

        {!refresh && (
          <fieldset className="space-y-2" disabled={busy}>
            <legend className="text-sm font-medium">{t('wisp.modal.scopeLabel')}</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="wisp-scope" data-testid="wisp-scope-org" checked={scope === 'org'} onChange={() => chooseScope('org')} />
              {t('wisp.modal.scopeOrg')}
            </label>
            {partnerToken && (
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="wisp-scope" data-testid="wisp-scope-partner" checked={scope === 'partner'} onChange={() => chooseScope('partner')} />
                {t('wisp.modal.scopePartner')}
              </label>
            )}
            {missingOrg && <p className="text-xs text-amber-600 dark:text-amber-400">{t('wisp.modal.noOrg')}</p>}
          </fieldset>
        )}

        {grant === 'checking' ? null : reenter ? (
          <p data-testid="wisp-grant-live" role="status" className="text-sm">
            {scope === 'partner' ? t('wisp.modal.alreadyOnPartner') : t('wisp.modal.alreadyOnOrg')}
          </p>
        ) : tier === 'password' ? (
          <p role="alert" className="text-sm text-destructive">
            <Trans
              i18nKey="wisp.modal.noFactor"
              t={t}
              components={{ profileLink: <a href="/settings/profile" className="underline" /> }}
            />
          </p>
        ) : tier === 'totp' ? (
          <label className="block text-sm font-medium">
            {t('wisp.modal.code')}
            <input
              data-testid="wisp-stepup-code"
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              disabled={busy}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              onKeyDown={submitOnEnter(canConfirm, () => void submit())}
            />
          </label>
        ) : tier === 'passkey' ? (
          <p className="text-xs text-muted-foreground">{t('wisp.modal.passkey')}</p>
        ) : null}

        {shownErrors.map((message) => (
          <p key={message} role="alert" className="text-sm text-destructive">{message}</p>
        ))}

        <div className="flex justify-end gap-2">
          <button type="button" className="rounded-md border px-3 py-2 text-sm" disabled={busy} onClick={onClose} data-testid="wisp-grant-cancel">
            {t('wisp.modal.cancel')}
          </button>
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            disabled={!canConfirm}
            onClick={() => void submit()}
            data-testid="wisp-grant-confirm"
          >
            {reenter
              ? busy ? t('wisp.modal.opening') : t('wisp.modal.open')
              : busy ? t('wisp.modal.turningOn') : t('wisp.modal.confirm')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
