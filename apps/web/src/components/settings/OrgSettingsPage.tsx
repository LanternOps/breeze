import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  Building2,
  CheckCircle2,
  Contact,
  Copy,
  Check,
  Cloud,
  CreditCard,
  AtSign,
  Fingerprint,
  Globe,
  Monitor,
  Paintbrush,
  PackageOpen,
  Puzzle,
  ScrollText,
  Shield,
  Ticket,
  Archive,
  Wallet
} from 'lucide-react';
import OrgBillingSettings from '../billing/OrgBillingSettings';
import SettingsSectionNav, { type SettingsNavGroup } from './SettingsSectionNav';
import OrgBrandingEditor from './OrgBrandingEditor';
import OrgPortalSettingsEditor from './OrgPortalSettingsEditor';
import OrgPortalUsersEditor from './OrgPortalUsersEditor';
import OrgSignInRegistrationCard from './portalAccess/OrgSignInRegistrationCard';
import OrgDomainsTab from './orgDomains/OrgDomainsTab';
import OrgTicketSettingsEditor from './OrgTicketSettingsEditor';
import OrgDefaultsEditor from './OrgDefaultsEditor';
import type { PinnableVersions, AgentVersionPinsValue } from './AgentVersionPinSelectors';
import OrgNotificationSettings from './OrgNotificationSettings';
import OrgSecuritySettings from './OrgSecuritySettings';
import { CallerVerificationPolicyForm } from '../callerVerification/CallerVerificationPolicyForm';
import OrgAiProcessingToggle from './OrgAiProcessingToggle';
import OrgMlFeaturesCard from './OrgMlFeaturesCard';
import OrgAiDataPolicyCard from './OrgAiDataPolicyCard';
import { OrgApprovalSecurityTab } from './OrgApprovalSecurityTab';
import OrgEventLogSettings, { type LogForwardingData } from './OrgEventLogSettings';
import OrgModelDefaultsCard from './aiModels/OrgModelDefaultsCard';
import OrgAiBudgetSettings from './OrgAiBudgetSettings';
import OrgAiApprovalTimeoutCard from './OrgAiApprovalTimeoutCard';
import { resolveEnrollmentDefaults, type AiApprovalSettings, type ResolvedAiApprovalTimeout, type ResolvedEnrollmentDefaults } from '@breeze/shared';
import OrgAuditRetentionSettings from './OrgAuditRetentionSettings';
import OrgRemoteAccessSettings from './OrgRemoteAccessSettings';
import { useOrgStore } from '../../stores/orgStore';
import { fetchWithAuth, waitForPendingRefresh } from '../../stores/auth';
import { HttpError } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { statusLabelKeys } from '@/lib/orgStatus';
import { useJwtClaims } from '@/lib/authScope';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { isArchiveLifecycleOrg } from '@/lib/archiveLifecycle';
import Pax8OrgTab from '../organizations/Pax8OrgTab';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PageHeader } from '../shared/PageHeader';
import ExtensionSlotHost from '../extensions/ExtensionSlotHost';
import { useStableT } from '@/lib/i18n/useStableT';
import { replaceUrl } from '@/lib/replaceUrl';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import { usePageItemName } from '../layout/usePageItemName';
import { EntityLink } from '../shared/EntityLink';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import AccessDenied from '../shared/AccessDenied';
import { useOrgSettingsTabAccess } from './orgSettingsTabAccess';
import PermissionFieldset, { ReadOnlyNote, ReadOnlySaidAbove, lockedFields, useMayChange, useMayChangeAgentRules, useMayChangeOrganization } from './PermissionFieldset';

type TabKey =
  | 'general' | 'contacts' | 'domains' | 'branding' | 'portal' | 'notifications' | 'security'
  | 'approval-security' | 'ai' | 'event-logs' | 'audit-retention' | 'remote-access' | 'ticketing' | 'contracts' | 'billing' | 'pax8'
  | 'extensions' | 'cloud-tenants';

// Grouped sidebar definition — same anatomy as PartnerSettingsPage (shared
// SettingsSectionNav). Hashes are the section keys (already kebab-case).
const TAB_GROUPS: (Omit<SettingsNavGroup, 'items'> & { items: (SettingsNavGroup['items'][number] & { key: TabKey })[] })[] = [
  {
    label: 'orgSettingsPage.nav.organization',
    items: [
      { key: 'general', hash: 'general', label: 'orgSettingsPage.nav.general', description: 'orgSettingsPage.nav.generalDescription', icon: Building2 },
      { key: 'contacts', hash: 'contacts', label: 'orgSettingsPage.nav.contacts', description: 'orgSettingsPage.nav.contactsDescription', icon: Contact, leavesPage: true },
      // Portal registration W5 (#11382, spec §5.4): the one home for an org's
      // customer email domains. Shown only to partner/system callers — the
      // ticket-config governance gate (plan D9) refuses org-scoped tokens.
      { key: 'domains', hash: 'domains', label: 'orgSettingsPage.nav.domains', description: 'orgSettingsPage.nav.domainsDescription', icon: AtSign },
      // 'contracts' is intentionally NOT a nav item anymore — it moved to the
      // organization record's Contracts & Billing tab (#5075 W03). It stays a
      // resolvable TabKey (see getTabFromHash's explicit case below) purely so
      // an old `#contracts` bookmark/link still redirects there instead of
      // landing on General with a silently-ignored hash.
      { key: 'billing', hash: 'billing', label: 'orgSettingsPage.nav.billing', description: 'orgSettingsPage.nav.billingDescription', icon: CreditCard },
      { key: 'pax8', hash: 'pax8', label: 'orgSettingsPage.nav.pax8', description: 'orgSettingsPage.nav.pax8Description', icon: PackageOpen },
      // Navigation only (#9318): no settings live here. Activating it switches
      // the workspace to this org and opens /integrations#cloud-tenants — see
      // the redirect effect below (same hand-off shape as contacts).
      { key: 'cloud-tenants', hash: 'cloud-tenants', label: 'orgSettingsPage.nav.cloudTenants', description: 'orgSettingsPage.nav.cloudTenantsDescription', icon: Cloud, leavesPage: true },
      { key: 'extensions', hash: 'extensions', label: 'orgSettingsPage.nav.extensions', description: 'orgSettingsPage.nav.extensionsDescription', icon: Puzzle },
    ],
  },
  {
    label: 'orgSettingsPage.nav.portalBranding',
    items: [
      { key: 'branding', hash: 'branding', label: 'orgSettingsPage.nav.branding', description: 'orgSettingsPage.nav.brandingDescription', icon: Paintbrush },
      { key: 'portal', hash: 'portal', label: 'orgSettingsPage.nav.portal', description: 'orgSettingsPage.nav.portalDescription', icon: Globe },
    ],
  },
  {
    label: 'orgSettingsPage.nav.securityAccess',
    items: [
      { key: 'security', hash: 'security', label: 'orgSettingsPage.nav.security', description: 'orgSettingsPage.nav.securityDescription', icon: Shield },
      { key: 'approval-security', hash: 'approval-security', label: 'orgSettingsPage.nav.approvalSecurity', description: 'orgSettingsPage.nav.approvalSecurityDescription', icon: Fingerprint },
      // #6004: the AI budget editor moved off /settings/ai-usage to here, so it
      // sits with the other partner-enforced org settings instead of on a usage
      // report that has no org context under "All organizations".
      { key: 'ai', hash: 'ai', label: 'orgSettingsPage.nav.ai', description: 'orgSettingsPage.nav.aiDescription', icon: Wallet },
      { key: 'remote-access', hash: 'remote-access', label: 'orgSettingsPage.nav.remoteAccess', description: 'orgSettingsPage.nav.remoteAccessDescription', icon: Monitor },
      { key: 'event-logs', hash: 'event-logs', label: 'orgSettingsPage.nav.eventLogs', description: 'orgSettingsPage.nav.eventLogsDescription', icon: ScrollText },
      { key: 'audit-retention', hash: 'audit-retention', label: 'orgSettingsPage.nav.auditRetention', description: 'orgSettingsPage.nav.auditRetentionDescription', icon: Archive },
    ],
  },
  {
    label: 'orgSettingsPage.nav.communications',
    items: [
      { key: 'notifications', hash: 'notifications', label: 'orgSettingsPage.nav.notifications', description: 'orgSettingsPage.nav.notificationsDescription', icon: Bell },
      { key: 'ticketing', hash: 'ticketing', label: 'orgSettingsPage.nav.ticketing', description: 'orgSettingsPage.nav.ticketingDescription', icon: Ticket },
    ],
  },
];

