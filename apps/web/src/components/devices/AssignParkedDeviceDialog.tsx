import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Inbox } from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { useReauthTier } from '../../lib/reauthTier';
import { mintStepUpGrant } from '../../lib/mfaStepUp';
import { stepUpErrorMessage } from '../../lib/stepUpErrorMessage';
import { submitOnEnter } from '../../lib/submitOnEnter';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { formatDateTime } from '@/lib/dateTimeFormat';
import {
  canonicalParkedAssignResource,
  parkedAssignRequestBody,
  parkedBulkAssignRequestBody,
  type ParkedAssignResource,
} from '../../lib/parkedAssignResource';
import '../../lib/i18n';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { StateRegion } from '../shared/states/StateRegion';
import ReattachDeviceForm from './ReattachDeviceForm';
import { useReinstallCandidates } from './useReinstallCandidates';
import { useCanReattachDevice } from '../../lib/reattachCapability';
import { preAssignmentPath } from '../../lib/preAssignmentPath';

/** The device-reported identity the dialog shows (all unverified). */
export interface ParkedDeviceSummary {
  id: string;
  hostname: string;
  osType: string;
  osVersion: string;
  serialNumber: string | null;
  manufacturer: string | null;
  model: string | null;
  primaryMacAddress: string | null;
}

export interface BulkItemResult {
  deviceId: string;
  ok: boolean;
  code?: string;
}

export interface AssignParkedDeviceDialogProps {
  open: boolean;
  /** One device = single assignment; more = one batch under one step-up grant. */
  devices: ParkedDeviceSummary[];
  /** The partner a system-scope caller acts on (`?partnerId=`); null or absent for partner scope. */
  partnerId?: string | null;
  passkeyCount?: number;
  mfaMethod?: string | null;
  /** Whether an authenticator app is enrolled (`GET /users/me`), as primary or backup. */
  totpEnrolled?: boolean;
  onClose: () => void;
  onCompleted: () => void;
  /**
   * Offer **Reattach to X** beside "Assign as new" for a single device
   * (#8318 §8): reads the device's reattach candidates when the dialog opens.
   */
  offerReattach?: boolean;
  /**
   * False for a technician (#8318 §9): a hint-only reattach of a device a
   * deploy key parked needs a full partner admin (§9.3), so the reattach form
   * says so instead of offering a request the server refuses.
   */
  fullAdmin?: boolean;
}

type Phase = 'form' | 'stepUp' | 'done';
interface SiteOption { id: string; name: string }

const ASSIGN_TARGET_STATUSES = new Set(['active', 'trial']);
const HIDDEN_TARGET_TYPES = new Set(['quick_support', 'unassigned_pool']);

/**
 * Assign parked devices to a customer org + site.
 *
 * Server-driven step-up, same contract as MoveDeviceOrgDialog: the first
 * submit carries no grant; a 403 STEP_UP_REQUIRED reveals the factor step, and
 * the grant is minted for exactly the device (or batch) and destination shown.
 */
