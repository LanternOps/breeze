import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { Building2, Loader2, Save } from 'lucide-react';
import EmailTemplatesTab from './EmailTemplatesTab';
import SettingsSectionNav from './SettingsSectionNav';
import { useAuthStore } from '../../stores/auth';
import { useCallerVerificationEnabled } from '../../lib/useCallerVerificationEnabled';
import { useFeaturesStore } from '../../stores/featuresStore';
import { PartnerCallerVerificationPolicy } from '../callerVerification/CallerVerificationPolicyForm';
import { useJwtClaims } from '../../lib/authScope';
import { useOrgStore } from '../../stores/orgStore';
import PartnerSecurityTab from './PartnerSecurityTab';
import PartnerApprovalSecurityCard from './PartnerApprovalSecurityCard';
import PartnerNotificationsTab from './PartnerNotificationsTab';
import PartnerEventLogsTab from './PartnerEventLogsTab';
import PartnerDefaultsTab from './PartnerDefaultsTab';
import PartnerBrandingTab from './PartnerBrandingTab';
import PartnerAiBudgetsTab from './PartnerAiBudgetsTab';
import PartnerAiApprovalsTab from './PartnerAiApprovalsTab';
import PartnerAiModelsTab from './aiModels/PartnerAiModelsTab';
import PartnerMlFeaturesCard from './PartnerMlFeaturesCard';
import PartnerAiDataPolicyCard from './PartnerAiDataPolicyCard';
import PartnerRemoteAccessTab from './PartnerRemoteAccessTab';
import PartnerSendingDomainTab from './PartnerSendingDomainTab';
import PartnerCompanyTab from './PartnerCompanyTab';
import KnownGuestsSettings from './KnownGuestsSettings';
import PartnerModulesCard from './PartnerModulesCard';
import PartnerRegionalTab from './PartnerRegionalTab';
import LoginBrandingCard from './LoginBrandingCard';
import TrustTemplateSettings from '../trustCenter/TrustTemplateSettings';
import { useTranslation } from 'react-i18next';
import MfaPolicyOffBanner from '../auth/MfaPolicyOffBanner';
import { isTabVisible } from './sendingDomains/domainView';
import { TAB_BY_KEY, tabFromHash, visibleTabGroups, type TabKey } from './partnerSettings/tabRegistry';
import { isFeatureHiddenForViewer } from '../../lib/featureMaturity';
import { usePartnersMeUnit } from './partnerSettings/usePartnersMeUnit';
import { isUnitValid, type SaveUnit, type SaveUnitId } from './partnerSettings/saveUnits';
import { usePartnerSettingsSave } from './partnerSettings/usePartnerSettingsSave';
import { usePartnerSettingsDraftStore } from './partnerSettings/partnerSettingsDraftStore';
import { useCallerVerificationUnit } from './partnerSettings/units/callerVerificationUnit';
import { useLoginBrandingUnit } from './partnerSettings/units/loginBrandingUnit';
import { useTrustCenterUnit } from './partnerSettings/units/trustCenterUnit';
import { useAiFeatureDefaultsUnit } from './partnerSettings/units/aiFeatureDefaultsUnit';
import { useAiDataPolicyUnit } from './partnerSettings/units/aiDataPolicyUnit';
import { usePortalAccessPolicyUnit } from './partnerSettings/units/portalAccessPolicyUnit';
import PartnerCustomerPortalTab from './partnerSettings/PartnerCustomerPortalTab';
import { SsoOnlyConfirmHost } from './portalAccess/ssoOnlyConfirmRequests';
import PartnerSettingsStatus, { deriveStatus, type AutosaveReport } from './partnerSettings/PartnerSettingsStatus';
import FormCard from './partnerSettings/FormCard';
import { PartnerSettingsSaveContext } from './partnerSettings/partnerSettingsSaveContext';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PageHeader } from '../shared/PageHeader';
import AccessDenied from '../shared/AccessDenied';
import { usePermissions } from '../../lib/permissions';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import BadgeLegend from './partnerSettings/BadgeLegend';
import { PartnerInheritanceContext } from './partnerSettings/inheritanceContext';
import InheritanceSidePanel, { InheritanceDrawer } from './partnerSettings/InheritanceSidePanel';
import { usePartnerInheritanceUi } from './partnerSettings/usePartnerInheritanceUi';