const ALL_TABS = TAB_GROUPS.flatMap(g => g.items);
const TAB_BY_KEY = Object.fromEntries(ALL_TABS.map(t => [t.key, t])) as Record<TabKey, (typeof ALL_TABS)[number]>;

function getTabFromHash(): TabKey | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash.replace('#', '');
  // Behind the tab stand a selection (`/<id>`) and the state of a list on it (`&<key>=…`).
  const key = hash.split(/[/&]/)[0] ?? '';
  // 'contracts' has no nav entry (see TAB_GROUPS above) so it's absent from
  // TAB_BY_KEY, but an old `#contracts` link must still resolve to the
  // redirect effect rather than silently falling through to the default tab.
  if (key === 'contracts') return 'contracts';
  return key in TAB_BY_KEY ? (key as TabKey) : null;
}

const NO_CARDS: ReadonlySet<string> = new Set();
/** Tabs that hand off to another page, see the redirect effect. */
const REDIRECT_TABS: ReadonlySet<TabKey> = new Set(['contacts', 'contracts', 'cloud-tenants']);

type SaveState = {
  // null until a real save happens this session — never fabricate a timestamp.
  lastSavedAt: string | null;
};

type OrgDetails = {
  id: string;
  name: string;
  slug: string;
  status: string;
  // Present on the archive-lifecycle shape the GET returns (see orgs.ts —
  // `loadArchivedOrg` / the `isArchiveLifecycleRow` branch); absent otherwise.
  // Since #4166 it also covers an org mid-archive-drain, so it is NOT the same
  // test as `status === 'archived'` — see `isArchiveLifecycleOrg`.
  archived?: boolean;
  /**
   * Execution plane W05 (#5716) — per-org consent for sandboxed AI analysis.
   * Absent on an older API response; `?? false` at the call site keeps the
   * opt-in default honest.
   */
  aiExternalProcessing?: boolean;
  purgeAt?: string | null;
  type?: string;
  maxDevices?: number;
  settings?: {
    // #9673: retired. Nothing reads the org-level blob; the Branding tab lives in portal_branding
    // (OrgBrandingEditor, /orgs/organizations/:id/portal-settings). Only the
    // legacy logo is still looked at, to offer it to the org, and the next
    // Branding save clears the whole category (handleBrandingSaved).
    branding?: { logoUrl?: string } & Record<string, unknown>;
    defaults?: {
      policyDefaults?: Record<string, string>;
      deviceGroup?: string;
      autoEnrollment?: {
        enabled: boolean;
        requireApproval: boolean;
      };
      agentUpdatePolicy?: string;
      maintenanceWindow?: string;
    };
    notifications?: {
      fromAddress?: string;
      replyTo?: string;
      useCustomSmtp?: boolean;
      smtpHost?: string;
      smtpPort?: string | number;
      smtpUsername?: string;
      smtpEncryption?: string;
      slackWebhookUrl?: string;
      slackChannel?: string;
      webhooks?: string[];
      preferences?: Record<string, Record<string, boolean>>;
    };
    security?: {
      minLength?: number;
      complexity?: string;
      expirationDays?: number;
      requireMfa?: boolean;
      allowedMethods?: { totp: boolean; sms: boolean };
      sessionTimeout?: number;
      maxSessions?: number;
      ipAllowlist?: string;
    };
    mtls?: {
      certLifetimeDays?: number;
      expiredCertPolicy?: 'auto_reissue' | 'quarantine';
    };
    logForwarding?: {
      enabled?: boolean;
      elasticsearchUrl?: string;
      elasticsearchApiKey?: string;
      elasticsearchUsername?: string;
      elasticsearchPassword?: string;
      indexPrefix?: string;
    };
    /** #6475 — org override of the interactive AI-approval timeout. Absent/`{}` = inherit. */
    aiApprovals?: AiApprovalSettings;
  };
  billingContact?: {
    name?: string;
    email?: string;
    phone?: string;
  };
  contractStart?: string;
  contractEnd?: string;
  createdAt: string;
  updatedAt?: string;
};

const formatTime = (date: Date) =>
  formatUserTime(date, { hour: 'numeric', minute: '2-digit' });

type OrgSettingsPageProps = {
  orgId?: string;
};

