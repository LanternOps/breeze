import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
import { PortalAccessPolicyForm, visiblePolicyFields } from './PortalAccessPolicyForm';
import {
  PORTAL_ACCESS_POLICY_ERROR_CODES,
  PORTAL_ACCESS_POLICY_FIELDS,
  type PortalAccessPolicyField,
  type PortalAccessPolicyView,
} from '@breeze/shared';
import {
  capabilityProviderSet,
  effectiveProviderSet,
  isPortalAccessPolicyView,
  type PortalAccessPolicyDraft,
  type SsoOnlyImpact,
  type SsoProviderSet,
  type StrandedPortalAccounts,
} from './types';
import { SSO_COPY_KEYS } from './ssoProviderCopy';
import { GoogleDomainsStatus } from './GoogleDomainsStatus';
import { EntraTenantPanel } from './EntraTenantPanel';
import { SsoOnlyConfirmDialog } from './SsoOnlyConfirmDialog';
import { StrandedAccountsList } from './StrandedAccountsList';
import { OrgDomainsSummaryRow } from './OrgDomainsSummaryRow';
import { DirectoryDeprovisioningPanel } from './DirectoryDeprovisioningPanel';
import { ScimProvisioningPanel } from './ScimProvisioningPanel';
import { useMayChange } from '../PermissionFieldset';
import { useReportDirty } from '../useReportDirty';
import {
  confirmRequiredImpact,
  isConfirmRequiredStatus,
  loadStrandedAccounts,
  sendSsoInvites,
  withAcknowledge,
} from './ssoOnlyActions';

/** The open `sso_only` confirmation (W4 D12): the impact the server refused the save with. */
type ConfirmState = {
  impact: SsoOnlyImpact;
  changed: boolean;
  stranded: StrandedPortalAccounts | null;
  strandedLoadFailed: boolean;
};

type Props = {
  orgId: string;
  onDirty: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  onSave: () => void;
};

const policyUrl = (orgId: string) => `/orgs/organizations/${orgId}/portal-access-policy`;
const pendingUrl = (orgId: string) => `/orgs/organizations/${orgId}/portal-access-requests?status=pending`;
const toLogin = () => void navigateTo('/login', { replace: true });

function policyErrorMessage(code: string, t: TFunction, providers: SsoProviderSet): string | undefined {
  if (code === PORTAL_ACCESS_POLICY_ERROR_CODES.SSO_ONLY_NEEDS_SSO) return t(/* i18n-dynamic */ SSO_COPY_KEYS.needsSsoError[providers]);
  if (code === PORTAL_ACCESS_POLICY_ERROR_CODES.METHOD_UNAVAILABLE) return t('portalAccessPolicy.errors.methodUnavailable');
  if (code === PORTAL_ACCESS_POLICY_ERROR_CODES.TENANT_NOT_PROVEN) return t('portalAccessPolicy.errors.tenantNotProven');
  if (code === PORTAL_ACCESS_POLICY_ERROR_CODES.GOOGLE_DOMAIN_NOT_VERIFIED) return t('portalAccessPolicy.google.domainNotVerified');
  return undefined;
}

function errorField(body: unknown): PortalAccessPolicyField | null {
  const field = body && typeof body === 'object' ? (body as { field?: unknown }).field : undefined;
  return typeof field === 'string' && (PORTAL_ACCESS_POLICY_FIELDS as readonly string[]).includes(field)
    ? (field as PortalAccessPolicyField)
    : null;
}

/**
 * Org settings › Portal › Sign-in & registration (portal registration W3):
 * the org override of the portal access policy. Blank fields inherit the
 * partner default. A form card with its own Save, like the portal settings
 * editor above it; it PATCHes only the changed fields.
 */
