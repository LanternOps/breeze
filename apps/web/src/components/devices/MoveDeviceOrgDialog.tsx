import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowRightLeft } from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { StepUpSmsSend, useStepUpSms } from '../shared/StepUpSmsSend';
import { pickReauthTier } from '../settings/StepUpPrompt';
import { discoverMoveStepUpTier, type MoveStepUpTier } from '../../lib/moveStepUpTier';
import { mintStepUpGrant } from '../../lib/mfaStepUp';
import { stepUpErrorMessage } from '../../lib/stepUpErrorMessage';
import { submitOnEnter } from '../../lib/submitOnEnter';
import { discoverDeviceMoveSsoProviders, mintDeviceMoveSsoGrant, type DeviceMoveSsoProvider } from '../../lib/deviceMoveSsoStepUp';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { usePermissions } from '@/lib/permissions';
import { canonicalMoveOrgResource, moveOrgRequestBody } from '../../lib/moveOrgResource';
import { moveDeviceOrg, type MoveDeviceOrgLosses } from '../../services/deviceActions';
import { readDeviceMoveLosses, type DeviceMoveLosses } from '../../lib/deviceMoveLosses';
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

export interface MoveDeviceOrgDialogProps {
  open: boolean;
  device: { id: string; hostname: string; orgId: string; orgName: string };
  /**
   * The account's step-up factors, when the caller knows them. BOTH must be
   * supplied for the tier to be decidable; otherwise the dialog discovers them
   * only after the server asks for step-up (same contract as
   * MaintenanceModeDialog).
   */
  passkeyCount?: number;
  mfaMethod?: string | null;
  /** Whether an authenticator app is enrolled (`GET /users/me`), as primary or backup. */
  totpEnrolled?: boolean;
  onClose: () => void;
  /** `lost`: what the move dropped, in the numbers of its own answer. */
  onCompleted: (result: { targetOrgId: string; targetOrgName: string; lost?: MoveDeviceOrgLosses }) => void;
}

type Phase = 'form' | 'stepUp';

interface SiteOption { id: string; name: string }

interface CurrencyBlock {
  sourceCurrency: string;
  targetCurrency: string;
  unbilledTimeEntries: number;
  unbilledParts: number;
}

interface DevicePolicyAssignment {
  assignment: { id: string };
  policyName: string;
  policyOrgId: string | null;
  policyPartnerId: string | null;
}

/** Orgs a device can be moved INTO: any other org of the partner that is live. */
const MOVE_TARGET_STATUSES = new Set(['active', 'trial']);

/**
 * Move a device to another organization — spec 2026-09-18 device-move-org D5.
 *
 * SERVER-DRIVEN STEP-UP: the first submit carries NO grant. A
 * `403 { code: 'STEP_UP_REQUIRED' }` is what reveals the factor step. The web
 * never reads ENABLE_2FA, so a 2FA-off deployment succeeds on the first
 * submit and the server stays the only enforcer.
 */