// Exported for unit-testing without mounting the full component.
export async function runOrgNameSave(
  orgId: string,
  name: string,
  deps: { onUnauthorized: () => void; successMessage?: string; errorFallback?: string }
): Promise<OrgDetails> {
  return runAction<OrgDetails>({
    request: () =>
      fetchWithAuth(`/orgs/organizations/${orgId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name })
      }),
    successMessage: deps.successMessage ?? i18n.t('settings:orgSettingsPage.toasts.nameSaved'),
    errorFallback: deps.errorFallback ?? i18n.t('settings:orgSettingsPage.errors.saveName'),
    onUnauthorized: deps.onUnauthorized
  });
}

export default function OrgSettingsPage({ orgId: propOrgId }: OrgSettingsPageProps) {
  usePageHistory();
  // What the routes behind the cards ask for. The cards with a check of their own
  // (model defaults, audit retention, remote access, billing …) are not listed.
  const opens = useOpensRecords();
  const mayChangeOrg = useMayChangeOrganization();
  const mayWriteOrg = useMayChange('organizations', 'write');
  const mayChangeAiPolicy = useMayChange('ai_agents', 'write');
  const mayChangeAgentRules = useMayChangeAgentRules();
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Seeded SSR-safe with the default tab; the hash is applied client-side in
  // the effect below to avoid a hydration mismatch (same pattern as
  // PartnerSettingsPage). Also tracks back/forward via hashchange.
  const [activeTab, setActiveTab] = useState<TabKey>('general');
  // Domains (W5) follows the ticket-config governance gate: partner or system
  // scope. 'unresolved' is "not known yet" on a cold load (#4013), never a denial.
  const jwt = useJwtClaims();
  const domainsAccess: 'unresolved' | 'allowed' | 'denied' =
    jwt.status === 'unresolved'
      ? 'unresolved'
      : jwt.claims.scope === 'partner' || jwt.claims.scope === 'system' ? 'allowed' : 'denied';

  const tabAccess = useOrgSettingsTabAccess(activeTab);

  // The cards of the open tab that hold unsaved edits, by name.
  const [dirtyCards, setDirtyCards] = useState<ReadonlySet<string>>(NO_CARDS);
  // Those of them that also say when they hold none any more, see handleDirty.
  const reportedCards = useRef(new Set<string>());
  const hasUnsavedChanges = dirtyCards.size > 0;
  const [saveState, setSaveState] = useState<SaveState>({
    lastSavedAt: null
  });

  const [orgDetails, setOrgDetails] = useState<OrgDetails | null>(null);
  usePageItemName(orgDetails?.name);
  const [locked, setLocked] = useState<string[]>([]);
  // Issue #2124: registered versions for the pin selectors + the partner's
  // effective pins (shown when the partner has set `defaults.agentVersionPins`).
  const [pinnableVersions, setPinnableVersions] = useState<PinnableVersions | null>(null);
  const [partnerPins, setPartnerPins] = useState<AgentVersionPinsValue | undefined>(undefined);
  // Issue #2776: the partner's enrollment-link lifetime cap, for the read-only
  // notice in the defaults editor. Partner-only — the org never edits it.
  const [partnerMaxEnrollmentTtl, setPartnerMaxEnrollmentTtl] = useState<number | undefined>(undefined);
  // What a blank link lifetime or number of devices comes to. Undefined: not known.
  const [inheritedEnrollment, setInheritedEnrollment] = useState<ResolvedEnrollmentDefaults | undefined>(undefined);
  // Issue #2752: the merged `defaults` category. OrgDefaultsEditor seeds its
  // partner-locked fields from this so a disabled control shows the value that is
  // actually in force.
  const [effectiveNotifications, setEffectiveNotifications] = useState<NonNullable<OrgDetails['settings']>['notifications']>(undefined);
  const [effectiveDefaults, setEffectiveDefaults] = useState<Record<string, unknown> | undefined>(undefined);
  const [effectiveSecurity, setEffectiveSecurity] = useState<Record<string, unknown> | undefined>(undefined);
  // Unset while it is being read; only an answer that was read makes it true.
  // A later read that fails keeps what is known.
  const [partnerSettingsRead, setPartnerSettingsRead] = useState<boolean>();
  const [effectiveEventLogs, setEffectiveEventLogs] = useState<Partial<LogForwardingData> | undefined>(undefined);
  // #6475: the resolved interactive AI-approval timeout (org override, else
  // partner default, else product default), for OrgAiApprovalTimeoutCard's
  // "Inherit (…)" label. Null while unresolved (not yet fetched, or an older
  // API build that doesn't send it) — the card hides the inherit value rather
  // than guessing at a source in that case.
  const [aiApprovalTimeout, setAiApprovalTimeout] = useState<ResolvedAiApprovalTimeout | null>(null);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('orgSettingsPage.errors.fetchDetails'));
  // The organization whose settings were refused.
  const [deniedOrgId, setDeniedOrgId] = useState<string | null>(null);
  const [copiedOrgId, setCopiedOrgId] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [typeDraft, setTypeDraft] = useState<string>('customer');
  const [savingType, setSavingType] = useState(false);

  // Archive-lifecycle orgs are read-only: the update route 404s any PATCH here
  // (an archived org is outside `accessibleOrgIds` and hits the
  // LIFECYCLE_FROZEN_ORG_STATUSES guard; an archive-DRAINING org — #4166 — is
  // outside `accessibleOrgIds` too and gets no lifecycle override), so writes
  // must be refused client-side rather than surfacing that 404 as a bespoke
  // error. The GET does NOT 404 for either — it returns the full row plus
  // `archived: true` — so this signal is always available once loaded, and it
  // has to be the FLAG rather than the status string: since #4166 the same GET
  // also answers for a draining org, which would otherwise render a fully
  // editable settings form whose every save could only fail.
  const isArchived = isArchiveLifecycleOrg(orgDetails);
  // Within that read-only set, an org whose agent uninstall is still running
  // has not actually been archived yet — say so rather than claiming it has.
  const isArchiveDraining = isArchived && orgDetails?.status === 'offboarding';

  // The name and type fields are kept by the page, so a tab switch leaves them
  // alone; only leaving the page loses them.
  const overviewDirty = !isArchived && orgDetails !== null
    && (nameDraft.trim() !== (orgDetails.name ?? '').trim() || typeDraft !== (orgDetails.type ?? 'customer'));
  // Above the redirect effect below: a confirmed switch to a redirecting tab
  // must have disarmed the guard before that effect navigates.
  useUnsavedGuard(hasUnsavedChanges || overviewDirty, t('partnerSettingsPage.unsavedConfirm'));

  // Editors hold their own draft state and unmount on tab switch, so switching
  // away from a dirty section genuinely discards the edits — never do that
  // silently. (Dirty state always belongs to the ACTIVE tab: onDirty only
  // fires from the mounted editor, and it is cleared here on a confirmed switch.)
  // The answer comes later, so `hash` keeps where the switch was going.
  const [leavingTo, setLeavingTo] = useState<{ tab: TabKey; hash: string } | null>(null);
  const enterTab = (tab: TabKey, hash = `#${tab}`): boolean => {
    if (tab === activeTab) return true;
    if (hasUnsavedChanges || (REDIRECT_TABS.has(tab) && overviewDirty)) {
      setLeavingTo({ tab, hash });
      return false;
    }
    setActiveTab(tab);
    return true;
  };
  const confirmLeavingTab = () => {
    if (!leavingTo) return;
    setLeavingTo(null);
    setDirtyCards(NO_CARDS);
    if (REDIRECT_TABS.has(leavingTo.tab)) {
      setNameDraft(orgDetails?.name ?? '');
      setTypeDraft(orgDetails?.type ?? 'customer');
    }
    setActiveTab(leavingTo.tab);
    if (window.location.hash !== leavingTo.hash) window.location.hash = leavingTo.hash;
  };
  const latest = useRef({ activeTab, enterTab });
  latest.current = { activeTab, enterTab };

  const switchTab = (tab: TabKey) => {
    if (enterTab(tab) && window.location.hash !== `#${tab}`) window.location.hash = tab;
  };

  useEffect(() => {
    const applyHash = () => {
      const tab = getTabFromHash();
      if (!tab || latest.current.enterTab(tab, window.location.hash)) return;
      replaceUrl(`${window.location.pathname}${window.location.search}#${latest.current.activeTab}`);
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  const { currentOrgId, organizations } = useOrgStore();
  const effectiveOrgId = propOrgId || currentOrgId;
  const shownOrgId = useRef(effectiveOrgId);
  shownOrgId.current = effectiveOrgId;

  // Two settings tabs moved onto the organization record: contracts to its
  // Contracts & Billing tab (#5075 W03) and contacts to its Contacts tab
  // (#5075 W02). Both nav entries stay (they remain discoverable destinations
  // from this page) but activating either hands off to the record rather than
  // rendering stale UI here. One effect covers BOTH activation paths for each —
  // a direct deep link (the mount/hashchange effect above sets `activeTab`) and
  // a nav click (`switchTab` sets it too) funnel through the same state.
  // `replace: true` on both: without it, Back returns to the dead settings tab,
  // whose effect immediately redirects forward again — a Back-button trap.
  useEffect(() => {
    if (!effectiveOrgId) return;
    if (activeTab === 'contracts') {
      void navigateTo(`/organizations/${effectiveOrgId}#billing`, { replace: true });
    } else if (activeTab === 'contacts') {
      void navigateTo(`/organizations/${effectiveOrgId}#contacts`, { replace: true });
    } else if (activeTab === 'cloud-tenants') {
      // The Integrations page configures the WORKSPACE org, so select this
      // org first or the connection would land on whichever customer the
      // header switcher happens to point at.
      const store = useOrgStore.getState();
      store.selectOrganization(effectiveOrgId);
      store.recordRecentOrg(effectiveOrgId);
      // Wait out an in-flight /auth/refresh before leaving (same guard
      // applyOrgSwitch uses, #950), so the Integrations cards don't fetch under
      // a stale session. applyOrgSwitch itself can't be used: its navigation is
      // a push, which would leave a Back-button trap onto this redirecting tab.
      void waitForPendingRefresh().then(() => navigateTo('/integrations#cloud-tenants', { replace: true }));
    }
  }, [activeTab, effectiveOrgId]);

  // `silent`: refresh after any save, so the page shows what is stored. Silent
  // skips the loading screen, so every card of the open tab stays mounted with
  // its drafts, and leaves the name/type drafts alone.
  const fetchOrgDetails = useCallback(async ({ silent = false, savedName }: { silent?: boolean; savedName?: string } = {}) => {
    if (!effectiveOrgId) {
      setLoading(false);
      return;
    }

    try {
      if (!silent) {
        setLoading(true);
        setDeniedOrgId(null);
      }
      setError(undefined);
      setPartnerSettingsRead(known => known || undefined);
      const response = await fetchWithAuth(`/orgs/organizations/${effectiveOrgId}`);
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        if (response.status === 403 && !silent) {
          if (shownOrgId.current === effectiveOrgId) setDeniedOrgId(effectiveOrgId);
          return;
        }
        throw new HttpError(response.status, response.statusText);
      }
      const data = (await response.json()) as OrgDetails;
      setOrgDetails(data);
      if (!silent) {
        setNameDraft(data.name ?? '');
        setTypeDraft(data.type ?? 'customer');
      } else if (savedName !== undefined) {
        // Show the name as the server stored it, unless it was edited again.
        setNameDraft(draft => (draft.trim() === savedName ? data.name ?? '' : draft));
      }

      // Fetch effective settings to determine partner-locked fields
      const effRes = await fetchWithAuth(`/orgs/organizations/${effectiveOrgId}/effective-settings`);
      if (effRes.ok) {
        const effData = await effRes.json();
        const lockedList: string[] = effData.locked || [];
        setLocked(lockedList);
        setEffectiveDefaults(effData.effective?.defaults);
        setEffectiveNotifications(effData.effective?.notifications);
        setEffectiveSecurity(effData.effective?.security);
        setEffectiveEventLogs(effData.effective?.eventLogs);
        setPartnerSettingsRead(true);
        setAiApprovalTimeout(effData.aiApprovalTimeout ?? null);
        // Issue #2124: pins are inherit-with-override, NOT enforced-locked (see the
        // assertNotLocked exemption in the org PATCH), so since #9762 they are
        // reported in `partnerDefaults`, never in `locked`. That entry is the
        // "partner has a pin" signal: only then is the merged effective value the
        // partner's (otherwise it is the org's own, which mergeCategory surfaces
        // when the partner hasn't pinned). The org selector is never disabled.
        const partnerDefaultsList: string[] = effData.partnerDefaults || [];
        setPartnerPins(
          partnerDefaultsList.includes('defaults.agentVersionPins')
            ? effData.effective?.defaults?.agentVersionPins
            : undefined,
        );
        // Same signal for the enrollment cap (#2776): `locked` is what tells us
        // the value came from the PARTNER. Without that check the merged value
        // could be the org's own stale cap, which the resolver ignores — showing
        // it as "your partner caps you at X" would be a lie.
        const effectiveCap = effData.effective?.defaults?.maxEnrollmentLinkTtlMinutes;
        setPartnerMaxEnrollmentTtl(
          lockedList.includes('defaults.maxEnrollmentLinkTtlMinutes') &&
            typeof effectiveCap === 'number'
            ? effectiveCap
            : undefined,
        );
        // `partnerDefaults` names the values that are the partner's; any other
        // merged value is this organization's own and is not inherited.
        const partnerEnrollment = Object.fromEntries(
          ['defaultEnrollmentTtlMinutes', 'defaultEnrollmentDeviceCount', 'maxEnrollmentLinkTtlMinutes']
            .filter((field) => partnerDefaultsList.includes(`defaults.${field}`) || lockedList.includes(`defaults.${field}`))
            .map((field) => [field, effData.effective?.defaults?.[field]]),
        );
        setInheritedEnrollment(resolveEnrollmentDefaults(partnerEnrollment, {}));
      } else {
        console.warn('[OrgSettingsPage] Failed to fetch effective settings:', effRes.status);
      }

      // Registered agent/watchdog versions for the pin selectors (#2124).
      // Isolated (own promise chain, not awaited in this try) so a network throw
      // or JSON-parse failure on this NON-critical picker feed can't blank the
      // whole settings page — it just leaves the dropdowns with "Latest promoted".
      fetchWithAuth('/agent-versions/pinnable')
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`))))
        .then((p: PinnableVersions) => setPinnableVersions(p))
        .catch((e) => {
          console.warn('[OrgSettingsPage] Failed to fetch pinnable versions:', e);
          setPinnableVersions(null);
        });
    } catch (err) {
      setError(err);
    } finally {
      // Refused, timed out or unreadable: whatever ended the read, it was not read.
      setPartnerSettingsRead(known => known ?? false);
      setLoading(false);
    }
  }, [effectiveOrgId, stableT]);

  useEffect(() => {
    fetchOrgDetails();
  }, [fetchOrgDetails]);

  // How often each card was edited, now and when its running save started: an
  // edit made while a save runs is not part of it, so the card stays unsaved.
  const editCounts = useRef(new Map<string, number>());
  const savingCounts = useRef(new Map<string, number>());
  const editCount = (card: string) => editCounts.current.get(card) ?? 0;
  const markSaving = useCallback((card: string) => {
    savingCounts.current.set(card, editCount(card));
  }, []);
  const markSaved = useCallback((card: string, savedEdits = savingCounts.current.get(card) ?? editCount(card)) => {
    if (!reportedCards.current.has(card) && savedEdits === editCount(card)) {
      setDirtyCards(prev => {
        const next = new Set(prev);
        next.delete(card);
        return next;
      });
    }
    setSaveState({ lastSavedAt: formatTime(new Date()) });
  }, []);

  // The shared save of every card that edits one section of the organization's
  // settings: only the changed fields go out (`null` removes one), one save
  // after the other, and the route merges them into what is stored.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const handleSaveSettings = useCallback(async (section: string, changes: object, savedEdits = editCount(section)) => {
    if (!effectiveOrgId) return false;
    if (isArchived) {
      setError(t('orgSettingsPage.archived.saveBlocked'));
      return false;
    }
    // The partner can lock a field after it was edited: nothing is left to send.
    if (Object.keys(changes).length === 0) {
      markSaved(section, savedEdits);
      return true;
    }

    try {
      const saving = saveQueue.current.then(() =>
        runAction<{ settings?: OrgDetails['settings'] }>({
          request: () =>
            fetchWithAuth(`/orgs/organizations/${effectiveOrgId}/settings/${section}`, {
              method: 'PATCH',
              body: JSON.stringify(changes)
            }),
          successMessage: section === 'branding' ? undefined : t('orgSettingsPage.toasts.settingsSaved'),
          errorFallback: t('orgSettingsPage.errors.saveSettings'),
          onUnauthorized: () => void navigateTo('/login', { replace: true })
        }));
      saveQueue.current = saving.catch(() => undefined);
      const stored = (await saving)?.settings;

      // Show the stored settings even if the refresh below fails.
      if (stored) setOrgDetails(prev => (prev?.id === effectiveOrgId ? { ...prev, settings: stored } : prev));
      await fetchOrgDetails({ silent: true });
      markSaved(section, savedEdits);
      return true;
    } catch (err) {
      // runAction already toasts non-401 ActionErrors; only surface unexpected errors.
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('orgSettingsPage.errors.saveSettings'));
      }
      return false;
    }
  }, [effectiveOrgId, isArchived, fetchOrgDetails, markSaved, t]);

  // #9673: the editor has already saved through portal-settings (an archived
  // org never gets that far: saveBlockedMessage). Clearing the retired blob is
  // the only org write left.
  const handleBrandingSaved = useCallback(async () => {
    const legacy = orgDetails?.settings?.branding;
    if (legacy && Object.keys(legacy).length > 0) {
      const cleared = Object.fromEntries(Object.keys(legacy).map(field => [field, null]));
      return handleSaveSettings('branding', cleared, savingCounts.current.get('branding'));
    }
    markSaved('branding');
    return true;
  }, [orgDetails, handleSaveSettings, markSaved]);

  const handleSaveName = useCallback(async () => {
    if (!effectiveOrgId) return;
    if (isArchived) {
      setError(t('orgSettingsPage.archived.saveBlocked'));
      return;
    }
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === orgDetails?.name) return;

    try {
      setSavingName(true);
      setError(undefined);
      await runOrgNameSave(effectiveOrgId, trimmed, {
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
        successMessage: t('orgSettingsPage.toasts.nameSaved'),
        errorFallback: t('orgSettingsPage.errors.saveName')
      });
      // Header org switcher reads the global store; refresh so it shows the new name (#8371).
      useOrgStore
        .getState()
        .fetchOrganizations()
        .catch((storeErr: unknown) => console.warn('[OrgSettingsPage] org store refresh failed after rename', storeErr));
      await fetchOrgDetails({ silent: true, savedName: trimmed });
    } catch (err) {
      // runAction already toasts non-401 ActionErrors; only surface unexpected errors.
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('orgSettingsPage.errors.saveName'));
      }
    } finally {
      setSavingName(false);
    }
  }, [effectiveOrgId, nameDraft, orgDetails, isArchived, fetchOrgDetails, t]);

  const handleSaveType = useCallback(async () => {
    if (!effectiveOrgId) return;
    if (isArchived) {
      setError(t('orgSettingsPage.archived.saveBlocked'));
      return;
    }
    if (typeDraft === (orgDetails?.type ?? 'customer')) return;

    try {
      setSavingType(true);
      setError(undefined);
      await runAction({
        request: () =>
          fetchWithAuth(`/orgs/organizations/${effectiveOrgId}`, {
            method: 'PATCH',
            body: JSON.stringify({ type: typeDraft })
          }),
        successMessage: t('orgSettingsPage.toasts.typeSaved'),
        errorFallback: t('orgSettingsPage.errors.saveType'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });

      await fetchOrgDetails({ silent: true });
    } catch (err) {
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('orgSettingsPage.errors.saveType'));
      }
    } finally {
      setSavingType(false);
    }
  }, [effectiveOrgId, typeDraft, orgDetails, isArchived, fetchOrgDetails, t]);

  // Fallback display data — prefer fetched orgDetails; when accessed via URL prop the org
  // might not be in the store's organizations array, so fall back to a minimal object.
  const displayOrg = orgDetails || organizations.find(org => org.id === effectiveOrgId) || { id: effectiveOrgId, name: t('common:labels.organization') } as OrgDetails;

  // No fabricated timestamps: the pill only appears once there is something
  // true to say — unsaved edits exist, or a save actually happened.
  const statusLabel = useMemo(() => {
    if (hasUnsavedChanges) return t('orgSettingsPage.saveStatus.unsaved');
    if (saveState.lastSavedAt) return t('orgSettingsPage.saveStatus.savedAt', { time: saveState.lastSavedAt });
    return null;
  }, [hasUnsavedChanges, saveState.lastSavedAt, t]);

  // `onDirty()` is an edit. `onDirty(true)` and `onDirty(false)` come from a card
  // that compares its form with what is stored (useReportDirty): it alone knows
  // when nothing is unsaved, also after a value was put back or a save.
  const handleDirty = (card: string) => (dirty?: boolean) => {
    if (dirty === false) {
      reportedCards.current.delete(card);
      setDirtyCards(prev => (prev.has(card) ? new Set([...prev].filter(name => name !== card)) : prev));
      return;
    }
    // Nothing can actually be saved on an archived org (see isArchived above),
    // so never let a child editor's edits show a false "unsaved changes" pill.
    if (isArchived) return;
    if (dirty === true) reportedCards.current.add(card);
    else editCounts.current.set(card, editCount(card) + 1);
    setDirtyCards(prev => (prev.has(card) ? prev : new Set(prev).add(card)));
  };

  // Loading state
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('orgSettingsPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (deniedOrgId !== null && deniedOrgId === effectiveOrgId) {
    const ofCustomer = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
    return <AccessDenied testId="org-settings-denied" message={ofCustomer ? t('orgSettingsPage.errors.providerOnly') : undefined} />;
  }

  // No organization selected
  if (!effectiveOrgId || !displayOrg) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 text-center dark:border-amber-800 dark:bg-amber-950">
        <Building2 className="mx-auto h-12 w-12 text-amber-500" />
        <h2 className="mt-4 text-lg font-semibold">{t('orgSettingsPage.noOrganization.title')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('orgSettingsPage.noOrganization.description')}
        </p>
      </div>
    );
  }

  // Full-page error only when there is nothing to show yet (initial load
  // failed). Later failures (e.g. a section save) render an inline banner
  // below instead — replacing the page here would destroy the user's form state.
  if (error && !orgDetails) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => void fetchOrgDetails()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('orgSettingsPage.actions.tryAgain')}
        </button>
      </div>
    );
  }

  const renderContent = () => {
    switch (activeTab) {
      case 'branding':
        return (
          <OrgBrandingEditor
            allowed={mayChangeOrg}
            organizationName={displayOrg.name}
            orgId={effectiveOrgId}
            legacyLogoUrl={orgDetails?.settings?.branding?.logoUrl}
            onDirty={handleDirty('branding')}
            onSaving={() => markSaving('branding')}
            onSave={handleBrandingSaved}
            saveBlockedMessage={isArchived ? t('orgSettingsPage.archived.saveBlocked') : undefined}
            locked={locked}
          />
        );
      case 'domains':
        if (domainsAccess === 'unresolved') {
          return <p className="text-sm text-muted-foreground" data-testid="org-domains-pending">{t('orgDomains.checkingAccess')}</p>;
        }
        if (domainsAccess === 'denied') {
          return <p className="text-sm text-muted-foreground" data-testid="org-domains-partner-only">{t('orgDomains.partnerOnly')}</p>;
        }
        return effectiveOrgId ? <OrgDomainsTab key={effectiveOrgId} orgId={effectiveOrgId} /> : null;
      case 'portal':
        return effectiveOrgId ? (
          <>
            <OrgPortalSettingsEditor
              orgId={effectiveOrgId}
              onDirty={handleDirty('portal')}
              onSaving={() => markSaving('portal')}
              onSave={() => markSaved('portal')}
            />
            {/* Sign-in & registration (portal registration W3): the org override of the
                portal access policy, above the portal users list (spec §4). */}
            <OrgSignInRegistrationCard
              orgId={effectiveOrgId}
              onDirty={handleDirty('sign-in')}
              onSaving={() => markSaving('sign-in')}
              onSave={() => markSaved('sign-in')}
            />
            <OrgPortalUsersEditor orgId={effectiveOrgId} onDirty={handleDirty('portal-users')} />
          </>
        ) : null;
      case 'notifications':
        return (
          <PermissionFieldset allowed={mayChangeOrg}>
            <OrgNotificationSettings
              notifications={orgDetails?.settings?.notifications}
              onDirty={handleDirty('notifications')}
              onSave={(changes) => handleSaveSettings('notifications', changes)}
              locked={locked}
              effective={effectiveNotifications}
            />
          </PermissionFieldset>
        );
      case 'security':
        return (
          <>
            <OrgSecuritySettings
              orgId={effectiveOrgId}
              security={orgDetails?.settings?.security}
              mtls={orgDetails?.settings?.mtls}
              onDirty={handleDirty('security')}
              onSave={(changes) => handleSaveSettings('security', changes)}
              onMtlsDirty={handleDirty('mtls')}
              onMtlsSaving={() => markSaving('mtls')}
              onMtlsSaved={() => {
                markSaved('mtls');
                void fetchOrgDetails({ silent: true });
              }}
              locked={locked}
              effective={effectiveSecurity}
            />
            {/* Execution plane W05 (#5716, spec §8, §11). Lives under Security
                rather than a tab of its own: it is a consent decision about
                where this customer's data may be processed, not an AI feature
                setting. Saves itself through runAction — deliberately NOT part
                of the surrounding form's dirty/save cycle, so consent is never
                flipped as a side effect of saving an unrelated field. */}
            <div className="mt-4">
              <PermissionFieldset allowed={mayChangeOrg}>
                <OrgAiProcessingToggle
                  orgId={effectiveOrgId}
                  value={orgDetails?.aiExternalProcessing ?? false}
                  onSaved={() => void fetchOrgDetails({ silent: true })}
                />
              </PermissionFieldset>
            </div>
            {/* Caller verification (#6354): tighten-only override of the
                partner baseline; self-saving, hidden unless the flag is on. */}
            <div className="mt-4">
              <CallerVerificationPolicyForm
                owner={{ ownerScope: 'organization', orgId: effectiveOrgId }}
                onDirty={handleDirty('caller-verification')}
                readOnly={!mayWriteOrg}
              />
            </div>
          </>
        );
      case 'approval-security':
        return <OrgApprovalSecurityTab canOpenPartnerSettings={domainsAccess === 'allowed'} />;
      case 'ai':
        // Most of these cards save themselves. Their onDirty also says when a
        // card is clean again, so none can strand the page as unsaved (#3432).
        return (
          <>
            {/* AI model registry W04 (#7602): org override of the partner's per-feature model defaults (tighten-only). */}
            <OrgModelDefaultsCard orgId={effectiveOrgId} onDirty={handleDirty('ai-models')} />
            <PermissionFieldset allowed={mayWriteOrg}>
              <OrgAiBudgetSettings orgId={effectiveOrgId} onDirty={handleDirty('ai-budget')} />
            </PermissionFieldset>
            {/* Approval mode: stored with the budget fields (PUT /ai/budget)
                but not a budget, so it renders as its own card ahead of the
                approval timeout. */}
            <PermissionFieldset allowed={mayWriteOrg}>
              <OrgAiBudgetSettings orgId={effectiveOrgId} section="approvals" onDirty={handleDirty('ai-approval-mode')} />
            </PermissionFieldset>
            {/* #6475 — a separate card, not folded into OrgAiBudgetSettings:
                that one saves through PUT /ai/budget with different
                semantics (its own lock model). This goes through the page's
                section save instead. */}
            <PermissionFieldset allowed={mayChangeOrg}>
              <OrgAiApprovalTimeoutCard
                initialData={orgDetails?.settings?.aiApprovals}
                effective={aiApprovalTimeout}
                onSave={(changes) => void handleSaveSettings('aiApprovals', changes)}
                onDirty={handleDirty('aiApprovals')}
              />
            </PermissionFieldset>
            {/* A choice saves at once, so there is no unsaved state. Home for the org-level ML override; the
                partner default lives on Partner settings → AI Features. */}
            <PermissionFieldset allowed={mayChangeOrg}>
              <OrgMlFeaturesCard
                orgId={effectiveOrgId}
                settings={(orgDetails?.settings ?? {}) as Record<string, unknown>}
                onSave={(changes) => handleSaveSettings('ml', changes)}
              />
            </PermissionFieldset>
            <PermissionFieldset allowed={mayChangeAiPolicy}>
              <OrgAiDataPolicyCard orgId={effectiveOrgId} onDirty={handleDirty('ai-data-policy')} />
            </PermissionFieldset>
          </>
        );
      case 'event-logs':
        return (
          <OrgEventLogSettings
            allowed={mayChangeAgentRules}
            orgId={effectiveOrgId}
            onDirty={handleDirty('event-logs')}
            onSaving={() => markSaving('event-logs')}
            onSaved={() => {
              markSaved('event-logs');
              void fetchOrgDetails({ silent: true });
            }}
            locked={locked}
            effective={effectiveEventLogs}
            partnerUnread={!partnerSettingsRead}
            partnerLoading={partnerSettingsRead === undefined}
            onRetryPartner={() => void fetchOrgDetails({ silent: true })}
            canOpenPartnerSettings={domainsAccess === 'allowed'}
          />
        );
      case 'audit-retention':
        return effectiveOrgId ? (
          <OrgAuditRetentionSettings
            orgId={effectiveOrgId}
            onDirty={handleDirty('audit-retention')}
            onSaving={() => markSaving('audit-retention')}
            onSave={() => markSaved('audit-retention')}
          />
        ) : null;
      case 'remote-access':
        // No onDirty: every control on this tab persists immediately through
        // its own request, so the tab never holds unsaved draft state.
        return effectiveOrgId ? (
          <OrgRemoteAccessSettings orgId={effectiveOrgId} />
        ) : null;
      case 'ticketing':
        return effectiveOrgId ? (
          <OrgTicketSettingsEditor
            orgId={effectiveOrgId}
            onDirty={handleDirty('ticketing')}
            onSaving={() => markSaving('ticketing')}
            onSave={() => markSaved('ticketing')}
          />
        ) : null;
      case 'contacts':
        // Redirected to the organization record's Contacts tab by the effect
        // above — this case never actually renders ContactsCard here anymore.
        return null;
      case 'contracts':
        // Redirected to the organization record's Contracts & Billing tab by
        // the effect above; render nothing while that navigation happens.
        return null;
      case 'billing':
        return effectiveOrgId ? (
          <div data-testid="org-tab-billing">
            <OrgBillingSettings orgId={effectiveOrgId} onDirty={handleDirty('billing')} />
          </div>
        ) : null;
      case 'pax8':
        return effectiveOrgId ? (
          <div data-testid="org-tab-pax8">
            <Pax8OrgTab orgId={effectiveOrgId} />
          </div>
        ) : null;
      case 'extensions':
        return effectiveOrgId ? (
          <div data-testid="org-tab-extensions">
            <ExtensionSlotHost
              slot="organization.settings.sections"
              contractVersion={1}
              context={{ contractVersion: 1, organizationId: effectiveOrgId }}
            />
          </div>
        ) : null;
      case 'general':
      default:
        return (
          <div className="space-y-6">
            <section className={`rounded-lg border bg-card p-6 shadow-xs ${lockedFields(mayChangeOrg)}`}>
              <div className="space-y-2">
                <h2 className="text-lg font-semibold">{t('orgSettingsPage.overview.title')}</h2>
                <p className="text-sm text-muted-foreground">
                  {t('orgSettingsPage.overview.description')}
                </p>
              </div>
              <dl className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-4 text-sm sm:grid-cols-2">
                <div className="rounded-md border bg-muted/40 p-4">
                  <dt className="text-xs uppercase text-muted-foreground">{t('orgSettingsPage.overview.organizationName')}</dt>
                  <dd className="mt-2 flex items-center gap-2">
                    <input
                      type="text"
                      data-testid="org-name-input"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          // handleSaveName guards empty/unchanged internally.
                          void handleSaveName();
                        }
                      }}
                      disabled={isArchived || !mayChangeOrg}
                      className="min-w-0 flex-1 rounded-md border bg-background px-3 py-1.5 text-base font-semibold focus:outline-hidden focus:ring-2 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                      placeholder={t('orgSettingsPage.overview.organizationName')}
                      aria-label={t('orgSettingsPage.overview.organizationName')}
                    />
                    <button
                      type="button"
                      data-testid="org-name-save"
                      onClick={() => void handleSaveName()}
                      disabled={isArchived || !mayChangeOrg || savingName || !nameDraft.trim() || nameDraft.trim() === orgDetails?.name}
                      className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {savingName ? t('common:states.saving') : t('orgSettingsPage.actions.save')}
                    </button>
                  </dd>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {orgDetails?.slug || displayOrg.id}
                  </p>
                </div>
                <div className="rounded-md border bg-muted/40 p-4">
                  <dt className="text-xs uppercase text-muted-foreground">{t('common:labels.status')}</dt>
                  <dd className="mt-2 text-base font-semibold">
                    {displayOrg.status in statusLabelKeys
                      ? t(/* i18n-dynamic */ statusLabelKeys[displayOrg.status as keyof typeof statusLabelKeys])
                      : displayOrg.status}
                  </dd>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('orgSettingsPage.overview.created', { date: formatDate(displayOrg.createdAt) })}
                  </p>
                </div>
                <div className="rounded-md border bg-muted/40 p-4">
                  <dt className="text-xs uppercase text-muted-foreground">{t('common:labels.type')}</dt>
                  <dd className="mt-2 flex items-center gap-2">
                    <select
                      data-testid="org-type-select"
                      value={typeDraft}
                      onChange={(e) => setTypeDraft(e.target.value)}
                      disabled={isArchived || !mayChangeOrg}
                      className="min-w-0 flex-1 rounded-md border bg-background px-3 py-1.5 text-base font-semibold focus:outline-hidden focus:ring-2 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                      aria-label={t('orgSettingsPage.overview.organizationType')}
                    >
                      <option value="customer">{t('orgSettingsPage.overview.types.customer')}</option>
                      <option value="internal">{t('orgSettingsPage.overview.types.internal')}</option>
                    </select>
                    <button
                      type="button"
                      data-testid="org-type-save"
                      onClick={() => void handleSaveType()}
                      disabled={isArchived || !mayChangeOrg || savingType || typeDraft === (orgDetails?.type ?? 'customer')}
                      className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {savingType ? t('common:states.saving') : t('orgSettingsPage.actions.save')}
                    </button>
                  </dd>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {orgDetails?.maxDevices
                      ? t('orgSettingsPage.overview.maxDevices', { count: orgDetails.maxDevices })
                      : t('orgSettingsPage.overview.unlimitedDevices')}
                  </p>
                </div>
                <div className="rounded-md border bg-muted/40 p-4" data-testid="org-contract-dates">
                  <dt className="text-xs uppercase text-muted-foreground">{t('orgSettingsPage.overview.contract')}</dt>
                  <dd className="mt-2 text-base font-semibold">
                    {orgDetails?.contractEnd
                      ? formatDate(orgDetails.contractEnd)
                      : orgDetails?.contractStart
                        ? t('orgSettingsPage.overview.noEndDate')
                        : t('orgSettingsPage.overview.noContractDates')}
                  </dd>
                  {orgDetails?.contractStart && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t('orgSettingsPage.overview.started', { date: formatDate(orgDetails.contractStart) })}
                    </p>
                  )}
                  <a href={`/organizations/${displayOrg.id}#billing`} className="mt-1 inline-block text-xs text-primary hover:underline">
                    {t('orgSettingsPage.overview.openContracts')}
                  </a>
                </div>
                <div className="rounded-md border bg-muted/40 p-4 sm:col-span-2">
                  <dt className="text-xs uppercase text-muted-foreground">{t('orgSettingsPage.overview.organizationId')}</dt>
                  <dd className="mt-2 flex items-center gap-2">
                    <code className="rounded bg-muted px-2 py-1 font-mono text-sm">{displayOrg.id}</code>
                    <button
                      type="button"
                      className="inline-flex items-center rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                      title={t('orgSettingsPage.overview.copyOrganizationId')}
                      aria-label={t('orgSettingsPage.overview.copyOrganizationId')}
                      onClick={() => {
                        navigator.clipboard.writeText(displayOrg.id);
                        setCopiedOrgId(true);
                        setTimeout(() => setCopiedOrgId(false), 2000);
                      }}
                    >
                      {copiedOrgId ? <Check className="h-4 w-4 text-green-500" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </dd>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('orgSettingsPage.overview.organizationIdHelp')}
                  </p>
                </div>
              </dl>
            </section>
            <PermissionFieldset allowed={mayChangeOrg} note={false}>
              <OrgDefaultsEditor
                organizationName={displayOrg.name}
                organizationId={effectiveOrgId ?? undefined}
                defaults={orgDetails?.settings?.defaults}
                onDirty={handleDirty('defaults')}
                onSave={(changes) => handleSaveSettings('defaults', changes)}
                pinnableVersions={pinnableVersions}
                partnerPins={partnerPins}
                locked={locked}
                partnerMaxEnrollmentTtlMinutes={partnerMaxEnrollmentTtl}
                inheritedEnrollment={inheritedEnrollment}
                effectiveDefaults={effectiveDefaults}
              />
            </PermissionFieldset>
          </div>
        );
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {propOrgId && (
        <>
          <nav className="mb-1 flex items-center gap-1 text-xs text-muted-foreground">
            <a href="/settings" className="hover:text-foreground">{t('orgSettingsPage.breadcrumbs.settings')}</a>
            <span>/</span>
            <a href="/organizations" className="hover:text-foreground">{t('orgSettingsPage.breadcrumbs.organizations')}</a>
            <span>/</span>
            <EntityLink kind="org" id={opens.org ? displayOrg.id : ''} name={displayOrg.name} className="text-xs" />
          </nav>
          <a href="/organizations" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" />
            {t('orgSettingsPage.backToOrganizations')}
          </a>
        </>
      )}
      <PageHeader
        testId="org-settings-header"
        title={t('orgSettingsPage.title')}
        description={t('orgSettingsPage.description', { organization: displayOrg.name })}
        actions={statusLabel && (
          <div className="flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm">
            {hasUnsavedChanges ? (
              <AlertTriangle className="h-4 w-4 text-amber-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            )}
            <span className="text-xs font-medium">{statusLabel}</span>
          </div>
        )}
      />

      {isArchived && (
        <div
          data-testid="org-archived-banner"
          className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <div>
            <p className="text-sm font-medium">
              {/* Four LITERAL t() keys rather than one interpolated key name.
                  keyUsage.test.ts can only verify keys it can read statically,
                  and the i18n-dynamic escape hatch would opt these out of that
                  check entirely. */}
              {isArchiveDraining
                ? orgDetails?.purgeAt
                  ? t('orgSettingsPage.archived.drainBannerWithDate', { date: formatDate(orgDetails.purgeAt) })
                  : t('orgSettingsPage.archived.drainBanner')
                : orgDetails?.purgeAt
                  ? t('orgSettingsPage.archived.bannerWithDate', { date: formatDate(orgDetails.purgeAt) })
                  : t('orgSettingsPage.archived.banner')}
            </p>
            <a
              href="/organizations#filter=archived"
              data-testid="org-archived-restore-link"
              className="mt-2 inline-block text-xs font-medium underline hover:no-underline"
            >
              {t('orgSettingsPage.archived.restoreLink')}
            </a>
          </div>
        </div>
      )}

      {hasUnsavedChanges ? (
        <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900">
          <AlertTriangle className="mt-0.5 h-5 w-5" />
          <div>
            <p className="text-sm font-medium">
              {t('orgSettingsPage.unsaved.title', { section: t(/* i18n-dynamic */ TAB_BY_KEY[activeTab].label) })}
            </p>
            <p className="text-xs text-amber-800">
              {t('orgSettingsPage.unsaved.description')}
            </p>
          </div>
        </div>
      ) : null}

      {error && orgDetails && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-destructive">
          <p className="text-sm">{error}</p>
        </div>
      )}

      {tabAccess.readOnly && <div data-testid="org-settings-read-only"><ReadOnlyNote allowed={false} className="" /></div>}

      <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
        <SettingsSectionNav
          groups={TAB_GROUPS.map(group => ({
            label: t(/* i18n-dynamic */ group.label),
            items: group.items.filter(item => !tabAccess.hides(item.key) && (item.key !== 'domains' || domainsAccess === 'allowed')).map(item => ({
              ...item,
              href: item.key === 'contacts' ? `/organizations/${effectiveOrgId}#contacts` : undefined,
              label: t(/* i18n-dynamic */ item.label),
              description: t(/* i18n-dynamic */ item.description),
              dirty: hasUnsavedChanges && item.key === activeTab,
            })),
          }))}
          activeKey={activeTab}
          onNavigate={key => switchTab(key as TabKey)}
          selectId="org-settings-section"
          testIdPrefix="org-settings"
        />

        <div className="min-w-0 space-y-6" data-testid="org-settings-content">
          <ReadOnlySaidAbove.Provider value={tabAccess.readOnly}>{tabAccess.instead ?? renderContent()}</ReadOnlySaidAbove.Provider>
        </div>
      </div>
      <ConfirmDialog
        open={leavingTo !== null}
        onClose={() => setLeavingTo(null)}
        onConfirm={confirmLeavingTab}
        variant="warning"
        title={t('discardChanges.title')}
        message={t('orgSettingsPage.confirmDiscard')}
        confirmLabel={t('discardChanges.confirm')}
        confirmTestId="org-settings-leave-tab-confirm"
        dialogTestId="org-settings-leave-tab-dialog"
      />
    </div>
  );
}
