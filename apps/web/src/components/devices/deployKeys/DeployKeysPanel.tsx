import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { KeyRound, Plus, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '../../../stores/auth';
import { ActionError, runAction } from '../../../lib/runAction';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { ActionMenu, type ActionMenuItem } from '../../shared/ActionMenu';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { EmptyState } from '../../shared/EmptyState';
import PreAssignmentDenied, { readPreAssignmentDenial, type PreAssignmentDenial } from '../PreAssignmentDenied';
import { preAssignmentPath } from '../../../lib/preAssignmentPath';
import { StatusPill } from '../../billing/shared/StatusPill';
import {
  deployKeyState,
  type DeployKeyListing,
  type DeployKeyRow,
  type DeployKeyState,
} from '../../../lib/deployKeyResource';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import HashLink from '../../shared/HashLink';
import { ENTITY_LINK_CLASS } from '../../shared/EntityLink';
import { DEPLOY_KEY_NAME_HASH, PARKED_KEY_NAME_HASH } from './deployKeyHash';
import DeployKeyIssueDialog from './DeployKeyIssueDialog';
import TechnicianTriageSwitch from './TechnicianTriageSwitch';
import { deployKeyIneligibleMessage, deployKeyRefusalMessage } from './deployKeyCopy';
import { suppressStepUpToast, useDeployKeyStepUp } from './useDeployKeyStepUp';
import '../../../lib/i18n';

const STATE_ROLE: Record<DeployKeyState, 'success' | 'warning' | 'neutral'> = {
  active: 'success',
  expired: 'warning',
  revoked: 'neutral',
};

interface RevokeResult {
  alreadyRevoked: boolean;
  expiry: { matched: number; expired: number; skipped: number; failed: number };
}

/**
 * The key tab of the holding area (#8318 wave D-2, spec §10): the partner's
 * deploy-key switch and its deploy keys. Full partner admins only; the API
 * refuses everyone else, and the tab then shows AccessDenied, or how to sign
 * in with MFA when the refusal is the session's (`MFA_REQUIRED`).
 *
 * `partnerId` names the partner for a system-scope caller: every route here
 * needs `?partnerId=` there. Partner scope passes null and the token names it.
 *
 * - The switch: turning it on opens enrollment and needs step-up
 *   (`pre_assignment_enable`); turning it off is the kill switch, instant.
 * - Mint and rotate (DeployKeyIssueDialog) need step-up bound to the key's
 *   limits, and are disabled only when the server would refuse them
 *   (`enrollment.eligible`), saying why.
 * - Revoke always expires every device the key parked; the confirmation says
 *   so and how many that is now. A key whose expiry did not finish can be
 *   revoked again, which re-runs it.
 */
export default function DeployKeysPanel({ partnerId = null }: { partnerId?: string | null }) {
  const { t } = useTranslation('devices');
  const [onlyName, setOnlyName] = useHashState<string | null>(null, (hash) =>
    parseHashGrammar(hash, ['deploy-keys']).params[DEPLOY_KEY_NAME_HASH]?.join(',') ?? null);
  const showAllKeys = () => {
    setOnlyName(null);
    replaceUrl(window.location.pathname + window.location.search
      + writeHashKeys(window.location.hash, { [DEPLOY_KEY_NAME_HASH]: null }, ['deploy-keys']));
  };
  const [listing, setListing] = useState<DeployKeyListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [denial, setDenial] = useState<PreAssignmentDenial | null>(null);
  const [issue, setIssue] = useState<{ rotateFrom: DeployKeyRow | null } | null>(null);
  const [revoking, setRevoking] = useState<DeployKeyRow | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  const switchStepUp = useDeployKeyStepUp('deploy-key-switch');

  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWithAuth(preAssignmentPath('/pre-assignment/deploy-keys', partnerId));
      if (read !== readRef.current) return;
      if (response.status === 403) {
        const refused = await readPreAssignmentDenial(response);
        if (read === readRef.current) setDenial(refused);
        return;
      }
      setDenial(null);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === 'string' ? body.error : t('deployKeys.loadFailed'));
      }
      const next = await response.json() as DeployKeyListing;
      if (read === readRef.current) setListing(next);
    } catch (err) {
      if (read === readRef.current) setLoadError(err instanceof Error ? err.message : t('deployKeys.loadFailed'));
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, [partnerId, t]);

  useEffect(() => { void load(); }, [load]);

  const enrollment = listing?.enrollment;
  const platformDisabled = enrollment?.reason === 'platform_disabled';
  const issueBlockedReason = enrollment && !enrollment.eligible ? deployKeyIneligibleMessage(t, enrollment.reason) : null;

  const setSwitch = useCallback(async (enabled: boolean) => {
    if (!listing || switchBusy) return;
    setSwitchBusy(true);
    const fallback = t('deployKeys.switch.failed');
    const send = (grant?: string) => runAction({
      request: () => fetchWithAuth(preAssignmentPath('/pre-assignment/switch', partnerId), {
        method: 'POST',
        body: JSON.stringify({ enabled, ...(grant ? { stepUpGrant: grant } : {}) }),
      }),
      errorFallback: fallback,
      friendly: (code, _message, body) => deployKeyRefusalMessage(t, code, body),
      suppressErrorToast: suppressStepUpToast,
      successMessage: enabled ? t('deployKeys.switch.turnedOn') : t('deployKeys.switch.turnedOff'),
    }).then(() => undefined);
    try {
      const done = enabled
        ? await switchStepUp.run({
          operation: 'pre_assignment_enable',
          // routes/auth/schemas.ts preAssignmentEnableStepUpResource
          resource: { partnerId: listing.partnerId, enabled: true },
          submit: send,
          fallback,
        })
        : await send().then(() => true, (err) => {
          if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
          return false;
        });
      if (done) await load();
    } finally {
      setSwitchBusy(false);
    }
  }, [listing, partnerId, switchBusy, switchStepUp, load, t]);

  const confirmRevoke = useCallback(async () => {
    if (!revoking || revokeBusy) return;
    setRevokeBusy(true);
    try {
      const data = await runAction<RevokeResult>({
        request: () => fetchWithAuth(preAssignmentPath(`/pre-assignment/deploy-keys/${revoking.id}/revoke`, partnerId), { method: 'POST' }),
        errorFallback: t('deployKeys.revoke.failed'),
        friendly: (code, _message, body) => deployKeyRefusalMessage(t, code, body),
        successMessage: (d) => t('deployKeys.revoke.done', { name: revoking.name, count: d.expiry.expired }),
      });
      if (data.expiry.failed > 0) {
        showToast({ type: 'warning', message: t('deployKeys.revoke.partial', { count: data.expiry.failed }) });
      }
      // The question goes and the key reads as revoked at once; the list is read behind them.
      setRevoking(null);
      setListing((shown) => shown && {
        ...shown,
        deployKeys: shown.deployKeys.map((key) => (key.id === revoking.id
          ? { ...key, status: 'revoked', parkedCount: data.expiry.failed }
          : key)),
        holdingArea: {
          ...shown.holdingArea,
          parkedCount: Math.max(0, shown.holdingArea.parkedCount - data.expiry.expired),
        },
      });
      void load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('deployKeys.revoke.failed') });
    } finally {
      setRevokeBusy(false);
    }
  }, [revoking, revokeBusy, partnerId, load, t]);

  const rowActions = useCallback((key: DeployKeyRow): ActionMenuItem[] => {
    const state = deployKeyState(key);
    const items: ActionMenuItem[] = [];
    if (state !== 'revoked') {
      items.push({
        id: 'rotate',
        label: t('deployKeys.actions.rotate'),
        description: issueBlockedReason ?? t('deployKeys.actions.rotateDescription'),
        disabled: issueBlockedReason !== null,
        onSelect: () => setIssue({ rotateFrom: key }),
        testId: `deploy-key-rotate-${key.id}`,
      });
      items.push({
        id: 'revoke',
        label: t('deployKeys.actions.revoke'),
        tone: 'destructive',
        separatorBefore: true,
        onSelect: () => setRevoking(key),
        testId: `deploy-key-revoke-${key.id}`,
      });
    } else if (key.parkedCount > 0) {
      // A revoke whose expiry did not finish: revoking again re-runs it.
      items.push({
        id: 'expire',
        label: t('deployKeys.actions.expireRemaining'),
        tone: 'destructive',
        onSelect: () => setRevoking(key),
        testId: `deploy-key-expire-${key.id}`,
      });
    }
    return items;
  }, [issueBlockedReason, t]);

  const stateLabel = (state: DeployKeyState) => (state === 'active'
    ? t('deployKeys.state.active')
    : state === 'expired' ? t('deployKeys.state.expired') : t('deployKeys.state.revoked'));

  const keys = listing?.deployKeys ?? [];
  // A name that no key has any more narrows nothing.
  const named = keys.filter((key) => key.name === onlyName);
  const shownKeys = named.length > 0 ? named : keys;
  // A waiting device names its key, not the key's id, and a rotated key keeps its
  // name: the list shows this key's devices only when none wait under a namesake.
  const canListParked = (key: DeployKeyRow) => key.parkedCount > 0
    && !keys.some((other) => other.id !== key.id && other.name === key.name && other.parkedCount > 0);
  const activeCount = useMemo(() => keys.filter((k) => deployKeyState(k) === 'active').length, [keys]);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const notePressed = useDialogReturnFocus(revoking !== null, revoking !== null, headingRef);

  if (denial) return <PreAssignmentDenied denial={denial} testId="deploy-keys-denied" />;

  return (
    <div className="space-y-4" data-testid="deploy-keys-panel" onClickCapture={notePressed}>
      {loading && !listing ? (
        <p className="text-sm text-muted-foreground" data-testid="deploy-keys-loading">{t('deployKeys.loading')}</p>
      ) : loadError && !listing ? (
        <div className="space-y-2" data-testid="deploy-keys-error">
          <p className="text-sm text-destructive" role="alert">{loadError}</p>
          <button type="button" onClick={() => void load()} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="deploy-keys-retry">
            {t('common:actions.retry')}
          </button>
        </div>
      ) : listing && enrollment ? (
        <>
          {loadError && (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" data-testid="deploy-keys-refresh-error">
              <p className="text-sm text-destructive" role="alert">{loadError}</p>
              <button type="button" onClick={() => void load()} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="deploy-keys-refresh-retry">
                {t('common:actions.retry')}
              </button>
            </div>
          )}
          <section className="space-y-3 rounded-lg border bg-card p-4 shadow-xs" data-testid="deploy-key-switch">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold">{t('deployKeys.switch.title')}</h2>
                  <StatusPill
                    role={enrollment.switchEnabled ? 'success' : 'neutral'}
                    label={enrollment.switchEnabled ? t('deployKeys.switch.on') : t('deployKeys.switch.off')}
                    testId="deploy-key-switch-state"
                  />
                </div>
                <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('deployKeys.switch.description')}</p>
              </div>
              {enrollment.switchEnabled ? (
                <button
                  type="button"
                  onClick={() => void setSwitch(false)}
                  disabled={switchBusy}
                  className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                  data-testid="deploy-key-switch-off"
                >
                  {t('deployKeys.switch.turnOff')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void setSwitch(true)}
                  disabled={switchBusy || platformDisabled || switchStepUp.pending}
                  title={platformDisabled ? deployKeyIneligibleMessage(t, 'platform_disabled') : undefined}
                  className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  data-testid="deploy-key-switch-on"
                >
                  {t('deployKeys.switch.turnOn')}
                </button>
              )}
            </div>
            {switchStepUp.prompt}
            {issueBlockedReason && enrollment.reason !== 'enrollment_switch_off' && (
              <p className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-sm text-warning-ink" data-testid="deploy-keys-ineligible">
                {issueBlockedReason}
              </p>
            )}
          </section>

          <TechnicianTriageSwitch partnerId={partnerId} resolvedPartnerId={listing.partnerId} />

          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 ref={headingRef} className="text-base font-semibold">{t('deployKeys.title')}</h2>
              <p className="mt-1 max-w-prose text-sm text-muted-foreground" data-testid="deploy-keys-description">
                <Trans
                  t={t}
                  i18nKey="deployKeys.description"
                  values={{ command: 'breeze-agent enroll <key>' }}
                  components={{ cmd: <code className="rounded-sm bg-muted px-1 font-mono text-xs" /> }}
                />
              </p>
              <p className="mt-1 text-xs text-muted-foreground" data-testid="deploy-keys-usage">
                {t('deployKeys.usage', {
                  active: formatNumber(activeCount),
                  maxActive: formatNumber(listing.limits.maxActivePerPartner),
                  parked: formatNumber(listing.holdingArea.parkedCount),
                  cap: formatNumber(listing.holdingArea.parkedCap),
                })}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void load()}
                className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
                data-testid="deploy-keys-refresh"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                {t('common:actions.refresh')}
              </button>
              <button
                type="button"
                onClick={() => setIssue({ rotateFrom: null })}
                disabled={issueBlockedReason !== null}
                title={issueBlockedReason ?? undefined}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                data-testid="deploy-keys-mint"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t('deployKeys.actions.mint')}
              </button>
            </div>
          </div>

          {keys.length === 0 ? (
            <EmptyState
              icon={<KeyRound className="h-7 w-7" />}
              title={t('deployKeys.empty.title')}
              description={issueBlockedReason ?? t('deployKeys.empty.description')}
              testId="deploy-keys-empty"
            />
          ) : (
            <>
            {shownKeys.length < keys.length && (
              <p className="text-sm text-muted-foreground" data-testid="deploy-keys-only">
                {t('deployKeys.onlyNamed', { name: onlyName })}{' '}
                <button type="button" onClick={showAllKeys} className="font-medium text-foreground underline underline-offset-4">
                  {t('deployKeys.showAll')}
                </button>
              </p>
            )}
            <div className="relative overflow-x-auto rounded-md border">
              <table className="w-full text-sm" data-testid="deploy-keys-table">
                <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">{t('deployKeys.columns.name')}</th>
                    <th className="px-3 py-2">{t('deployKeys.columns.imageLabel')}</th>
                    <th className="px-3 py-2">{t('deployKeys.columns.status')}</th>
                    <th className="px-3 py-2">{t('deployKeys.columns.expires')}</th>
                    <th className="px-3 py-2 text-right">{t('deployKeys.columns.uses')}</th>
                    <th className="px-3 py-2 text-right">{t('deployKeys.columns.parked')}</th>
                    <th className="px-3 py-2">{t('deployKeys.columns.lastUsed')}</th>
                    <th className="px-3 py-2">{t('deployKeys.columns.sources')}</th>
                    <th className="px-3 py-2"><span className="sr-only">{t('deployKeys.columns.actions')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {shownKeys.map((key) => {
                    const state = deployKeyState(key);
                    return (
                      <tr key={key.id} className="hover:bg-muted/40" data-testid={`deploy-key-row-${key.id}`}>
                        <td className="px-3 py-2 font-medium">
                          {key.name}
                          {key.rotatedFromId && (
                            <span className="block text-xs font-normal text-muted-foreground">{t('deployKeys.rotatedSuccessor')}</span>
                          )}
                        </td>
                        <td className="px-3 py-2">{key.imageLabel}</td>
                        <td className="px-3 py-2">
                          <StatusPill role={STATE_ROLE[state]} label={stateLabel(state)} testId={`deploy-key-state-${key.id}`} />
                        </td>
                        <td className="px-3 py-2">{formatDate(key.expiresAt)}</td>
                        <td className="px-3 py-2 text-right tabular-nums" data-testid={`deploy-key-uses-${key.id}`}>
                          {`${formatNumber(key.usageCount)} / ${formatNumber(key.maxUsage)}`}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums" data-testid={`deploy-key-parked-${key.id}`}>
                          {canListParked(key) ? (
                            <HashLink
                              hash={`${PARKED_KEY_NAME_HASH}=${encodeURIComponent(key.name)}`}
                              className={ENTITY_LINK_CLASS}
                              aria-label={t('deployKeys.showParked', { count: key.parkedCount, name: key.name })}
                            >
                              {formatNumber(key.parkedCount)}
                            </HashLink>
                          ) : formatNumber(key.parkedCount)}
                          {` / ${formatNumber(key.maxParked)}`}
                        </td>
                        <td className="px-3 py-2">
                          {key.lastUsedAt ? (
                            <>
                              {formatDateTime(key.lastUsedAt)}
                              {key.lastUsedIp && <span className="block font-mono text-xs text-muted-foreground">{key.lastUsedIp}</span>}
                            </>
                          ) : t('deployKeys.neverUsed')}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">
                          {key.sourceCidrs && key.sourceCidrs.length > 0 ? key.sourceCidrs.join(', ') : (
                            <span className="font-sans text-muted-foreground">{t('deployKeys.anySource')}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <ActionMenu label={t('deployKeys.actions.menu', { name: key.name })} items={rowActions(key)} testId={`deploy-key-actions-${key.id}`} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}

          {issue && (
            <DeployKeyIssueDialog
              open
              partnerId={listing.partnerId}
              requestPartnerId={partnerId}
              limits={listing.limits}
              rotateFrom={issue.rotateFrom}
              onClose={() => setIssue(null)}
              onIssued={() => { void load(); }}
            />
          )}
          <ConfirmDialog
            open={revoking !== null}
            onClose={() => { if (!revokeBusy) setRevoking(null); }}
            onConfirm={() => void confirmRevoke()}
            title={revoking?.status === 'revoked'
              ? t('deployKeys.revoke.retryTitle', { name: revoking?.name ?? '' })
              : t('deployKeys.revoke.title', { name: revoking?.name ?? '' })}
            message={(revoking?.parkedCount ?? 0) > 0
              ? t('deployKeys.revoke.message', { count: revoking?.parkedCount ?? 0 })
              : t('deployKeys.revoke.messageNone')}
            confirmLabel={revoking?.status === 'revoked' ? t('deployKeys.actions.expireRemaining') : t('deployKeys.actions.revoke')}
            variant="destructive"
            isLoading={revokeBusy}
            confirmTestId="deploy-key-revoke-confirm"
            dialogTestId="deploy-key-revoke-dialog"
          />
        </>
      ) : null}
    </div>
  );
}