export default function AssignParkedDeviceDialog({
  open,
  devices,
  partnerId,
  passkeyCount,
  mfaMethod,
  totpEnrolled,
  onClose,
  onCompleted,
  offerReattach = false,
  fullAdmin = true,
}: AssignParkedDeviceDialogProps) {
  const { t } = useTranslation('devices');
  const organizations = useOrgStore((s) => s.organizations);
  const fetchOrganizations = useOrgStore((s) => s.fetchOrganizations);
  const organizationsLoaded = useOrgStore((s) => s.organizationsLoaded);
  const organizationsFailure = useOrgStore((s) => s.organizationsFailure);
  const bulk = devices.length > 1;
  const single = devices[0];

  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = open;
    return () => { live.current = false; };
  }, [open]);

  const [targetOrgId, setTargetOrgId] = useState('');
  const [targetSiteId, setTargetSiteId] = useState('');
  const [sites, setSites] = useState<SiteOption[]>([]);
  const [sitesLoading, setSitesLoading] = useState(false);
  const [sitesFailure, setSitesFailure] = useState<LoadError | null>(null);
  const [sitesAttempt, setSitesAttempt] = useState(0);
  const [possessionConfirmed, setPossessionConfirmed] = useState(false);
  const [collision, setCollision] = useState(false);
  const [acceptCollision, setAcceptCollision] = useState(false);
  const [phase, setPhase] = useState<Phase>('form');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState<BulkItemResult[] | null>(null);
  // A grant the server has not consumed yet: an identity-collision refusal
  // comes BEFORE the grant is spent, and the grant binds only the device and
  // destination (not acceptIdentityCollision), so the accept retry reuses it.
  const [heldGrant, setHeldGrant] = useState<string | null>(null);
  // #8318: 'assign' (as new) or the device id of the reattach target chosen.
  const [mode, setMode] = useState<string>('assign');
  // Once a reattach is requested the choice is made: the form shows it pending.
  const [reattachRequested, setReattachRequested] = useState(false);
  // The reattach form is submitting or waiting for the second factor.
  const [reattachBusy, setReattachBusy] = useState(false);
  // Assigning a device with a pending reattach cancels that reattach: say so.
  const [cancelReattachConfirmed, setCancelReattachConfirmed] = useState(false);
  const canReattach = useCanReattachDevice();
  const reattach = useReinstallCandidates(open && offerReattach && !bulk && single ? single.id : null);

  const { tier, ensureTier, resetTier } = useReauthTier(passkeyCount, mfaMethod, totpEnrolled);

  // Our words for the refusals a person can act on. A technician's
  // destination outside their orgs, and technician triage turned off while
  // the dialog was open (#8318 §9), come from the same routes.
  const assignRefusal = (refusalCode: string | undefined): string | undefined => {
    if (refusalCode === 'STEP_UP_REQUIRED') return t('assignParkedDialog.stepUpIntro');
    if (refusalCode === 'TARGET_ORG_ACCESS_DENIED' || refusalCode === 'PARTNER_WIDE_WRITE_DENIED') {
      return t(/* i18n-dynamic */ `assignParkedDialog.refusals.${refusalCode}`);
    }
    return undefined;
  };

  useEffect(() => {
    if (!open) return;
    setTargetOrgId('');
    setTargetSiteId('');
    setSites([]);
    setPossessionConfirmed(false);
    setCollision(false);
    setAcceptCollision(false);
    setPhase('form');
    setCode('');
    setError(null);
    setSubmitting(false);
    resetTier();
    setResults(null);
    setHeldGrant(null);
    setMode('assign');
    setReattachRequested(false);
    setReattachBusy(false);
    setCancelReattachConfirmed(false);
  }, [open, resetTier]);

  useEffect(() => {
    if (open && organizations.length === 0) void fetchOrganizations();
  }, [open, organizations.length, fetchOrganizations]);

  const targets = useMemo(
    () => organizations.filter((o) => ASSIGN_TARGET_STATUSES.has(o.status)
      && !HIDDEN_TARGET_TYPES.has((o as { type?: string }).type ?? '')),
    [organizations],
  );

  useEffect(() => {
    if (!open || !targetOrgId) { setSites([]); return; }
    let cancelled = false;
    setSitesLoading(true);
    setSitesFailure(null);
    setTargetSiteId('');
    fetchAllSites<SiteOption>(`/orgs/sites?organizationId=${targetOrgId}`)
      .then((list) => { if (!cancelled) { setSites(list); setSitesLoading(false); } })
      .catch((err: unknown) => {
        const failure = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (cancelled || !failure) return;
        setSites([]);
        setSitesFailure(failure);
        setSitesLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, targetOrgId, sitesAttempt]);

  const noUsableFactor = phase === 'stepUp' && tier === 'password';

  const discoverTier = useCallback(async (): Promise<boolean> => {
    if (await ensureTier()) return true;
    setError(t('assignParkedDialog.genericError'));
    return false;
  }, [ensureTier, t]);

  const submit = useCallback(async () => {
    // ONE canonical object per device for both the mint and the body.
    const resources: ParkedAssignResource[] = devices.map((d) =>
      canonicalParkedAssignResource({ deviceId: d.id, targetOrgId, targetSiteId }));

    let stepUpGrant: string | undefined;
    const reusedGrant = phase === 'form' && heldGrant !== null;
    if (reusedGrant) {
      stepUpGrant = heldGrant!;
      setHeldGrant(null);
    } else if (phase === 'stepUp') {
      try {
        stepUpGrant = await mintStepUpGrant({
          operation: bulk ? 'parked_device_assign_bulk' : 'parked_device_assign',
          resource: bulk ? { items: resources } : resources[0],
          reauth: tier === 'passkey' ? { method: 'passkey' } : { method: 'totp', code },
        });
      } catch (err) {
        setError(stepUpErrorMessage(t, err, tier !== 'passkey', t('assignParkedDialog.genericError')));
        return;
      }
    }
    if (!live.current) return;

    const orgName = targets.find((o) => o.id === targetOrgId)?.name ?? '';
    try {
      if (bulk) {
        const data = await runAction<{ results: BulkItemResult[] }>({
          request: () => fetchWithAuth(preAssignmentPath('/pre-assignment/devices/assign-bulk', partnerId), {
            method: 'POST',
            body: JSON.stringify(parkedBulkAssignRequestBody(resources, stepUpGrant)),
          }),
          errorFallback: t('assignParkedDialog.genericError'),
          friendly: assignRefusal,
          successMessage: (d) => t('assignParkedDialog.bulkSummary', {
            ok: d.results.filter((r) => r.ok).length,
            total: d.results.length,
          }),
        });
        setResults(data.results);
        setPhase('done');
        onCompleted();
        return;
      }
      await runAction({
        request: () => fetchWithAuth(preAssignmentPath(`/pre-assignment/devices/${resources[0]!.deviceId}/assign`, partnerId), {
          method: 'POST',
          body: JSON.stringify(parkedAssignRequestBody(resources[0]!, { stepUpGrant, acceptIdentityCollision: acceptCollision })),
        }),
        errorFallback: t('assignParkedDialog.genericError'),
        friendly: assignRefusal,
        successMessage: t('assignParkedDialog.successSingle', { hostname: single?.hostname ?? '', orgName }),
      });
      onCompleted();
      onClose();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('assignParkedDialog.genericError') });
        return;
      }
      if (err.status === 403 && err.code === 'STEP_UP_REQUIRED') {
        // A held grant can expire between the refusal and the retry: ask for
        // a fresh proof exactly as for a first submit.
        if (stepUpGrant && !reusedGrant) {
          setCode('');
          setError(t('assignParkedDialog.stepUpRetry'));
          return;
        }
        if (!(await discoverTier())) return;
        setPhase('stepUp');
        setCode('');
        setError(null);
        return;
      }
      if (err.status === 409 && err.code === 'DEVICE_IDENTITY_COLLISION') {
        // Accepting changes nothing in the grant binding, but the grant (if
        // any) was not consumed: the refusal came before it. Back to the form.
        setCollision(true);
        if (stepUpGrant) setHeldGrant(stepUpGrant);
        setPhase('form');
        setCode('');
        setError(null);
        return;
      }
      setError(err.message);
    }
  }, [devices, targetOrgId, targetSiteId, phase, heldGrant, bulk, tier, code, targets, acceptCollision, single, partnerId, onCompleted, onClose, discoverTier, t]);

  const handleSubmit = useCallback(() => {
    if (submitting) return;
    setSubmitting(true);
    void submit().finally(() => setSubmitting(false));
  }, [submit, submitting]);

  const title = bulk
    ? t('assignParkedDialog.titleBulk', { count: devices.length })
    : t('assignParkedDialog.titleSingle', { hostname: single?.hostname ?? '' });
  const destinationChosen = targetOrgId !== '' && targetSiteId !== '';
  const collisionGate = collision && !acceptCollision;
  const reattachPendingGate = !bulk && reattach.view?.openIntent != null && !cancelReattachConfirmed;
  const canSubmit = destinationChosen && possessionConfirmed && !submitting && !collisionGate && !reattachPendingGate
    && (phase === 'form' || tier === 'passkey' || code.length === 6);
  const hostnameFor = (id: string) => devices.find((d) => d.id === id)?.hostname ?? id;

  const reattachView = reattach.view;
  const reattachPending = reattachView?.openIntent ?? null;
  // Offered only to users the route admits (partner scope, devices:write + devices:delete).
  const reattachCandidates = canReattach && reattachView && !reattachPending ? reattachView.candidates : [];
  const reattachCandidate = mode === 'assign' ? null : reattachCandidates.find((c) => c.deviceId === mode) ?? null;
  const modeLocked = submitting || phase !== 'form' || reattachBusy;
  const heading = reattachCandidate ? t('reattachDialog.title', { target: reattachCandidate.hostname }) : title;

  return (
    <Dialog open={open} onClose={submitting ? () => {} : onClose} title={heading} maxWidth={reattachCandidate ? '2xl' : 'lg'} className="max-h-[90vh] overflow-y-auto p-6">
      <div className="flex gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
          <Inbox className="h-5 w-5 text-primary" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <h3 className="text-base font-semibold text-foreground">{heading}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {reattachCandidate
              ? t('reattachDialog.description', { source: single?.hostname ?? '', target: reattachCandidate.hostname })
              : t('assignParkedDialog.description')}
          </p>
        </div>
      </div>

      {reattachCandidates.length > 0 && phase !== 'done' && !reattachRequested && (
        <fieldset className="mt-4 space-y-2 rounded-md border p-3" data-testid="assign-parked-mode">
          <legend className="px-1 text-sm font-medium">{t('assignParkedDialog.modeLegend')}</legend>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="assign-parked-mode"
              data-testid="assign-parked-mode-assign"
              checked={mode === 'assign'}
              onChange={() => setMode('assign')}
              disabled={modeLocked}
              className="mt-0.5"
            />
            <span>{t('assignParkedDialog.modeAssign')}</span>
          </label>
          {reattachCandidates.map((c) => (
            <label key={c.deviceId} className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="assign-parked-mode"
                data-testid={`assign-parked-mode-reattach-${c.deviceId}`}
                checked={mode === c.deviceId}
                onChange={() => { setMode(c.deviceId); setError(null); }}
                disabled={modeLocked}
                className="mt-0.5"
              />
              <span>
                {t('assignParkedDialog.modeReattach', { hostname: c.hostname })}
                <span className="block text-xs text-muted-foreground">
                  {[c.orgName, c.siteName].filter(Boolean).join(' / ')}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}

      {reattachPending && (
        <div className="mt-4 space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="assign-parked-reattach-pending">
          <p>{t('assignParkedDialog.reattachPending', { expiresAt: formatDateTime(reattachPending.expiresAt) })}</p>
          {phase !== 'done' && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="assign-parked-cancel-reattach"
                checked={cancelReattachConfirmed}
                onChange={(e) => setCancelReattachConfirmed(e.target.checked)}
                disabled={submitting}
                className="mt-0.5"
              />
              <span>{t('assignParkedDialog.cancelReattachConfirm')}</span>
            </label>
          )}
        </div>
      )}

      {reattachView && reattachCandidate ? (
        <ReattachDeviceForm
          source={reattachView.source}
          candidate={reattachCandidate}
          passkeyCount={passkeyCount}
          mfaMethod={mfaMethod}
          totpEnrolled={totpEnrolled}
          onClose={onClose}
          onRequested={() => { setReattachRequested(true); onCompleted(); }}
          // Any 409: re-read, and the form follows the current rows (a
          // re-enrolled target arrives with a new version and restarts it).
          onConflict={() => { void reattach.reload(); }}
          onBusyChange={setReattachBusy}
          // A hint-only reattach of a key-parked source needs a full partner
          // admin (§9.3). The candidates read says whether the ledger counts
          // this source as key-parked; without the field, assume it is, which
          // only hides a submit the server would allow, never the reverse.
          fullAdminRequiredForHint={!fullAdmin && (reattachView.source.keyParked ?? true)}
        />
      ) : (
      <>
      <div className="mt-4 rounded-md border bg-muted/30 p-3" data-testid="assign-parked-identity">
        <p className="text-xs font-medium text-warning" data-testid="assign-parked-identity-caption">
          {t('assignParkedDialog.identityCaption')}
        </p>
        {bulk ? (
          <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-sm">
            {devices.map((d) => (
              <li key={d.id} className="flex flex-wrap gap-x-3">
                <span className="font-medium">{d.hostname}</span>
                <span className="text-muted-foreground">{d.serialNumber ?? '—'}</span>
                <span className="text-muted-foreground">{d.primaryMacAddress ?? '—'}</span>
              </li>
            ))}
          </ul>
        ) : single ? (
          <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t('assignParkedDialog.hostnameLabel')}</dt>
            <dd className="break-all">{single.hostname}</dd>
            <dt className="text-muted-foreground">{t('assignParkedDialog.osLabel')}</dt>
            <dd>{`${single.osType} ${single.osVersion}`}</dd>
            <dt className="text-muted-foreground">{t('assignParkedDialog.serialLabel')}</dt>
            <dd className="break-all">{single.serialNumber ?? '—'}</dd>
            <dt className="text-muted-foreground">{t('assignParkedDialog.macLabel')}</dt>
            <dd className="break-all">{single.primaryMacAddress ?? '—'}</dd>
            <dt className="text-muted-foreground">{t('assignParkedDialog.modelLabel')}</dt>
            <dd className="break-words">{[single.manufacturer, single.model].filter(Boolean).join(' ') || '—'}</dd>
          </dl>
        ) : null}
      </div>

      {phase === 'done' && results ? (
        <ul className="mt-4 space-y-1 text-sm" data-testid="assign-parked-results">
          {results.map((r) => (
            <li key={r.deviceId} data-testid={`assign-parked-result-${r.deviceId}`} className="flex justify-between gap-3">
              <span className="font-medium">{hostnameFor(r.deviceId)}</span>
              <span className={r.ok ? 'text-success' : 'text-destructive'}>
                {r.ok
                  ? t('assignParkedDialog.resultOk')
                  : t(/* i18n-dynamic */ `assignParkedDialog.resultCodes.${r.code ?? 'ASSIGNMENT_FAILED'}`, {
                    defaultValue: t('assignParkedDialog.resultCodes.ASSIGNMENT_FAILED'),
                  })}
              </span>
            </li>
          ))}
        </ul>
      ) : noUsableFactor ? (
        <p className="mt-6 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="assign-parked-no-factor">
          {t('assignParkedDialog.noStepUpFactor')}
        </p>
      ) : (
        // Around the form too: after Retry the focus goes on into it.
        <StateRegion label={t('assignParkedDialog.targetOrgLabel')} className="mt-6 space-y-4">
        {targets.length === 0 ? (
          organizations.length > 0 || (organizationsLoaded && !organizationsFailure) ? (
            <p className="text-sm text-muted-foreground" data-testid="assign-parked-no-orgs">{t('assignParkedDialog.noOrgs')}</p>
          ) : organizationsFailure === 'denied' ? (
            <p className="text-xs text-destructive" role="alert" data-testid="assign-parked-orgs-denied">
              {t('assignParkedDialog.orgsFailed')} {t('common:shared.accessDenied.message')}
            </p>
          ) : organizationsFailure ? (
            <ReadFailed
              message={t('assignParkedDialog.orgsFailed')}
              onRetry={fetchOrganizations}
              testId="assign-parked-orgs-error"
              retryTestId="assign-parked-orgs-retry"
            />
          ) : (
            <p className="text-xs text-muted-foreground" data-state-loading="" data-testid="assign-parked-orgs-loading">{t('common:states.loading')}</p>
          )
        ) : (
        <>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="assign-parked-target-org">{t('assignParkedDialog.targetOrgLabel')}</label>
            <select
              id="assign-parked-target-org"
              data-testid="assign-parked-target-org"
              value={targetOrgId}
              onChange={(e) => { setTargetOrgId(e.target.value); setCollision(false); setAcceptCollision(false); setHeldGrant(null); setError(null); }}
              disabled={submitting || phase === 'stepUp'}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('assignParkedDialog.targetOrgPlaceholder')}</option>
              {targets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>

          {targetOrgId !== '' && (
            <StateRegion label={t('assignParkedDialog.targetSiteLabel')} className="space-y-2">
              <label className="text-sm font-medium" htmlFor="assign-parked-target-site">{t('assignParkedDialog.targetSiteLabel')}</label>
              {sitesLoading ? (
                <p className="text-xs text-muted-foreground" data-state-loading="">{t('assignParkedDialog.loadingSites')}</p>
              ) : sitesFailure?.kind === 'forbidden' ? (
                <p className="text-xs text-destructive" role="alert" data-testid="assign-parked-sites-denied">
                  {t('assignParkedDialog.sitesFailed')} {t('common:shared.accessDenied.message')}
                </p>
              ) : sitesFailure ? (
                <ReadFailed
                  message={t('assignParkedDialog.sitesFailed')}
                  onRetry={() => setSitesAttempt((n) => n + 1)}
                  testId="assign-parked-sites-error"
                  retryTestId="assign-parked-sites-retry"
                />
              ) : sites.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="assign-parked-no-sites">{t('assignParkedDialog.noSites')}</p>
              ) : (
                <select
                  id="assign-parked-target-site"
                  data-testid="assign-parked-target-site"
                  value={targetSiteId}
                  onChange={(e) => { setTargetSiteId(e.target.value); setCollision(false); setAcceptCollision(false); setHeldGrant(null); }}
                  disabled={submitting || phase === 'stepUp'}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="">{t('assignParkedDialog.targetSitePlaceholder')}</option>
                  {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              )}
            </StateRegion>
          )}

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              data-testid="assign-parked-possession"
              checked={possessionConfirmed}
              onChange={(e) => setPossessionConfirmed(e.target.checked)}
              disabled={submitting || phase === 'stepUp'}
              className="mt-0.5"
            />
            <span>{t('assignParkedDialog.possession')}</span>
          </label>

          {collision && !bulk && (
            <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3" data-testid="assign-parked-collision">
              <p className="text-sm font-medium">{t('assignParkedDialog.collisionHeading')}</p>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="assign-parked-accept-collision"
                  checked={acceptCollision}
                  onChange={(e) => setAcceptCollision(e.target.checked)}
                  disabled={submitting}
                  className="mt-0.5"
                />
                <span>{t('assignParkedDialog.collisionAccept')}</span>
              </label>
            </div>
          )}

          {phase === 'stepUp' && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">{t('assignParkedDialog.stepUpHeading')}</p>
              <p className="text-xs text-muted-foreground">{t('assignParkedDialog.stepUpIntro')}</p>
              {tier === 'passkey' ? (
                <p className="text-xs text-muted-foreground" data-testid="assign-parked-stepup-passkey">{t('assignParkedDialog.stepUpPasskeyNote')}</p>
              ) : (
                <>
                  <label className="text-sm font-medium" htmlFor="assign-parked-stepup-code">{t('assignParkedDialog.stepUpCodeLabel')}</label>
                  <input
                    id="assign-parked-stepup-code"
                    data-testid="assign-parked-stepup-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                    onKeyDown={submitOnEnter(canSubmit, handleSubmit)}
                    disabled={submitting}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </>
              )}
            </div>
          )}
        </>
        )}
        </StateRegion>
      )}

      {error != null && (
        <p className="mt-4 flex items-start gap-2 text-sm text-destructive" role="alert" data-testid="assign-parked-error">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      <div className="mt-6 flex justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={submitting}
          data-testid="assign-parked-cancel"
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          {phase === 'done' ? t('assignParkedDialog.close') : t('assignParkedDialog.cancel')}
        </button>
        {phase !== 'done' && !noUsableFactor && targets.length > 0 && (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            data-testid="assign-parked-submit"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting
              ? t('assignParkedDialog.submitting')
              : phase === 'stepUp'
                ? t('assignParkedDialog.submitStepUp')
                : t('assignParkedDialog.submit')}
          </button>
        )}
      </div>
      </>
      )}
    </Dialog>
  );
}