export default function OrgSignInRegistrationCard({ orgId, onDirty, onSaving, onSave }: Props) {
  const { t } = useTranslation('settings');
  const mayWrite = useMayChange('organizations', 'write');
  const [view, setView] = useState<PortalAccessPolicyView | null>(null);
  const [draft, setDraft] = useState<PortalAccessPolicyDraft>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formInvalid, setFormInvalid] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<PortalAccessPolicyField, string>>>({});
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingHasMore, setPendingHasMore] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [strandedReload, setStrandedReload] = useState(0);
  const seq = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useReportDirty(formInvalid || Object.keys(draft).length > 0, onDirty);

  const loadPendingCount = useCallback(async (mine: number) => {
    try {
      const res = await fetchWithAuth(pendingUrl(orgId));
      if (!res.ok) throw new Error(`access requests load failed: ${res.status}`);
      const body = (await res.json()) as { data?: unknown[]; hasMore?: boolean };
      if (mine !== seq.current) return;
      setPendingCount(body.data?.length ?? 0);
      setPendingHasMore(body.hasMore === true);
    } catch (err) {
      // The count only drives the Requests shortcut; the card works without it.
      console.warn('[OrgSignInRegistrationCard] pending request count failed', err);
      if (mine === seq.current) {
        setPendingCount(0);
        setPendingHasMore(false);
      }
    }
  }, [orgId]);

  const load = useCallback(async () => {
    const mine = (seq.current += 1);
    setLoading(true);
    setLoadError(false);
    void loadPendingCount(mine);
    try {
      const res = await fetchWithAuth(policyUrl(orgId));
      if (mine !== seq.current) return;
      if (res.status === 401) { toLogin(); return; }
      if (!res.ok) throw new Error(`portal access policy load failed: ${res.status}`);
      const body = (await res.json()) as { data?: unknown };
      if (mine !== seq.current) return;
      if (!isPortalAccessPolicyView(body.data)) throw new Error('portal access policy load returned an unexpected body');
      setView(body.data);
      setDraft({});
      setFieldErrors({});
    } catch (err) {
      if (mine !== seq.current) return;
      console.warn('[OrgSignInRegistrationCard] load failed', err);
      setLoadError(true);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [orgId, loadPendingCount]);

  /**
   * After a tenant proof or removal: re-read the view (its `entraTenantProven`
   * and effective values moved) but keep the unsaved draft. A failure keeps the
   * view on screen; the next save answers from the server anyway.
   */
  const refreshView = useCallback(async () => {
    const mine = (seq.current += 1);
    try {
      const res = await fetchWithAuth(policyUrl(orgId));
      if (mine !== seq.current) return;
      if (res.status === 401) { toLogin(); return; }
      if (!res.ok) throw new Error(`portal access policy refresh failed: ${res.status}`);
      const body = (await res.json()) as { data?: unknown };
      if (mine !== seq.current) return;
      if (!isPortalAccessPolicyView(body.data)) throw new Error('portal access policy refresh returned an unexpected body');
      setView(body.data);
    } catch (err) {
      console.warn('[OrgSignInRegistrationCard] refresh failed', err);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
    return () => { seq.current += 1; };
  }, [load]);

  const change = (next: PortalAccessPolicyDraft) => {
    setDraft(next);
    setFieldErrors({});
    onDirty();
  };

  const showRequests = () => {
    // The `#portal` hash already selects this tab; scroll instead of re-hashing.
    const requests = document.getElementById('portal-access-requests');
    if (requests) scrollWithinNearest(requests, { block: 'start', behavior: 'smooth' });
  };

  /** Opens (or refreshes) the confirmation; the stranded names load beside it. */
  const openConfirm = (impact: SsoOnlyImpact, changed: boolean) => {
    setConfirm((prev) => ({
      impact,
      changed,
      stranded: prev?.stranded ?? null,
      strandedLoadFailed: false,
    }));
    if (!impact.flips.some((f) => f.strandedTotal > 0)) return;
    loadStrandedAccounts(orgId)
      .then((stranded) => setConfirm((prev) => (prev ? { ...prev, stranded } : prev)))
      .catch((err) => {
        console.warn('[OrgSignInRegistrationCard] stranded load failed', err);
        setConfirm((prev) => (prev ? { ...prev, strandedLoadFailed: true } : prev));
      });
  };

  /** After a confirmed save: invite every account still stranded (fresh list, batched). */
  const inviteStranded = async (invitedWith: SsoProviderSet) => {
    try {
      const { items } = await loadStrandedAccounts(orgId);
      if (items.length > 0) await sendSsoInvites(orgId, items.map((a) => a.portalUserId), t, toLogin, invitedWith);
    } catch (err) {
      if (!(err instanceof ActionError)) {
        console.error('[OrgSignInRegistrationCard] sign-in invites failed', err);
        showToast({ type: 'error', message: t(/* i18n-dynamic */ SSO_COPY_KEYS.inviteError[invitedWith]) });
      }
    } finally {
      setStrandedReload((n) => n + 1);
    }
  };

  /**
   * PATCHes the draft. `acknowledge` is the impact digest the person confirmed
   * (D12); a save that flips the org to `sso_only` without the current one is
   * refused with 409 and its impact, which opens the confirmation instead of a
   * toast. A confirmed save that meets a NEWER impact re-opens it, marked changed.
   */
  const save = async (acknowledge: string | null = null, sendInvites = false) => {
    if (!view || saving || formInvalid || Object.keys(draft).length === 0) return;
    const visible = new Set(visiblePolicyFields(view.capabilities));
    // The needs-SSO copy names only what this deployment can run (Google needs `capabilities.google`).
    const providers = capabilityProviderSet(view.capabilities);
    setSaving(true);
    onSaving?.();
    try {
      const body = await runAction<{ data: PortalAccessPolicyView }>({
        request: () => fetchWithAuth(withAcknowledge(policyUrl(orgId), acknowledge), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draft),
        }),
        errorFallback: t('portalAccessPolicy.errors.save'),
        successMessage: t('portalAccessPolicy.toasts.saved'),
        parseSuccess: (data) => {
          const saved = (data as { data?: unknown } | null)?.data;
          if (!isPortalAccessPolicyView(saved)) throw new Error('unexpected portal access policy body');
          return { data: saved };
        },
        friendly: (code) => policyErrorMessage(code, t, providers),
        // A policy refusal on a row the form shows becomes that row's error instead of a toast.
        suppressErrorToast: (status, code, errBody) => {
          if (isConfirmRequiredStatus(status, code)) return true; // the dialog is the answer
          const field = errorField(errBody);
          return status === 400 && !!code && !!policyErrorMessage(code, t, providers) && field !== null && visible.has(field);
        },
        onUnauthorized: toLogin,
      });
      setConfirm(null);
      setView(body.data);
      // What was saved is no draft any more; a choice made since stays one.
      setDraft(current => Object.fromEntries(
        Object.entries(current).filter(([field, value]) => value !== draft[field as keyof PortalAccessPolicyDraft]),
      ));
      setFieldErrors({});
      onSave();
      if (sendInvites) void inviteStranded(effectiveProviderSet(body.data, {}));
      else setStrandedReload((n) => n + 1);
    } catch (err) {
      if (!(err instanceof ActionError)) {
        console.error('[OrgSignInRegistrationCard] save failed', err);
        showToast({ type: 'error', message: t('portalAccessPolicy.errors.save') });
        return;
      }
      if (err.status === 401) return; // the login redirect handles it
      const impact = confirmRequiredImpact(err);
      if (impact) {
        openConfirm(impact, acknowledge !== null);
        return;
      }
      if (isConfirmRequiredStatus(err.status, err.code)) {
        // A 409 we cannot read the impact from: say so rather than fail silently.
        showToast({ type: 'error', message: t('portalAccessPolicy.errors.save') });
        return;
      }
      setConfirm(null);
      const field = errorField(err.body);
      const message = err.code ? policyErrorMessage(err.code, t, providers) : undefined;
      if (err.status === 400 && field && message && visible.has(field)) setFieldErrors({ [field]: message });
    } finally {
      setSaving(false);
    }
  };

  if (loading && !view) {
    return <p className="text-sm text-muted-foreground">{t('portalAccessPolicy.loading')}</p>;
  }

  if (loadError || !view) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-sign-in-card-load-error">
        {t('portalAccessPolicy.errors.load')}{' '}
        <button type="button" data-testid="org-sign-in-card-retry" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  const canEdit = view.canEdit && mayWrite;
  const dirty = Object.keys(draft).length > 0;
  const ssoOnlyEffective = view.effective.passwordMode.value === 'sso_only' && !view.passwordModeFallback;

  return (
    <section className="rounded-lg border bg-card p-6 shadow-xs space-y-4" data-testid="org-sign-in-card">
      <div>
        <h2 ref={titleRef} className="text-lg font-semibold">{t('portalAccessPolicy.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('portalAccessPolicy.orgDescription')}</p>
      </div>
      <PortalAccessPolicyForm
        view={view}
        draft={draft}
        onChange={change}
        pendingRequestCount={pendingCount}
        pendingRequestsHasMore={pendingHasMore}
        onShowRequests={showRequests}
        fieldErrors={fieldErrors}
        onInvalidChange={setFormInvalid}
        /* Remounts (and re-reads the tenant) when the view reports a different proof state,
           e.g. the customer admin finished a proof link while this page was open. */
        entraSlot={<EntraTenantPanel key={String(view.entraTenantProven)} orgId={orgId} canEdit={canEdit} onChanged={() => void refreshView()} focusHome={titleRef} />}
        googleSlot={<GoogleDomainsStatus view={view} draft={draft} />}
      />
      {/* Spec §4 Domains row (portal registration W5): read-only, managed under Organization › Domains. */}
      <OrgDomainsSummaryRow orgId={orgId} />
      {/* Portal registration W8 (#11385): directory deprovisioning status, preview and held-run decisions. */}
      <DirectoryDeprovisioningPanel
        orgId={orgId}
        canEdit={canEdit}
        providers={{ microsoft: view.capabilities.entra, google: view.capabilities.google }}
      />
      {/* Portal registration W9 (#11386): Entra SCIM provisioning — Tenant URL and the org's tokens.
          Remounts when the proof state changes, so a freshly proven tenant shows the create button. */}
      {view.capabilities.entra && (
        <ScimProvisioningPanel key={String(view.entraTenantProven)} orgId={orgId} canEdit={canEdit} />
      )}
      {ssoOnlyEffective && <StrandedAccountsList orgId={orgId} reloadKey={strandedReload} providers={effectiveProviderSet(view, {})} />}
      <SsoOnlyConfirmDialog
        open={confirm !== null}
        scope="org"
        impact={confirm?.impact ?? null}
        stranded={confirm?.stranded ?? null}
        strandedLoadFailed={confirm?.strandedLoadFailed ?? false}
        changed={confirm?.changed ?? false}
        busy={saving}
        providers={effectiveProviderSet(view, draft)}
        onConfirm={({ sendInvites }) => { if (confirm) void save(confirm.impact.impactDigest, sendInvites); }}
        onCancel={() => { if (!saving) setConfirm(null); }}
      />
      {canEdit && (
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="org-sign-in-card-save"
            onClick={() => void save()}
            disabled={saving || !dirty || formInvalid}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving ? t('common:states.saving') : t('portalAccessPolicy.save')}
          </button>
        </div>
      )}
    </section>
  );
}
