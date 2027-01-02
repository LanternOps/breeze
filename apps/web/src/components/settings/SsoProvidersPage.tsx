import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { useState, useEffect, useCallback, useRef } from 'react';
import SsoProviderList, { type SsoProvider } from './SsoProviderList';
import SsoProviderForm, { type SsoProviderFormValues, type ProviderPreset, type Role } from './SsoProviderForm';
import { changedSsoFields, storedFormValues } from './ssoProviderValues';
import SsoLockoutDialog, { type EnforcementPreflight } from './SsoLockoutDialog';
import SsoTestResult, { type SsoConnectionTest, type SsoTestAnswer } from './SsoTestResult';
import { useDiscardGuard } from './useDiscardGuard';
import SsoCallbackAddressPanel from './SsoCallbackAddressPanel';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { useListFocus } from '../shared/list/useListFocus';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { getJwtClaims } from '../../lib/authScope';
import { useMayChange } from './PermissionFieldset';
import { getOrgScope, useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { extractApiError } from '../../lib/apiError';
import { replaceUrl } from '../../lib/replaceUrl';

type ModalMode = 'closed' | 'add' | 'edit' | 'delete' | 'test';

type PendingEnforceAction =
  | { kind: 'save'; values: SsoProviderFormValues }
  | { kind: 'activate'; provider: SsoProvider };

/** One of the two lists that the page shows as one, or why there is none. */
type PartAnswer = SsoProvider[] | 'signedOut' | 'noOrganization' | 'refused' | 'failed';

async function readPart(path: string): Promise<PartAnswer> {
  try {
    const response = await fetchWithAuth(path);
    if (response.ok) return (await response.json()).data ?? [];
    if (response.status === 401) return 'signedOut';
    if (response.status === 400) return 'noOrganization';
    return response.status === 403 || response.status === 404 ? 'refused' : 'failed';
  } catch (err) {
    console.error('[sso] providers could not be read', err);
    return 'failed';
  }
}

export default function SsoProvidersPage() {
  const { t } = useTranslation('settings');
  const [providers, setProviders] = useState<SsoProvider[]>([]);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // The last read failed, and every provider that was shown before is still here.
  const [stale, setStale] = useState(false);
  // False when no organization was read: the list then says nothing about customers.
  const [customersRead, setCustomersRead] = useState(true);
  const [rolesRead, setRolesRead] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedProvider, setSelectedProvider] = useState<SsoProvider | null>(null);
  const [selectedProviderDetails, setSelectedProviderDetails] = useState<any>(null);
  // Outcome of a test sign-in on a provider's own redirect URI. The callback
  // returns to this page with ?ssoCallbackTest=passed|failed; read it once and
  // drop it from the address bar so a reload does not repeat the banner.
  const [callbackTestResult, setCallbackTestResult] = useState<'passed' | 'failed' | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('ssoCallbackTest');
    if (result !== 'passed' && result !== 'failed') return;
    setCallbackTestResult(result);
    params.delete('ssoCallbackTest');
    const query = params.toString();
    replaceUrl(`${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, []);
  // The provider whose stored settings could not be read for editing.
  const [editLoadError, setEditLoadError] = useState<{ provider: SsoProvider; message?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  // The organization of the open form is gone. The ref is for answers that arrive later.
  const [formOrgGone, setFormOrgGone] = useState(false);
  const formOrgGoneRef = useRef(false);
  const markFormOrgGone = (gone: boolean) => {
    formOrgGoneRef.current = gone;
    setFormOrgGone(gone);
  };
  // One activation or deactivation at a time: the answer of a second one could
  // take the place of a question that is being read.
  const [statusBusy, setStatusBusy] = useState(false);
  // Shown in the open form, or in a window of its own from the list.
  const [connectionTest, setConnectionTest] = useState<SsoConnectionTest | null>(null);
  // #4068: the lockout confirm renders as an OVERLAY on top of whatever is
  // open (the add/edit form keeps its state underneath; the activate toggle
  // has no modal at all), so it's independent of modalMode.
  const [enforcePreflight, setEnforcePreflight] = useState<EnforcementPreflight | null>(null);
  const [pendingEnforceAction, setPendingEnforceAction] = useState<PendingEnforceAction | null>(null);
  // Counts the lockout questions: the tick belongs to one of them.
  const [lockoutQuestion, setLockoutQuestion] = useState(0);
  // An edit that changes the issuer of a provider still on the shared
  // redirect URI moves it to its own redirect URI on save (the API does this in
  // the same write). Hold the values until the administrator confirms.
  const [pendingRepoint, setPendingRepoint] = useState<SsoProviderFormValues | null>(null);

  // Partner-scope viewers additionally own partner-wide (technician-login)
  // providers. Gate on the JWT scope, never partners.length (known-broken).
  const { scope: jwtScope, partnerId: jwtPartnerId } = getJwtClaims();
  const isPartnerScope = jwtScope === 'partner' && !!jwtPartnerId;
  // #7252: partner scope alone is not permission to author partner-wide state
  // (org_access = 'selected' users are 403'd). Absent = capable; the server
  // enforces regardless — this only keeps the form from offering a create the
  // API is guaranteed to refuse.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;

  // Partner-wide providers also need the right to change what holds for every organization.
  const mayChangeSso = useMayChange('sso', 'admin');
  const mayChangeProvider = (provider: SsoProvider) => mayChangeSso && (!provider.partnerId || canManagePartnerWide);

  // Only the latest read may answer: after a switch of the organization the
  // former one can still be on its way. The list, and a form over it, stay on
  // screen meanwhile; only `reload` shows the loading state.
  const readSeq = useRef(0);
  const readBefore = useRef({ customers: false, team: false });
  const fetchProviders = useCallback(async () => {
    const seq = ++readSeq.current;
    const isStale = () => seq !== readSeq.current;
    // In fleet view (All organizations) there is no org to resolve for the
    // org-scoped list — the API is guaranteed to 400 — so don't fire the
    // request at all; the partner-wide providers below are the whole list.
    let readsCustomers = getOrgScope().scope !== 'all';
    let customers: PartAnswer = readsCustomers ? await readPart('/sso/providers') : [];
    // Also pull partner-wide providers for partner-scope viewers and merge
    // them in (deduped by id). Additive: a failure here must not wipe the
    // org list, and vice-versa — but it MUST surface, not vanish.
    const team: PartAnswer = isPartnerScope && customers !== 'signedOut' ? await readPart('/sso/providers?scope=partner') : [];
    if (isStale()) return;
    setLoading(false);
    if (customers === 'signedOut' || team === 'signedOut') {
      void navigateTo('/login', { replace: true });
      return;
    }
    if (isPartnerScope && customers === 'noOrganization') {
      // Expected: a partner viewer with no single-org context can't resolve an
      // org for the org-scoped list (API returns 400 "Organization ID
      // required"). Their partner-wide providers still load — not a failure,
      // but the page says that customers are not listed. Any OTHER non-ok
      // status is a real failure.
      readsCustomers = false;
      // A failure all the same when the customer could not be chosen because their list was not read.
      if (getOrgScope().status !== 'error') customers = [];
    }
    // A part that was read before keeps its rows when reading it again fails, not after a refusal.
    const keeps = {
      customers: customers === 'failed' && readBefore.current.customers,
      team: team === 'failed' && readBefore.current.team,
    };
    const ofTeam = (row: SsoProvider) => isPartnerScope && Boolean(row.partnerId);
    setProviders((shown) => {
      const rows = [
        ...(Array.isArray(customers) ? customers : keeps.customers ? shown.filter((row) => !ofTeam(row)) : []),
        ...(Array.isArray(team) ? team : keeps.team ? shown.filter(ofTeam) : []),
      ];
      return [...new Map(rows.map((row) => [row.id, row])).values()];
    });
    readBefore.current = {
      customers: Array.isArray(customers) || keeps.customers,
      team: Array.isArray(team) || keeps.team,
    };
    setCustomersRead(readsCustomers);
    const failed = !Array.isArray(customers) || !Array.isArray(team);
    setError(failed ? t('ssoProvidersPage.failedToFetchSSOProviders') : undefined);
    setStale(failed && readBefore.current.customers && readBefore.current.team);
  }, [isPartnerScope]);

  const reload = useCallback(() => {
    setLoading(true);
    void fetchProviders();
  }, [fetchProviders]);

  const retry = () => {
    // The customers' providers hang on the list of organizations: read that again too.
    if (orgScope.status === 'error') void useOrgStore.getState().fetchOrganizations();
    reload();
  };

  const fetchPresets = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/sso/presets');
      if (response.ok) {
        const data = await response.json();
        setPresets(data.data ?? []);
      }
    } catch {
      // Presets are optional, don't show error
    }
  }, []);

  const rolesSeq = useRef(0);
  const fetchRoles = useCallback(async () => {
    const seq = ++rolesSeq.current;
    setRoles([]);
    setRolesRead(false);
    try {
      const response = await fetchWithAuth('/roles');
      if (!response.ok) return;
      const data = await response.json();
      if (seq !== rolesSeq.current) return;
      const read = data.roles ?? data.data;
      if (!Array.isArray(read)) return;
      setRoles(read);
      setRolesRead(true);
    } catch {
      // The form works without them: a stored role stays, and says its name was not read.
    }
  }, []);

  const fetchProviderDetails = useCallback(async (providerId: string): Promise<{ details: any } | { message?: string }> => {
    try {
      const response = await fetchWithAuth(`/sso/providers/${providerId}`);
      const data = await response.json().catch(() => null);
      if (response.ok && data?.data) return { details: data.data };
      return { message: response.ok ? undefined : extractApiError(data, '') || undefined };
    } catch {
      return {};
    }
  }, []);

  // #3524 Finding 1: fetchProviders and fetchRoles both read the CURRENT org
  // scope (via getOrgScope / the ?orgId injected by fetchWithAuth). On a cold
  // load the org store is still unresolved, so the first fetch misses the focused
  // org and the org default-role picker comes up empty. Re-run when the resolved
  // org scope changes (loading → org, or a switch) so the org's providers and
  // org-scoped roles load without a manual reload.
  const orgScope = useOrgScope();
  const shownScope = useRef<string | null>(null);
  const shownOrg = useRef<string | null>(null);
  useEffect(() => {
    const scope = orgScope.ready ? `${orgScope.scope}:${orgScope.orgId}` : null;
    // What was read while the organization was still being chosen is not its list.
    if (scope !== shownScope.current) readBefore.current.customers = false;
    if (shownScope.current !== null && scope !== shownScope.current) {
      // A refresh of the list can choose another organization by itself, without the
      // question that a switch by the person asks.
      const gone = shownOrg.current !== null
        && !useOrgStore.getState().organizations.some(({ id }) => id === shownOrg.current);
      leaveOrganization.current(gone);
      setProviders([]);
      readBefore.current = { customers: false, team: false };
    }
    if (scope !== null) {
      shownScope.current = scope;
      shownOrg.current = orgScope.orgId;
    }
    reload();
    fetchPresets();
    fetchRoles();
  }, [reload, fetchPresets, fetchRoles, orgScope.ready, orgScope.scope, orgScope.orgId]);

  // Counts what the user opened. The details of an Edit arrive later, and must
  // not change the target of a form that was opened since.
  const openSeq = useRef(0);
  // Counts the switches of the organization, for answers that belong to no window.
  const switchSeq = useRef(0);
  // Whoever leaves the page has no window any more either.
  useEffect(() => () => {
    openSeq.current++;
    switchSeq.current++;
  }, []);

  // An answer that comes after its window is gone names the provider it is about.
  // `special` asks for a next step in that window: then only the failure is told.
  const outcomeOf = (name: string, failed: string, isGone: () => boolean, special?: (code: string) => string | undefined) =>
    (code: string, message: string) => {
      const text = special?.(code);
      if (!isGone()) return text;
      return text ? failed : t('ssoProvidersPage.outcomeOf', { name, message });
    };

  // Only the latest request may end the busy state: after a switch of the
  // organization the former one can still be on its way.
  const submitSeq = useRef(0);
  const startSubmit = () => {
    const run = ++submitSeq.current;
    setSubmitting(true);
    return () => { if (run === submitSeq.current) setSubmitting(false); };
  };
  const statusSeq = useRef(0);
  const statusRunning = useRef(false);
  const startStatusChange = () => {
    const run = ++statusSeq.current;
    const set = (busy: boolean) => {
      statusRunning.current = busy;
      setStatusBusy(busy);
    };
    set(true);
    return () => { if (run === statusSeq.current) set(false); };
  };

  const handleAdd = () => {
    openSeq.current++;
    setEditLoadError(null);
    setSelectedProvider(null);
    setSelectedProviderDetails(null);
    setModalMode('add');
  };

  const handleEdit = async (provider: SsoProvider) => {
    const seq = ++openSeq.current;
    const result = await fetchProviderDetails(provider.id);
    if (seq !== openSeq.current) return;
    if (!('details' in result)) {
      // No form over settings that were not read: its defaults would be saved
      // over the stored ones.
      setEditLoadError({ provider, message: result.message });
      return;
    }
    setEditLoadError(null);
    setSelectedProvider(provider);
    setSelectedProviderDetails(result.details);
    setModalMode('edit');
  };

  const testConnection = async (provider: SsoProvider) => {
    const seq = openSeq.current;
    setConnectionTest({ issuer: null, answer: null });
    // The server tests the issuer that is saved now, and somebody else may have
    // saved another one since the page read it.
    const read = await fetchProviderDetails(provider.id);
    if (seq !== openSeq.current) return;
    const issuer: string | null = ('details' in read && read.details.issuer) || null;
    let answer: SsoTestAnswer;
    try {
      // runaction-exempt: read-only connection test — the outcome is drawn in
      // the form or in the window it was started from, not as a toast.
      const response = await fetchWithAuth(`/sso/providers/${provider.id}/test`, { method: 'POST' });
      answer = await response.json();
    } catch (err) {
      answer = { success: false, error: err instanceof Error ? err.message : undefined };
    }
    // The window it was started from is gone.
    if (seq !== openSeq.current) return;
    setConnectionTest({ issuer, answer });
  };

  const handleTest = (provider: SsoProvider) => {
    openSeq.current++;
    setSelectedProvider(provider);
    setModalMode('test');
    void testConnection(provider);
  };

  // #4068: who loses sign-in if enforcement goes live for this change.
  // Three-valued: 'aborted' (session dead — the caller must NOT fire the
  // mutation, the redirect is the feedback), 'unavailable' (preflight read
  // failed — the caller falls through to the save, because the API's own
  // confirm-through 409 is the backstop and both mutation paths route that
  // 409 back into this same confirm dialog), or the population itself.
  const fetchEnforcementPreflight = useCallback(async (
    body: Record<string, unknown>
  ): Promise<EnforcementPreflight | 'unavailable' | 'aborted'> => {
    try {
      // runaction-exempt: read-only preflight probe — its result feeds the
      // lockout confirm dialog (or is silently unavailable), never a toast.
      const response = await fetchWithAuth('/sso/providers/enforcement-preflight', {
        method: 'POST',
        body: JSON.stringify(body)
      });
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return 'aborted';
      }
      if (response.ok) {
        const data = (await response.json()).data;
        if (data) return data as EnforcementPreflight;
      }
      // A persistently broken preflight silently degrades the UX to
      // raw-409-driven confirms — leave a trace of why.
      console.error('[sso] enforcement preflight unavailable', response.status);
    } catch (err) {
      console.error('[sso] enforcement preflight failed', err);
    }
    return 'unavailable';
  }, []);

  const openLockoutConfirm = (preflight: EnforcementPreflight, action: PendingEnforceAction) => {
    setEnforcePreflight(preflight);
    setPendingEnforceAction(action);
    setLockoutQuestion((count) => count + 1);
  };

  const closeLockoutConfirm = () => {
    setEnforcePreflight(null);
    setPendingEnforceAction(null);
  };

  /** Of an answer only what the list shows. */
  const listed = ({ name, type, status, issuer, autoProvision, enforceSSO, createdAt, partnerId, redirectUriMode }: Partial<SsoProvider>) =>
    Object.fromEntries(Object.entries({ name, type, status, issuer, autoProvision, enforceSSO, createdAt, partnerId, redirectUriMode })
      .filter(([, value]) => value !== undefined)) as Partial<SsoProvider>;
  /** The row shows what the server saved, before the list is read again. */
  const showSaved = (id: string, saved: Partial<SsoProvider>) =>
    setProviders((shown) => shown.map((row) => (row.id === id ? { ...row, ...listed(saved) } : row)));

  /** False when it was not changed; the reason was told. */
  const performToggleStatus = async (provider: SsoProvider, newStatus: 'active' | 'inactive', acknowledgeLockout: boolean): Promise<boolean> => {
    const seq = switchSeq.current;
    const done = startStatusChange();
    const failed = t('ssoProvidersPage.failedToUpdateProviderStatus', { name: provider.name });
    try {
      await runAction({
        request: () => fetchWithAuth(`/sso/providers/${provider.id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: newStatus, ...(acknowledgeLockout ? { acknowledgeLockout: true } : {}) })
        }),
        errorFallback: failed,
        successMessage: newStatus === 'active'
          ? t('ssoProvidersPage.providerEnabled', { name: provider.name })
          : t('ssoProvidersPage.providerDisabled', { name: provider.name }),
        // Same softening as the save path: the raw 409 message is written for
        // API callers, the web user gets the confirm dialog instead (below).
        friendly: outcomeOf(provider.name, failed, () => seq !== switchSeq.current, (code) =>
          code === 'sso_enforcement_lockout_confirmation_required'
            ? t('ssoProvidersPage.enforceLockoutConfirmationNeeded')
            : undefined),
        onUnauthorized: () => navigateTo('/login', { replace: true })
      });

      showSaved(provider.id, { status: newStatus });
      void fetchProviders();
      return true;
    } catch (err) {
      // The server backstop refused an unconfirmed lockout (the preflight
      // read failed, or someone became unlinked between preflight and save):
      // converge on the same confirm dialog, fed by the 409's own payload.
      if (err instanceof ActionError && err.code === 'sso_enforcement_lockout_confirmation_required') {
        const preflight = (err.body as { preflight?: EnforcementPreflight } | undefined)?.preflight;
        if (seq !== switchSeq.current) return false;
        if (preflight) {
          openLockoutConfirm(preflight, { kind: 'activate', provider });
          return false;
        }
      }
      handleActionError(err, t('ssoProvidersPage.anErrorOccurred'));
      return false;
    } finally {
      done();
    }
  };

  const handleToggleStatus = async (provider: SsoProvider, newStatus: 'active' | 'inactive') => {
    if (statusRunning.current) return;
    // Activating an enforcing provider is a lockout moment — preflight it.
    if (newStatus === 'active' && provider.enforceSSO) {
      const seq = switchSeq.current;
      const done = startStatusChange();
      const preflight = await fetchEnforcementPreflight({ providerId: provider.id });
      done();
      if (preflight === 'aborted' || seq !== switchSeq.current) return;
      if (preflight !== 'unavailable' && preflight.unlinkedCount > 0) {
        openLockoutConfirm(preflight, { kind: 'activate', provider });
        return;
      }
    }
    await performToggleStatus(provider, newStatus, false);
  };

  const handleDelete = (provider: SsoProvider) => {
    openSeq.current++;
    setSelectedProvider(provider);
    setModalMode('delete');
  };

  const handleCloseModal = () => {
    openSeq.current++;
    setModalMode('closed');
    setSelectedProvider(null);
    setSelectedProviderDetails(null);
    setConnectionTest(null);
    setFormDirty(false);
    markFormOrgGone(false);
  };

  // Nothing of the former organization stays: a form left open would write to the
  // new one. Only what was typed is kept when nobody was asked, so it can be copied.
  const leaveOrganization = useRef((_gone: boolean) => {});
  leaveOrganization.current = (gone) => {
    switchSeq.current++;
    statusSeq.current++;
    statusRunning.current = false;
    setStatusBusy(false);
    closeLockoutConfirm();
    setPendingRepoint(null);
    setEditLoadError(null);
    if (gone && formDirty && (modalMode === 'add' || modalMode === 'edit')) {
      // A partner-wide provider does not hang on the organization: its form goes on.
      if (!editsPartnerWide) markFormOrgGone(true);
      return;
    }
    submitSeq.current++;
    setSubmitting(false);
    handleCloseModal();
  };

  const { requestClose, discardDialog } = useDiscardGuard({ dirty: formDirty, busy: submitting, onClose: handleCloseModal });

  const handleTestFromForm = () => {
    if (selectedProvider) void testConnection(selectedProvider);
  };

  // A provider's owner is fixed; a new one has the owner chosen in the form.
  const editsPartnerWide = modalMode === 'edit' && Boolean(selectedProviderDetails?.partnerId ?? selectedProvider?.partnerId);

  const handleSubmit = async (values: SsoProviderFormValues) => {
    const repointsSharedProvider = modalMode === 'edit'
      && selectedProviderDetails?.callback?.redirectUriMode === 'shared'
      && (values.issuer || '') !== (selectedProviderDetails?.issuer || '');
    if (repointsSharedProvider) {
      setPendingRepoint(values);
      return;
    }
    await continueSubmit(values);
  };

  const handleConfirmRepoint = async () => {
    const values = pendingRepoint;
    setPendingRepoint(null);
    if (values) await continueSubmit(values);
  };

  const continueSubmit = async (values: SsoProviderFormValues) => {
    // #4068: enabling Enforce SSO on an EDIT (newly — keeping it on isn't a
    // transition) can lock out every unlinked user on the axis. Preflight and
    // demand explicit confirmation naming them before the save goes out.
    // Deliberately NOT on create, and NOT on an INACTIVE provider: providers
    // are born inactive and enforcement only bites while status is 'active'
    // (the server guard has the same status term), so neither transition can
    // lock anyone out — the warning fires at the activation toggle, where
    // it's true. Warning earlier would cry lockout (including a false
    // self-lockout) on 100% of first-time setups.
    const newlyEnforcing = values.enforceSSO
      && modalMode === 'edit'
      && !selectedProviderDetails?.enforceSSO
      && (selectedProviderDetails?.status ?? selectedProvider?.status) === 'active';
    if (newlyEnforcing && selectedProvider) {
      const seq = openSeq.current;
      const done = startSubmit();
      const preflight = await fetchEnforcementPreflight({ providerId: selectedProvider.id });
      done();
      if (preflight === 'aborted' || seq !== openSeq.current || formOrgGoneRef.current) return;
      if (preflight !== 'unavailable' && preflight.unlinkedCount > 0) {
        openLockoutConfirm(preflight, { kind: 'save', values });
        return;
      }
    }
    await submitProvider(values, false);
  };

  /** False when it was not saved; the reason was told. */
  const submitProvider = async (values: SsoProviderFormValues, acknowledgeLockout: boolean): Promise<boolean> => {
    const seq = openSeq.current;
    const editing = modalMode === 'edit' && selectedProvider !== null;
    let payload: Record<string, unknown>;
    if (editing) {
      payload = changedSsoFields(values, selectedProviderDetails);
      if (Object.keys(payload).length === 0) {
        showToast({ type: 'info', message: t('ssoProvidersPage.nothingToSave') });
        handleCloseModal();
        return true;
      }
      // #4068: confirm-through for the API's lockout guard. Only PATCH (and
      // the status route) accept it — a create can't lock anyone out because
      // providers are born inactive.
      if (acknowledgeLockout) payload.acknowledgeLockout = true;
    } else {
      payload = { ...values, stepUpAcr: values.stepUpAcr?.trim() || null };
      delete payload.renewDefaultRole;
      // A partner-wide provider creates no accounts, so no choice about them is sent.
      if (values.ownerScope === 'partner') {
        delete payload.autoProvision;
        delete payload.defaultRoleId;
      }
    }

    const done = startSubmit();
    const failed = t('ssoProvidersPage.failedToSaveProvider', { name: values.name });
    try {
      // A blank optional field (e.g. defaultRoleId reset to "Select a role",
      // issuer backspaced out) is posted as '' here. The API normalizes ''
      // to an explicit NULL — clearing the column — rather than leaving it
      // untouched, so the admin can actually unset a previously-configured
      // default role. Mutation outcome (success or failure) must always
      // reach the user — runAction is the repo convention for that.
      const saved = await runAction<{ data?: Partial<SsoProvider> }>({
        request: () => fetchWithAuth(
          editing ? `/sso/providers/${selectedProvider.id}` : '/sso/providers',
          { method: editing ? 'PATCH' : 'POST', body: JSON.stringify(payload) }
        ),
        errorFallback: failed,
        // The raw 409 message is written for API callers ("resend with
        // acknowledgeLockout: true") — the web user gets the confirm dialog
        // instead (below), so soften the toast to match.
        friendly: outcomeOf(values.name, failed, () => seq !== openSeq.current || formOrgGoneRef.current, (code) => {
          if (code === 'sso_enforcement_lockout_confirmation_required') {
            return t('ssoProvidersPage.enforceLockoutConfirmationNeeded');
          }
          // #7252: the API could not resolve an org for an org-owned create
          // (no org selected). Tell the user what to do next.
          if (code === 'sso_provider_org_required') {
            return t('ssoProvidersPage.providerNeedsOrganization');
          }
          return undefined;
        }),
        onUnauthorized: () => navigateTo('/login', { replace: true })
      });

      // The window goes, the row shows what was saved, then the message; the list is read behind them.
      const row = saved?.data;
      // After a switch of the organization a new provider may belong to the former one.
      const sameList = seq === openSeq.current && !formOrgGoneRef.current;
      if (seq === openSeq.current) handleCloseModal();
      if (editing) showSaved(selectedProvider.id, { ...(payload as Partial<SsoProvider>), ...row });
      else if (row?.id && sameList) {
        const created = { ...listed(row), id: row.id } as SsoProvider;
        setProviders((shown) => [...shown.filter(({ id }) => id !== created.id), created]);
      }
      showToast({
        type: 'success',
        message: editing
          ? t('ssoProvidersPage.providerUpdated', { name: values.name })
          : t('ssoProvidersPage.providerCreated', { name: values.name }),
      });
      // Reads the organization that is selected now. After a switch too: a
      // partner-wide provider stands in every organization's list.
      void fetchProviders();
      return true;
    } catch (err) {
      // Server backstop refused an unconfirmed lockout (preflight was
      // unavailable, or the population changed between preflight and save):
      // open the same confirm dialog from the 409's own payload so the admin
      // can actually proceed — never leave them looping on a toast.
      if (err instanceof ActionError && err.code === 'sso_enforcement_lockout_confirmation_required') {
        const preflight = (err.body as { preflight?: EnforcementPreflight } | undefined)?.preflight;
        if (seq !== openSeq.current || formOrgGoneRef.current) return false;
        if (preflight) {
          openLockoutConfirm(preflight, { kind: 'save', values });
          return false;
        }
      }
      handleActionError(err, t('ssoProvidersPage.anErrorOccurred'));
      return false;
    } finally {
      done();
    }
  };

  // The question stays until the server has answered, and after a refusal.
  const sentQuestion = useRef<PendingEnforceAction | null>(null);
  const shownQuestion = useRef(pendingEnforceAction);
  shownQuestion.current = pendingEnforceAction;
  const handleConfirmEnforceLockout = async () => {
    const action = pendingEnforceAction;
    if (!action || sentQuestion.current === action) return;
    sentQuestion.current = action;
    const saved = action.kind === 'save'
      ? await submitProvider(action.values, true)
      : await performToggleStatus(action.provider, 'active', true);
    if (sentQuestion.current === action) sentQuestion.current = null;
    // Another question took its place, or the organization changed.
    if (shownQuestion.current !== action) return;
    if (saved) closeLockoutConfirm();
    // Asked afresh: its Confirm takes one press only.
    else setLockoutQuestion((count) => count + 1);
  };

  const handleConfirmDelete = async () => {
    if (!selectedProvider) return;
    const seq = openSeq.current;
    const { name } = selectedProvider;
    const done = startSubmit();
    const failed = t('ssoProvidersPage.failedToDeleteProvider', { name });
    try {
      await runAction({
        request: () => fetchWithAuth(`/sso/providers/${selectedProvider.id}`, { method: 'DELETE' }),
        errorFallback: failed,
        friendly: outcomeOf(name, failed, () => seq !== openSeq.current),
        onUnauthorized: () => navigateTo('/login', { replace: true })
      });

      // The question and the row go at once, then the message; the list is read behind them.
      if (seq === openSeq.current) handleCloseModal();
      setProviders((shown) => shown.filter((row) => row.id !== selectedProvider.id));
      showToast({ type: 'success', message: t('ssoProvidersPage.providerDeleted', { name }) });
      // Reads the organization that is selected now. After a switch too: a
      // partner-wide provider stands in every organization's list.
      void fetchProviders();
    } catch (err) {
      handleActionError(err, t('ssoProvidersPage.anErrorOccurred'));
    } finally {
      done();
    }
  };

  // A deleted provider takes its row, and the button that had the focus, with it.
  const listRoot = useRef<HTMLDivElement>(null);
  useListFocus(listRoot, t('ssoProviderList.sSOProviders'));

  // The organization is still being chosen: what was read so far is not the answer.
  const pending = loading || (isPartnerScope && !customersRead && orgScope.status === 'loading');
  const addProvider = mayChangeSso && (
    <button
      type="button"
      onClick={handleAdd}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
    >
      <Plus className="h-4 w-4" aria-hidden="true" />
      {t('ssoProvidersPage.addProvider')}
    </button>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('ssoProvidersPage.singleSignOn')}
        description={t('ssoProvidersPage.configureSSOProvidersForSecureAuthentication')}
        actions={addProvider}
      />

      {callbackTestResult && (
        <div
          data-testid="sso-callback-test-result"
          role="status"
          className={callbackTestResult === 'passed'
            ? 'flex items-start justify-between gap-3 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-200'
            : 'flex items-start justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive'}
        >
          <span>
            {callbackTestResult === 'passed'
              ? t('ssoCallbackAddress.testPassed')
              : t('ssoCallbackAddress.testFailed')}
          </span>
          <button
            type="button"
            onClick={() => setCallbackTestResult(null)}
            className="shrink-0 text-xs font-medium underline-offset-2 hover:underline"
          >
            {t('common:actions.close')}
          </button>
        </div>
      )}

      <StateRegion label={t('ssoProvidersPage.editSSOProvider')}>
        {editLoadError && (
          <ErrorState
            title={t('ssoProvidersPage.loadDetailsFailed', { name: editLoadError.provider.name })}
            message={editLoadError.message}
            onRetry={() => void handleEdit(editLoadError.provider)}
            testId="sso-details-load-error"
          />
        )}
      </StateRegion>

      <StateRegion label={t('ssoProviderList.sSOProviders')} className="space-y-6">
        {pending ? (
          <LoadingState layout="rows" columns={6} label={t('ssoProvidersPage.loadingSSOProviders')} testId="sso-providers-loading" />
        ) : (
          <>
            {error && (stale && providers.length > 0 ? (
              <ReadFailed
                variant="warning"
                message={t('common:stateParts.error.refreshFailed')}
                onRetry={fetchProviders}
                testId="sso-providers-stale"
                retryTestId="sso-providers-stale-retry"
              />
            ) : <ErrorState title={error} onRetry={retry} testId="sso-providers-error" />)}
            {!customersRead && orgScope.scope === 'all' && (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm" data-testid="sso-customers-not-shown">
                {t('ssoProvidersPage.customersNotShown')}
              </p>
            )}
            <div ref={listRoot}>
              {(!error || providers.length > 0) && (customersRead || isPartnerScope) && (
                <SsoProviderList
                  mayChange={mayChangeProvider}
                  mayTest={mayChangeSso}
                  providers={providers}
                  partnerWideOnly={!customersRead}
                  onEdit={handleEdit}
                  onTest={handleTest}
                  onToggleStatus={handleToggleStatus}
                  onDelete={handleDelete}
                  statusBusy={statusBusy}
                />
              )}
            </div>
          </>
        )}
      </StateRegion>

      <Dialog
        open={modalMode === 'add' || modalMode === 'edit'}
        onClose={requestClose}
        title={modalMode === 'add' ? t('ssoProvidersPage.addSSOProvider') : t('ssoProvidersPage.editSSOProvider')}
        labelledBy="sso-provider-form-title"
        maxWidth="3xl"
        className="max-h-[90vh] overflow-y-auto p-6"
      >
        <div className="mb-4">
          <h2 id="sso-provider-form-title" className="text-lg font-semibold">
            {modalMode === 'add' ? t('ssoProvidersPage.addSSOProvider') : t('ssoProvidersPage.editSSOProvider')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {modalMode === 'add'
              ? t('ssoProvidersPage.configureANewSSOProviderForYourOrganization')
              : t('ssoProvidersPage.updateTheSSOProviderConfiguration')}
          </p>
        </div>
        {modalMode === 'add' && (
          <p className="mb-4 rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            {t('ssoCallbackAddress.newProviderNote')}
          </p>
        )}
        {modalMode === 'edit' && selectedProvider && selectedProviderDetails?.callback && !formOrgGone && (
          <SsoCallbackAddressPanel
            providerId={selectedProvider.id}
            callback={selectedProviderDetails.callback}
            onSwitched={(callback) => {
              setSelectedProviderDetails((prev: any) => (prev ? { ...prev, callback } : prev));
              void fetchProviders();
            }}
          />
        )}
        <SsoProviderForm
          key={selectedProvider?.id ?? 'new'}
          onSubmit={handleSubmit}
          onCancel={requestClose}
          onTestConnection={modalMode === 'edit' ? handleTestFromForm : undefined}
          presets={presets}
          roles={roles}
          defaultValues={selectedProviderDetails ? storedFormValues(selectedProviderDetails) : undefined}
          submitLabel={modalMode === 'add'
            ? t('ssoProvidersPage.createProvider')
            : t('ssoProvidersPage.saveChanges')}
          loading={submitting}
          connectionTest={connectionTest}
          onDirtyChange={setFormDirty}
          partnerWide={editsPartnerWide}
          rolesRead={rolesRead}
          organizationGone={formOrgGone}
          isEditing={modalMode === 'edit'}
          hasClientSecret={selectedProviderDetails?.hasClientSecret}
          showOwnerScope={isPartnerScope}
          noOrgSelected={orgScope.status !== 'loading' && orgScope.scope !== 'org'}
          canManagePartnerWide={canManagePartnerWide}
        />
      </Dialog>
      {discardDialog}

      <ConfirmDialog
        open={modalMode === 'delete'}
        onClose={() => { if (!submitting) handleCloseModal(); }}
        onConfirm={() => void handleConfirmDelete()}
        title={t('ssoProvidersPage.deleteSSOProvider')}
        message={t('ssoProvidersPage.deleteQuestion', { name: selectedProvider?.name })}
        confirmLabel={t('ssoProvidersPage.deleteProvider')}
        isLoading={submitting}
        confirmTestId="sso-delete-confirm"
      >
        {selectedProvider?.status === 'active' && (
          <p className="mb-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <strong>{t('ssoProvidersPage.warning')}</strong> {t('ssoProvidersPage.thisProviderIsCurrentlyActiveUsersWhoRelyOnThisProviderF')}</p>
        )}
        <p className="text-sm text-muted-foreground">
          {t('ssoProvidersPage.thisWillAlsoRemoveAllLinkedSSOIdentitiesThisActionCannot')}</p>
      </ConfirmDialog>

      <Dialog
        open={modalMode === 'test'}
        onClose={handleCloseModal}
        title={t('ssoProvidersPage.connectionTestResult')}
        labelledBy="sso-test-title"
        className="max-h-[90vh] overflow-y-auto p-6"
      >
        <h2 id="sso-test-title" className="text-lg font-semibold">{t('ssoProvidersPage.connectionTestResult')}</h2>
        <p className="mb-4 mt-1 text-sm font-medium">{selectedProvider?.name}</p>
        <SsoTestResult test={connectionTest} />
        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={handleCloseModal}
            className="h-10 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
          >
            {t('ssoProvidersPage.close')}</button>
        </div>
      </Dialog>

      <ConfirmDialog
        open={pendingRepoint !== null}
        onClose={() => setPendingRepoint(null)}
        onConfirm={handleConfirmRepoint}
        title={t('ssoCallbackAddress.confirmTitle')}
        message={(
          <span className="block space-y-2">
            <span className="block">{t('ssoCallbackAddress.repointMoves')}</span>
            <code className="block break-all rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs">
              {selectedProviderDetails?.callback?.providerCallbackUrl}
            </code>
            <span className="block">{t('ssoCallbackAddress.confirmBody')}</span>
          </span>
        )}
        confirmLabel={t('common:actions.save')}
        variant="warning"
        isLoading={submitting}
        dialogTestId="sso-repoint-confirm-dialog"
        confirmTestId="sso-repoint-confirm"
      />

      {enforcePreflight && pendingEnforceAction && (
        <SsoLockoutDialog
          key={lockoutQuestion}
          preflight={enforcePreflight}
          onClose={() => { if (sentQuestion.current !== pendingEnforceAction) closeLockoutConfirm(); }}
          onConfirm={() => void handleConfirmEnforceLockout()}
        />
      )}
    </div>
  );
}