export default function MoveDeviceOrgDialog({
  open,
  device,
  passkeyCount,
  mfaMethod,
  totpEnrolled,
  onClose,
  onCompleted,
}: MoveDeviceOrgDialogProps) {
  const { t } = useTranslation(['devices', 'security']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const organizations = useOrgStore((s) => s.organizations);
  const fetchOrganizations = useOrgStore((s) => s.fetchOrganizations);

  // Invalidate at unmount commit so a pending proof cannot resume a dispatch.
  const live = useRef(false);
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current += 1;
    live.current = open;
    return () => { live.current = false; generation.current += 1; };
  }, [open, device.id]);

  const [targetOrgId, setTargetOrgId] = useState('');
  const [targetSiteId, setTargetSiteId] = useState('');
  const [sites, setSites] = useState<SiteOption[]>([]);
  const [sitesLoading, setSitesLoading] = useState(false);
  const [acceptCurrencyMismatch, setAcceptCurrencyMismatch] = useState(false);
  const [currencyBlock, setCurrencyBlock] = useState<CurrencyBlock | null>(null);
  const [phase, setPhase] = useState<Phase>('form');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [discoveredTier, setDiscoveredTier] = useState<MoveStepUpTier | null>(null);
  const sms = useStepUpSms();
  const resetSms = sms.reset;
  const [ssoProviders, setSsoProviders] = useState<DeviceMoveSsoProvider[]>([]);
  const [ssoProviderId, setSsoProviderId] = useState('');
  const [ssoVerifying, setSsoVerifying] = useState(false);
  const ssoAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { ssoAbort.current?.abort(); }, [open, device.id]);
  const [policyAssignments, setPolicyAssignments] = useState<DevicePolicyAssignment[]>([]);

  // Reset on (re)open: a stale target would otherwise be minted into a grant
  // for the wrong move.
  useEffect(() => {
    if (!open) return;
    setTargetOrgId('');
    setTargetSiteId('');
    setSites([]);
    setAcceptCurrencyMismatch(false);
    setCurrencyBlock(null);
    setPhase('form');
    setCode('');
    setError(null);
    setSubmitting(false);
    setDiscoveredTier(null);
    setSsoProviders([]);
    setSsoProviderId('');
    setSsoVerifying(false);
    resetSms();
  }, [open, device.id, resetSms]);

  // Separate from the reset above: an org-store refresh while the dialog is
  // open must not wipe an in-progress step-up.
  useEffect(() => {
    if (open && organizations.length === 0) void fetchOrganizations();
  }, [open, organizations.length, fetchOrganizations]);

  // #12491: the device's own policy assignments, to list those the move
  // removes. A preview only: when the read fails (for example no
  // configuration-policy read permission) the list stays empty and the move
  // itself is unaffected.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPolicyAssignments([]);
    fetchWithAuth(`/configuration-policies/assignments/target?level=device&targetId=${device.id}`, device.orgId ? { orgIdOverride: device.orgId } : {})
      .then(async (res) => {
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled && Array.isArray(body.data)) setPolicyAssignments(body.data);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, device.id, device.orgId]);

  const targets = useMemo(
    () => organizations.filter((o) => o.id !== device.orgId && MOVE_TARGET_STATUSES.has(o.status)),
    [organizations, device.orgId],
  );

  // The engine removes an assignment whose policy cannot own a device in the
  // target org: every org-owned one (it is the source org's), and a
  // partner-owned one only when the target org is under another partner.
  const targetOrg = targets.find((o) => o.id === targetOrgId);
  const removedPolicyAssignments = policyAssignments.filter(
    (a) => a.policyOrgId !== null || (targetOrg !== undefined && a.policyPartnerId !== targetOrg.partnerId),
  );

  // What the move drops for good. `null` = not read yet; a failed read names the two kinds instead.
  const [losses, setLosses] = useState<DeviceMoveLosses | 'unread' | null>(null);
  const targetPartnerId = targetOrg?.partnerId;
  useEffect(() => {
    setLosses(null);
    if (!open || !targetOrgId) return;
    let cancelled = false;
    readDeviceMoveLosses({ id: device.id, orgId: device.orgId }, { id: targetOrgId, partnerId: targetPartnerId })
      .then((read) => { if (!cancelled) setLosses(read); })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.warn('[MoveDeviceOrgDialog] could not read what the move drops', err);
        setLosses('unread');
      });
    return () => { cancelled = true; };
  }, [open, device.id, device.orgId, targetOrgId, targetPartnerId]);

  // Load the chosen org's sites. The route requires the target site to belong
  // to the target org, so the picker only offers those.
  useEffect(() => {
    if (!open || !targetOrgId) { setSites([]); return; }
    let cancelled = false;
    setSitesLoading(true);
    setTargetSiteId('');
    // The route defaults to 50 (utils/pagination.ts) and caps at 100, and a
    // site missing from this list is a target the tech simply cannot move to
    // — `fetchAllSites` pages to exhaustion instead of a single fixed limit.
    fetchAllSites<SiteOption>(`/orgs/sites?organizationId=${targetOrgId}`, { orgIdOverride: targetOrgId })
      .then((list) => {
        if (cancelled) return;
        setSites(list);
      })
      .catch(() => { if (!cancelled) { setSites([]); setError(stableT('moveDeviceOrgDialog.genericError')); } })
      .finally(() => { if (!cancelled) setSitesLoading(false); });
    return () => { cancelled = true; };
  }, [open, targetOrgId, stableT]);

  const tier: MoveStepUpTier | null = useMemo(() => {
    if (passkeyCount === undefined || mfaMethod === undefined) return discoveredTier;
    const known = pickReauthTier(passkeyCount, mfaMethod, totpEnrolled);
    // The props do not say whether the account can use its text-message codes here.
    return known === 'password' && mfaMethod === 'sms' ? discoveredTier : known;
  }, [passkeyCount, mfaMethod, totpEnrolled, discoveredTier]);
  // `password` is not a valid step-up method for device_move_org, so a submit
  // could only ever 403.
  const noUsableFactor = phase === 'stepUp' && tier === 'password' && !ssoProviderId;
  const canAcceptCurrency = can('invoices', 'write');

  const submit = useCallback(async () => {
    const initiatingGeneration = generation.current;
    const isLive = () => live.current && generation.current === initiatingGeneration;
    // ONE canonical object for both the mint and the body (see lib/moveOrgResource.ts).
    const resource = canonicalMoveOrgResource({
      deviceId: device.id,
      targetOrgId,
      targetSiteId,
      acceptCurrencyMismatch,
    });

    let stepUpGrant: string | undefined;
    if (phase === 'stepUp') {
      try {
        if (ssoProviderId) {
          ssoAbort.current?.abort();
          const controller = new AbortController();
          ssoAbort.current = controller;
          setSsoVerifying(true);
          try {
            stepUpGrant = await mintDeviceMoveSsoGrant({ providerId: ssoProviderId, resource, signal: controller.signal });
          } finally {
            if (isLive()) setSsoVerifying(false);
          }
          if (controller.signal.aborted) return;
        } else {
          stepUpGrant = await mintStepUpGrant({
            operation: 'device_move_org',
            resource,
            reauth: tier === 'passkey' ? { method: 'passkey' } : { method: tier === 'sms' ? 'sms' : 'totp', code },
          });
        }
      } catch (err) {
        if (!isLive() || ssoAbort.current?.signal.aborted) return;
        // The words for a wrong code are about an authenticator app.
        setError(!ssoProviderId && tier === 'sms'
          ? t('security:secondFactorStepUp.failed')
          : stepUpErrorMessage(t, err, !ssoProviderId && tier !== 'passkey', t('moveDeviceOrgDialog.genericError')));
        return;
      }
    }

    if (!isLive()) return;

    try {
      const moved = await moveDeviceOrg(device.id, moveOrgRequestBody(resource, stepUpGrant));
      if (!isLive()) return;
      const targetOrgName = targets.find((o) => o.id === targetOrgId)?.name ?? '';
      onCompleted({ targetOrgId, targetOrgName, ...(moved?.lost ? { lost: moved.lost } : {}) });
      onClose();
    } catch (err) {
      if (!isLive()) return;
      if (stepUpGrant && !ssoProviderId && tier === 'sms') {
        // The grant used the text-message code up, so another try needs a new one.
        setCode('');
        resetSms();
      }
      // The client gave up waiting, but the server keeps running the move
      // transaction and may still commit it (#7988). Don't report a plain
      // failure that invites an immediate retry. A proxy in front of the API
      // giving up first (502/504, Cloudflare 524) means the same thing.
      const status = (err as { status?: number } | null)?.status;
      if (
        (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
        status === 502 || status === 504 || status === 524
      ) {
        setError(t('moveDeviceOrgDialog.timeout'));
        return;
      }
      const errCode = (err as { code?: string } | null)?.code;
      if (status === 403 && errCode === 'STEP_UP_REQUIRED') {
        if (stepUpGrant) {
          // The route answers a spent, raced or epoch-invalidated grant with the
          // same 403 as a missing one. We are already on the factor step, so
          // say the proof was refused rather than just emptying the code box.
          setCode('');
          setError(t('moveDeviceOrgDialog.stepUpRetry'));
          return;
        }
        try {
          const [providerResult, localResult] = await Promise.allSettled([
            discoverDeviceMoveSsoProviders(),
            tier === null ? discoverMoveStepUpTier() : Promise.resolve(tier),
          ]);
          if (!isLive()) return;
          if (localResult.status === 'rejected'
            && (providerResult.status === 'rejected' || providerResult.value.length === 0)) {
            setError(t('moveDeviceOrgDialog.ssoUnavailable'));
            return;
          }
          if (providerResult.status === 'fulfilled') {
            setSsoProviders(providerResult.value);
            setSsoProviderId(providerResult.value[0]?.id ?? '');
          }
          if (localResult.status === 'fulfilled') setDiscoveredTier(localResult.value);
          setPhase('stepUp');
          setCode('');
          setError(providerResult.status === 'rejected' || localResult.status === 'rejected'
            ? t('moveDeviceOrgDialog.ssoUnavailable')
            : null);
          return;
        } catch {
          setError(t('moveDeviceOrgDialog.ssoUnavailable'));
          return;
        }
      }
      if (status === 403 && errCode === 'MFA_REQUIRED') {
        // A step-up factor cannot substitute for a full MFA sign-in, so do NOT
        // reveal the factor step here.
        setError(t('moveDeviceOrgDialog.mfaRequired'));
        return;
      }
      if (status === 409 && errCode === 'TICKET_MOVE_CURRENCY_BLOCKED') {
        const d = (err as { details?: Partial<CurrencyBlock> } | null)?.details ?? {};
        setCurrencyBlock({
          sourceCurrency: String(d.sourceCurrency ?? ''),
          targetCurrency: String(d.targetCurrency ?? ''),
          unbilledTimeEntries: Number(d.unbilledTimeEntries ?? 0),
          unbilledParts: Number(d.unbilledParts ?? 0),
        });
        // With 2FA on the server consumes the grant BEFORE its in-transaction
        // currency guard (routes/devices/moveOrg.ts), so this 409 normally
        // arrives while we are in the step-up phase, with the grant burned.
        // Accepting changes the digest and needs a NEW grant, so go back to
        // the form: the next submit carries no grant and the server asks for
        // step-up again against the accepted resource.
        setPhase('form');
        setCode('');
        setError(null);
        return;
      }
      if (status === 409 && errCode === 'PAM_DEVICE_MOVE_ACTIVE') {
        setError(t('moveDeviceOrgDialog.pamMoveActive'));
        return;
      }
      if (status === 409 && errCode === 'PAM_DEVICE_MOVE_BLOCKED') {
        setError(t('moveDeviceOrgDialog.pamMoveBlocked'));
        return;
      }
      setError((err as { message?: string } | null)?.message ?? t('moveDeviceOrgDialog.genericError'));
    }
  }, [device.id, targetOrgId, targetSiteId, acceptCurrencyMismatch, phase, tier, code, ssoProviderId, targets, onCompleted, onClose, t, resetSms]);

  const handleSubmit = useCallback(() => {
    if (submitting) return;
    setSubmitting(true);
    void submit().finally(() => setSubmitting(false));
  }, [submit, submitting]);

  const title = t('moveDeviceOrgDialog.title');
  const targetChosen = targetOrgId !== '' && targetSiteId !== '';
  const currencyGate = currencyBlock !== null && !acceptCurrencyMismatch;
  const canSubmit =
    targetChosen && !submitting && !currencyGate &&
    (phase === 'form' || ssoProviderId !== '' || tier === 'passkey' || (code.length === 6 && (tier !== 'sms' || sms.sent)));

  return (
    <Dialog open={open} onClose={submitting && !ssoVerifying ? () => {} : onClose} title={title} maxWidth="lg" className="p-6">
      <div className="flex gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning/10">
          <ArrowRightLeft className="h-5 w-5 text-warning" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('moveDeviceOrgDialog.description', { hostname: device.hostname, orgName: device.orgName })}
          </p>
        </div>
      </div>

      {noUsableFactor ? (
        <p
          className="mt-6 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="move-org-no-factor"
        >
          {t('moveDeviceOrgDialog.noStepUpFactor')}
        </p>
      ) : targets.length === 0 ? (
        <p className="mt-6 text-sm text-muted-foreground" data-testid="move-org-no-targets">
          {t('moveDeviceOrgDialog.noOtherOrgs')}
        </p>
      ) : (
        <div className="mt-6 space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="move-org-target-org">
              {t('moveDeviceOrgDialog.targetOrgLabel')}
            </label>
            <select
              id="move-org-target-org"
              data-testid="move-org-target-org"
              value={targetOrgId}
              onChange={(e) => { setTargetOrgId(e.target.value); setCurrencyBlock(null); setAcceptCurrencyMismatch(false); setError(null); }}
              disabled={submitting || phase === 'stepUp'}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('moveDeviceOrgDialog.targetOrgPlaceholder')}</option>
              {targets.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>

          {targetOrgId !== '' && (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="move-org-target-site">
                {t('moveDeviceOrgDialog.targetSiteLabel')}
              </label>
              {sitesLoading ? (
                <p className="text-xs text-muted-foreground">{t('moveDeviceOrgDialog.loadingSites')}</p>
              ) : sites.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="move-org-no-sites">
                  {t('moveDeviceOrgDialog.noSites')}
                </p>
              ) : (
                <select
                  id="move-org-target-site"
                  data-testid="move-org-target-site"
                  value={targetSiteId}
                  onChange={(e) => setTargetSiteId(e.target.value)}
                  disabled={submitting || phase === 'stepUp'}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="">{t('moveDeviceOrgDialog.targetSitePlaceholder')}</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              )}
            </div>
          )}

          {removedPolicyAssignments.length > 0 && (
            <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3" data-testid="move-org-policy-assignments">
              <p className="text-sm font-medium">{t('moveDeviceOrgDialog.policyAssignmentsHeading')}</p>
              <p className="text-xs text-muted-foreground">{t('moveDeviceOrgDialog.policyAssignmentsDetail')}</p>
              <ul className="list-disc pl-5 text-xs text-foreground">
                {removedPolicyAssignments.map((a) => <li key={a.assignment.id}>{a.policyName}</li>)}
              </ul>
            </div>
          )}

          {losses === 'unread' && (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground" data-testid="move-org-losses">
              {t('moveDeviceOrgDialog.lossesUnread')}
            </p>
          )}
          {losses !== null && losses !== 'unread' && losses.customFields.length + losses.staticGroups.length > 0 && (
            <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3" data-testid="move-org-losses">
              <p className="text-sm font-medium">{t('moveDeviceOrgDialog.lossesHeading')}</p>
              <ul className="list-disc pl-5 text-xs break-words text-foreground">
                {losses.customFields.length > 0 && (
                  <li>{t('moveDeviceOrgDialog.lossesCustomFields', { count: losses.customFields.length, names: losses.customFields.join(', ') })}</li>
                )}
                {losses.staticGroups.length > 0 && (
                  <li>{t('moveDeviceOrgDialog.lossesStaticGroups', { count: losses.staticGroups.length, names: losses.staticGroups.join(', ') })}</li>
                )}
              </ul>
            </div>
          )}

          {currencyBlock && (
            <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3" data-testid="move-org-currency-block">
              <p className="text-sm font-medium">{t('moveDeviceOrgDialog.currencyMismatchHeading')}</p>
              <p className="text-xs text-muted-foreground">
                {t('moveDeviceOrgDialog.currencyMismatchDetail', {
                  sourceCurrency: currencyBlock.sourceCurrency,
                  targetCurrency: currencyBlock.targetCurrency,
                  timeEntries: currencyBlock.unbilledTimeEntries,
                  parts: currencyBlock.unbilledParts,
                })}
              </p>
              {canAcceptCurrency ? (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="move-org-currency-accept"
                    checked={acceptCurrencyMismatch}
                    onChange={(e) => setAcceptCurrencyMismatch(e.target.checked)}
                    disabled={submitting || phase === 'stepUp'}
                    className="mt-0.5"
                  />
                  <span>{t('moveDeviceOrgDialog.currencyMismatchAccept')}</span>
                </label>
              ) : (
                <p className="text-xs text-foreground">{t('moveDeviceOrgDialog.currencyMismatchNoPermission')}</p>
              )}
            </div>
          )}

          {phase === 'stepUp' && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">{t('moveDeviceOrgDialog.stepUpHeading')}</p>
              <p className="text-xs text-muted-foreground">{t('moveDeviceOrgDialog.stepUpIntro')}</p>
              {ssoProviders.length > 0 && (
                <div className="space-y-2">
                  <label htmlFor="move-org-stepup-method" className="text-sm font-medium">{t('moveDeviceOrgDialog.ssoMethodLabel')}</label>
                  <select
                    id="move-org-stepup-method"
                    data-testid="move-org-stepup-method"
                    value={ssoProviderId}
                    onChange={(e) => { setSsoProviderId(e.target.value); setCode(''); setError(null); }}
                    disabled={submitting}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    {ssoProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                    {tier !== null && tier !== 'password' && <option value="">{t('moveDeviceOrgDialog.ssoLocalMethod')}</option>}
                  </select>
                </div>
              )}
              {ssoProviderId ? (
                <p className="text-xs text-muted-foreground" data-testid="move-org-stepup-sso">{t('moveDeviceOrgDialog.ssoNote')}</p>
              ) : tier === 'passkey' ? (
                <p className="text-xs text-muted-foreground" data-testid="move-org-stepup-passkey">
                  {t('moveDeviceOrgDialog.stepUpPasskeyNote')}
                </p>
              ) : (
                <>
                  {tier === 'sms' && <StepUpSmsSend sms={sms} testId="move-org-stepup-send-sms" disabled={submitting} />}
                  {(tier !== 'sms' || sms.sent) && (
                    <>
                      <label className="text-sm font-medium" htmlFor="move-org-stepup-code">
                        {tier === 'sms' ? t('security:secondFactorStepUp.smsCode') : t('moveDeviceOrgDialog.stepUpCodeLabel')}
                      </label>
                      <input
                        id="move-org-stepup-code"
                        data-testid="move-org-stepup-code"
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
                </>
              )}
            </div>
          )}
        </div>
      )}

      {error != null && (
        <p className="mt-4 flex items-start gap-2 text-sm text-destructive" role="alert" data-testid="move-org-error">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      <div className="mt-6 flex justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={submitting && !ssoVerifying}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors disabled:opacity-50"
        >
          {t('moveDeviceOrgDialog.cancel')}
        </button>
        {!noUsableFactor && targets.length > 0 && (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            data-testid="move-org-submit"
            className="rounded-md bg-warning px-4 py-2 text-sm font-medium text-warning-foreground hover:bg-warning/90 transition-colors disabled:opacity-50"
          >
            {submitting
              ? t('moveDeviceOrgDialog.submitting')
              : phase === 'stepUp'
                ? t('moveDeviceOrgDialog.submitStepUp')
                : t('moveDeviceOrgDialog.submit')}
          </button>
        )}
      </div>
    </Dialog>
  );
}