// Kept on this module's surface: existing callers and tests import it from here.
export { runPartnerSave } from './partnerSettings/usePartnersMeUnit';

/** The cards of these units say by themselves that they can only be read. */
const NOTES_OF_THEIR_OWN: ReadonlySet<SaveUnitId> = new Set(['callerVerification', 'trustCenter', 'aiFeatureDefaults', 'aiDataPolicy', 'portalAccessPolicy']);

/** Every tab stands on GET /orgs/partners/me, which asks for organizations:read. */
export default function PartnerSettingsPage() {
  const { permissions, can } = usePermissions();
  if (permissions && !can('organizations', 'read')) return <AccessDenied testId="partner-settings-denied" />;
  return <PartnerSettings />;
}

function PartnerSettings() {
  usePageHistory();
  const { t } = useTranslation('settings');
  const { currentPartnerId, isLoading: contextLoading, adoptPartnerId } = useOrgStore();
  const me = usePartnersMeUnit();
  const { partner, state, update, loading, error } = me;
  const [requestedTab, setActiveTab] = useState<TabKey>('company');
  // Hidden features the server previews. A tab of a hidden, un-previewed
  // feature never renders, whether reached from the rail or a `#hash` deep
  // link: the page shows the default tab instead (derived, so its panel never
  // mounts even for one render).
  const previewFeatures = useFeaturesStore(s => s.previewFeatures);
  const requestedFeature = TAB_BY_KEY[requestedTab].feature;
  const activeTab: TabKey =
    requestedFeature && isFeatureHiddenForViewer(requestedFeature, previewFeatures) ? 'company' : requestedTab;
  // A status-line link asks for a field to be focused once its tab has rendered.
  const [focusRequest, setFocusRequest] = useState<string | null>(null);
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide) !== false;
  // Each save unit is one route, and the routes ask for different permissions.
  const mayWriteOrganizations = useMayChange('organizations', 'write');
  const mayManageBilling = useMayChange('billing', 'manage');
  const mayWriteAiAgents = useMayChange('ai_agents', 'write');
  // The card for approval security: it has to be read, and its route asks for the whole partner.
  const mayReadUsers = useMayChange('users', 'read');
  const mayWriteUsers = useMayChange('users', 'write', { partnerWide: true });
  const mayChangeApprovalRule = mayReadUsers && mayWriteUsers;
  const maySaveUnit = (id: SaveUnitId) =>
    id === 'aiFeatureDefaults' ? mayManageBilling : id === 'aiDataPolicy' ? mayWriteAiAgents : mayWriteOrganizations;

  // Drafts of the self-contained units are page-scoped: reset on unmount and on a partner switch.
  const setDraftPartner = usePartnerSettingsDraftStore(s => s.setPartner);
  useEffect(() => { setDraftPartner(currentPartnerId ?? null); }, [currentPartnerId, setDraftPartner]);
  useEffect(() => () => usePartnerSettingsDraftStore.getState().reset(), []);

  const callerVerificationUnit = useCallerVerificationUnit();
  const loginBrandingUnit = useLoginBrandingUnit();
  const trustCenterUnit = useTrustCenterUnit();
  const aiFeatureDefaultsUnit = useAiFeatureDefaultsUnit();
  const aiDataPolicyUnit = useAiDataPolicyUnit();
  const portalAccessPolicyUnit = usePortalAccessPolicyUnit();
  const units: SaveUnit[] = useMemo(
    () => [me.unit, callerVerificationUnit, loginBrandingUnit, trustCenterUnit, aiFeatureDefaultsUnit, aiDataPolicyUnit, portalAccessPolicyUnit],
    [me.unit, callerVerificationUnit, loginBrandingUnit, trustCenterUnit, aiFeatureDefaultsUnit, aiDataPolicyUnit, portalAccessPolicyUnit]
  );
  // Approval security has a Save of its own; the status line and the rail still name it.
  const [approvalRuleDirty, setApprovalRuleDirty] = useState(false);
  const dirtyTabs = useMemo(() => {
    const dirty: Partial<Record<TabKey, boolean>> = { ...me.dirtyTabs };
    for (const unit of units) if (unit.id !== 'partnersMe' && unit.isDirty()) for (const tab of unit.tabs) dirty[tab] = true;
    if (approvalRuleDirty) dirty.security = true;
    return dirty;
  }, [me.dirtyTabs, units, approvalRuleDirty]);
  const isDirty = units.some(u => u.isDirty());

  // Warn before a full or soft navigation away discards unsaved edits.
  useUnsavedGuard(isDirty, t('partnerSettingsPage.unsavedConfirm'));

  // Edits held inside a section (an email template) go with it, so leaving the section asks first.
  const { register: registerForm, leaveView, leaveViewDialog } = useUnsavedForms({
    view: activeTab,
    viewOf: hash => tabFromHash(hash) ?? activeTab,
  });

  const { load, markNoPartner } = me;
  // The partner this page last loaded. `contextLoading` flips with every org
  // store fetch (partners, orgs, sites) while the partner id stays the same;
  // reloading on each flip re-read partners/me and every side read, and wiped
  // the form mid-edit (#9949). Only a partner change reloads; Retry calls
  // `load` directly.
  const loadedPartnerRef = useRef<string | null>(null);
  const jwt = useJwtClaims();
  const tokenKnown = jwt.status === 'resolved';
  const tokenPartnerId = jwt.status === 'resolved' && jwt.claims.scope === 'partner' ? jwt.claims.partnerId : null;
  useEffect(() => {
    if (currentPartnerId) {
      if (loadedPartnerRef.current === currentPartnerId) return;
      loadedPartnerRef.current = currentPartnerId;
      void load();
      return;
    }
    loadedPartnerRef.current = null;
    if (contextLoading) return;
    // No partner context in store yet. Seed it from the JWT (handles
    // first-login and cleared-storage cases where currentPartnerId is null).
    // adoptPartnerId, NOT setPartner: setPartner resets the org selection and
    // the subsequent auto-select snapped scope to the first org — visiting
    // this page silently hijacked the user's chosen context.
    // An undecodable token has all-null claims, so the access-denied
    // fall-through below covers it too; without a token yet, nothing is known.
    if (!tokenKnown) return;
    if (tokenPartnerId) {
      adoptPartnerId(tokenPartnerId);
      return; // Re-render will follow with currentPartnerId set
    }
    markNoPartner(); // JWT confirms non-partner scope; show access denied
  }, [currentPartnerId, contextLoading, load, markNoPartner, adoptPartnerId, tokenKnown, tokenPartnerId]);

  // Deep-link support: open the tab named in the URL hash on mount (e.g.
  // `/settings/partner#security`). Seeded SSR-safe via the 'company' default above; the hash is
  // applied client-side here to avoid a hydration mismatch. Also tracks external
  // hash changes (back/forward, in-app links, the nav anchors below).
  useEffect(() => {
    const applyHash = () => {
      const tab = tabFromHash(window.location.hash);
      if (tab) setActiveTab(tab);
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  // Activate a tab and push its canonical hash so the URL stays bookmarkable
  // and browser back/forward walks the visited tabs.
  const openTab = (key: TabKey, fieldId?: string | null) => {
    const open = () => {
      setActiveTab(key);
      const canonical = `#${TAB_BY_KEY[key].hash}`;
      if (window.location.hash !== canonical) window.location.hash = canonical;
      if (fieldId) setFocusRequest(fieldId);
    };
    if (key === activeTab) open();
    else leaveView(open);
  };

  useEffect(() => {
    if (!focusRequest) return;
    const el = document.getElementById(focusRequest);
    if (el) {
      el.focus();
      setFocusRequest(null);
    }
  }, [focusRequest, activeTab]);

  const sendingDomainsVisible = isTabVisible(me.sendingDomainsCapability);

  const callerVerificationVisible = useCallerVerificationEnabled();
  const callerVerificationSettled = useFeaturesStore(s => s.loaded);

  // Registry hash resolution is independent of visibility, so `#sending-domains`
  // and `#caller-verification` keep resolving; visibility trims the rendered nav.
  const visibleGroups = useMemo(
    () => visibleTabGroups({ sendingDomains: sendingDomainsVisible, callerVerification: callerVerificationVisible, previewFeatures }),
    [sendingDomainsVisible, callerVerificationVisible, previewFeatures]
  );

  // A bookmark to a tab this instance hides falls back to Company — but only
  // once the capability read has actually settled.
  useEffect(() => {
    if (me.sendingDomainsChecked && !sendingDomainsVisible && activeTab === 'sendingDomains') {
      setActiveTab('company');
    }
  }, [me.sendingDomainsChecked, sendingDomainsVisible, activeTab]);

  // Same for a `#caller-verification` bookmark: wait for the features store to
  // settle, or a cold load would bounce to Security.
  useEffect(() => {
    if (callerVerificationSettled && !callerVerificationVisible && activeTab === 'callerVerification') {
      setActiveTab('security');
    }
  }, [callerVerificationSettled, callerVerificationVisible, activeTab]);

  const { save, saving, failedUnits, otherUnitsSaved, savedAt } = usePartnerSettingsSave(units);
  const savesSomething = mayWriteOrganizations || mayManageBilling || mayWriteAiAgents || mayChangeApprovalRule;
  const maySaveEdits = savesSomething && units.every(u => !u.isDirty() || maySaveUnit(u.id));
  const canSave = canManagePartnerWide && maySaveEdits && !saving && isDirty && units.every(u => !u.isDirty() || isUnitValid(u));
  // The last outcome of an autosave control (ML switches, Modules), for the status line.
  const [autosave, setAutosave] = useState<AutosaveReport | null>(null);

  const statusState = deriveStatus({
    units,
    dirtyTabs,
    saving,
    readOnly: !canManagePartnerWide || !maySaveEdits,
    failedUnits,
    otherUnitsSaved,
    savedAt,
    autosave,
  });

  // Stable across renders (the card context would otherwise re-render every
  // consumer); reads the latest state through a ref.
  const latest = useRef({ canSave, save, statusState, openTab });
  latest.current = { canSave, save, statusState, openTab };
  const handleSave = useCallback(() => {
    const { canSave: ok, save: run, statusState: s, openTab: open } = latest.current;
    if (ok) { void run(); return; }
    // Enter on a form that cannot save: take the user to what blocks it.
    if (s.kind === 'invalid') open(s.tab, s.fieldId);
  }, []);
  const { inheritanceUi, tabState, drill, setDrill, setDrillSearch, sidePanel } = usePartnerInheritanceUi({
    partnerId: currentPartnerId, partner, activeTab, state, baseline: me.baseline,
  });

  const saveApi = useMemo(() => ({
    submit: handleSave,
    reportAutosave: (tab: TabKey, outcome: AutosaveReport['outcome']) => setAutosave({ tab, outcome }),
  }), [handleSave]);

  // Show a loading state while the partner context is still resolving, NOT the
  // access-denied state. The partner store starts empty (currentPartnerId null)
  // and only fills after the store fetch or the JWT-seed effect below runs, so
  // gating "access denied" purely on `!currentPartnerId` flashes the denied UI
  // for ~1-2s before self-correcting (cousin of the partners.length>0 gating
  // class). The effect keeps `loading` true until it has CONFIRMED a
  // non-partner scope (it calls markNoPartner only on that branch), so
  // `loading || contextLoading` is the true "still resolving" signal. Only once
  // resolution finishes and there is genuinely no partner do we deny access.
  if (loading || (!currentPartnerId && contextLoading)) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin mx-auto text-primary" />
          <p className="mt-4 text-sm text-muted-foreground">{t('partnerSettingsPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (!currentPartnerId) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 text-center dark:border-amber-800 dark:bg-amber-950">
        <Building2 className="mx-auto h-12 w-12 text-amber-500" />
        <h2 className="mt-4 text-lg font-semibold">{t('partnerSettingsPage.accessRequired')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('partnerSettingsPage.accessDescription')}
        </p>
      </div>
    );
  }

  if (!partner || !state) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button type="button" onClick={() => void load()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  const activeDef = TAB_BY_KEY[activeTab];
  // A form card: its fields save with the header Save, and Enter submits it.
  // They are locked by the right of the unit that saves the tab, so an edit that
  // cannot be saved never holds back the edits of the other tabs.
  const activeUnit = units.find(u => u.tabs.includes(activeTab));
  const roleLocks = activeUnit !== undefined && !maySaveUnit(activeUnit.id);
  const locked = roleLocks || !canManagePartnerWide;
  const card = (node: React.ReactNode) => <FormCard locked={locked}>{node}</FormCard>;
  const bare = (node: React.ReactNode, className = '') => <FormCard locked={locked} className={className}>{node}</FormCard>;
  // The status line speaks for the whole page, and some tabs say it themselves.
  const approvalOnly = roleLocks && activeTab === 'security' && mayChangeApprovalRule;
  const saysReadOnly = roleLocks && !approvalOnly && !NOTES_OF_THEIR_OWN.has(activeUnit.id) && statusState.kind !== 'readOnly';

  return (
    <UnsavedFormsContext.Provider value={registerForm}>
    <PartnerSettingsSaveContext.Provider value={saveApi}>
    <PartnerInheritanceContext.Provider value={inheritanceUi}>
    <div className="space-y-6">
      <PageHeader
        testId="partner-settings-header"
        title={t('partnerSettingsPage.title')}
        description={t('partnerSettingsPage.description', { name: partner.name || t('partnerSettingsPage.yourMsp') })}
        actions={<>
          <PartnerSettingsStatus state={statusState} onOpenTab={openTab} roleRefuses={!maySaveEdits} />
          <button type="button" data-testid="partner-settings-save" onClick={handleSave} disabled={!canSave}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {saving ? t('common:states.saving') : t('partnerSettingsPage.saveSettings')}
          </button>
        </>}
      />

      {/* The layout's copy stands down on this route (placement="layout"), so
          exactly one banner shows, aligned to this container. */}
      <MfaPolicyOffBanner placement="page" />
      {/* The header Save's sso_only confirmation (portal access policy unit, W4 D12). */}
      <SsoOnlyConfirmHost />
      <ConfirmDialog
        open={me.ipQuestion !== null}
        onClose={() => me.ipQuestion?.answer(false)}
        onConfirm={() => me.ipQuestion?.answer(true)}
        variant="warning"
        title={t('partnerSettingsPage.confirmIpTitle')}
        message={me.ipQuestion?.risk === 'unknown' ? t('partnerSettingsPage.confirmIpUnknown') : t('partnerSettingsPage.confirmIpNotCovered')}
        confirmLabel={t('partnerSettingsPage.confirmIpSave')}
        dialogTestId="partner-ip-lockout-dialog"
        confirmTestId="partner-ip-lockout-confirm"
      />
      {leaveViewDialog}

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-destructive">
          <p className="text-sm">{error}</p>
        </div>
      )}

      {/* The third column only exists while the ≥1920 px query matches (sidePanel
          is gated on it), so its template needs no breakpoint variant — which
          would also lose to lg:grid-cols in Tailwind's variant order. */}
      <div className={`grid gap-6 ${sidePanel ? 'grid-cols-[240px_minmax(0,1fr)_360px]' : 'lg:grid-cols-[240px_minmax(0,1fr)]'}`}>
        <SettingsSectionNav
          groups={visibleGroups.map(group => ({
            label: t(/* i18n-dynamic */ group.label),
            items: group.tabs.map(tab => ({ ...tab, label: t(/* i18n-dynamic */ tab.label), description: t(/* i18n-dynamic */ tab.description), dirty: !!dirtyTabs[tab.key] })),
          }))}
          activeKey={activeTab}
          onNavigate={key => openTab(key as TabKey)}
          selectId="partner-settings-section"
          testIdPrefix="partner-settings"
        />

        <div className="min-w-0 space-y-6">
          {/* Ticketing now has its own standalone page (M0) — this tab links out
              to it rather than embedding the tab group. */}
          {activeTab === 'ticketing' && (
            <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="partner-settings-ticketing-panel">
              <h2 className="text-lg font-semibold">{t('partnerSettingsPage.tabs.ticketing.label')}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{t('partnerSettingsPage.tabs.ticketing.description')}</p>
              <a
                href="/settings/ticketing"
                data-testid="partner-settings-ticketing-link"
                className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
              >
                {t('partnerSettingsPage.tabs.ticketing.linkCta')}
              </a>
            </div>
          )}

          {activeDef.kind === 'panel' && (
            <section aria-labelledby="partner-settings-panel-heading" className="space-y-6">
              <div className="space-y-1">
                <h2 id="partner-settings-panel-heading" data-testid="partner-settings-panel-heading" className="text-lg font-semibold">
                  {t(/* i18n-dynamic */ activeDef.label)}
                </h2>
                <p className="max-w-prose text-sm text-muted-foreground">{t(/* i18n-dynamic */ activeDef.description)}</p>
              </div>
              <BadgeLegend tab={activeTab} />
              <ReadOnlyNote allowed={!saysReadOnly} className="" />
              {approvalOnly && (
                <p className="rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground" data-testid="partner-settings-approval-only">
                  {t('partnerSettingsPage.approvalOnly', { card: t('orgApprovalSecurityTab.title') })}
                </p>
              )}
            {activeTab === 'company' && bare(
                <PartnerCompanyTab
                  name={state.companyName}
                  address={state.address}
                  contact={state.contact}
                  emailSignature={state.emailSignature}
                  onEmailSignatureChange={v => update('emailSignature', v)}
                  onNameChange={v => update('companyName', v)}
                  onAddressChange={v => update('address', v)}
                  onContactChange={c => update('contact', c)}
                />, 'space-y-6'
            )}

            {/* Modules Tab (M7): the service management on/off switch gets its own home. */}
            {activeTab === 'modules' && (
              <PartnerModulesCard
                serviceManagementMode={partner.serviceManagementMode}
                topologyFeatureFlags={partner.settings?.topologyFeatureFlags}
              />
            )}

            {activeTab === 'regional' && bare(
              <PartnerRegionalTab
                timezone={state.timezone}
                dateFormat={state.dateFormat}
                timeFormat={state.timeFormat}
                language={state.language}
                onTimezoneChange={v => update('timezone', v)}
                onDateFormatChange={v => update('dateFormat', v)}
                onTimeFormatChange={v => update('timeFormat', v)}
                onLanguageChange={v => update('language', v)}
              />
            )}

            {activeTab === 'security' && card(
              <PartnerSecurityTab data={state.security} onChange={v => update('security', v)} status={me.ipStatus} statusUnavailable={me.ipStatusUnavailable} serverErrors={me.securityServerErrors} />
            )}
            {/* Approval security: its own route, permission and Save, so beside the form card. */}
            {activeTab === 'security' && <PartnerApprovalSecurityCard onDirtyChange={setApprovalRuleDirty} />}
            {/* Caller verification (#6354): partner baseline; the rail hides the
                tab (and the form renders nothing) unless the server flag is on. */}
            {activeTab === 'callerVerification' && bare(<PartnerCallerVerificationPolicy />)}

            {/* Known guests: partner-wide MAC whitelist, with its own add/remove. */}
            {activeTab === 'knownGuests' && <KnownGuestsSettings />}

            {activeTab === 'notifications' && card(<PartnerNotificationsTab data={state.notifications} onChange={v => update('notifications', v)} />)}
            {activeTab === 'eventLogs' && card(<PartnerEventLogsTab data={state.eventLogs} onChange={v => update('eventLogs', v)} />)}
            {activeTab === 'defaults' && card(
              <PartnerDefaultsTab data={state.defaults} onChange={v => update('defaults', v)} pinnableVersions={me.pinnableVersions} />
            )}
            {activeTab === 'branding' && card(<PartnerBrandingTab data={state.branding} onChange={v => update('branding', v)} />)}

            {activeTab === 'loginBranding' && bare(<LoginBrandingCard partnerSlug={partner.slug} />)}

            {/* Trust Center defaults: revisioned, MFA-gated. */}
            {activeTab === 'trustCenter' && bare(<TrustTemplateSettings />)}

            {/* Customer portal: policy form saves with the header Save (Enter submits); the requests list is links only. */}
            {activeTab === 'customerPortal' && bare(<PartnerCustomerPortalTab />)}

            {activeTab === 'aiBudgets' && card(
              <PartnerAiBudgetsTab
                data={state.aiBudgets}
                onChange={v => update('aiBudgets', v)}
                thresholdsText={state.aiBudgetsThresholdsRaw}
                onThresholdsTextChange={me.setThresholdsRaw}
              />
            )}
            {activeTab === 'aiApprovals' && card(
              <PartnerAiApprovalsTab
                data={state.aiApprovals}
                onChange={v => update('aiApprovals', v)}
                budgets={state.aiBudgets}
                onBudgetsChange={v => update('aiBudgets', v)}
              />
            )}

            {/* AI Providers & Models: connection and model rows are list items; the
                feature-defaults card inside is the tab's form card. */}
            {activeTab === 'aiProvider' && (
              <section className="rounded-lg border bg-card p-6 shadow-xs"><PartnerAiModelsTab /></section>
            )}

            {/* AI Features: a data-policy form card beside the ML autosave switches. */}
            {activeTab === 'aiFeatures' && (
              <section className="rounded-lg border bg-card p-6 shadow-xs">
                {bare(<PartnerAiDataPolicyCard />)}
                <PartnerMlFeaturesCard value={partner.settings?.ml} onSaved={ml => me.patchPartnerSettings({ ml })} />
              </section>
            )}

            {activeTab === 'remoteAccess' && card(
              <PartnerRemoteAccessTab
                data={state.remoteAccess}
                saved={me.baseline?.remoteAccess}
                onChange={v => update('remoteAccess', v)}
                networkProxy={state.networkProxy}
                onNetworkProxyChange={v => update('networkProxy', v)}
              />
            )}

            {activeTab === 'emailTemplates' && (
              <section className="space-y-2" data-testid="partner-email-templates-tab">
                <EmailTemplatesTab />
              </section>
            )}

            {/* Custom sender addresses: partner sending domains, DNS records,
                per-stream sender identities and the test send (list kind). */}
            {activeTab === 'sendingDomains' && sendingDomainsVisible && <PartnerSendingDomainTab />}
            </section>
          )}
        </div>

        {sidePanel && (
          <InheritanceSidePanel state={tabState} selection={drill} onSelect={setDrill} onSearch={setDrillSearch} onClear={() => setDrill(null)} />
        )}
      </div>

      {!sidePanel && <InheritanceDrawer selection={drill} onSearch={setDrillSearch} onClose={() => setDrill(null)} />}
    </div>
    </PartnerInheritanceContext.Provider>
    </PartnerSettingsSaveContext.Provider>
    </UnsavedFormsContext.Provider>
  );
}