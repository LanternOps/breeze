import { useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import AccessDenied from '../shared/AccessDenied';
import { OverflowTabs, overflowPanelId, overflowTabId, type OverflowTab } from '../shared/OverflowTabs';
import TicketCategoriesPage from './TicketCategoriesPage';
import TicketStatusesTab from './TicketStatusesTab';
import TicketPrioritiesTab from './TicketPrioritiesTab';
import InboundEmailCard from './InboundEmailCard';
import AiReplyDisclosureCard from './AiReplyDisclosureCard';
import M365MailboxCard from './M365MailboxCard';
import GmailMailboxCard from './GmailMailboxCard';
import ImapMailboxCard from './ImapMailboxCard';
import CannedResponsesCard from './CannedResponsesCard';
import TicketFormsCard from './TicketFormsCard';
import TicketChecklistTemplatesPage from './TicketChecklistTemplatesPage';
import TicketRoutingTab from './TicketRoutingTab';
import TimeTrackingSettingsCard from './TimeTrackingSettingsCard';
import { useJwtClaims } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { useHashState } from '../../lib/useHashState';
import { useAuthStore } from '../../stores/auth';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';

export const TICKETING_HUB_TABS = [
  'statuses', 'priorities', 'categories', 'routing', 'forms', 'email', 'templates', 'timeTracking',
] as const;
export type TicketingHubTab = (typeof TICKETING_HUB_TABS)[number];

// Tabs that require partner scope server-side (Forms/Email/Time capture all
// touch partner-wide config or PATCH /orgs/partners/me). BASE_TABS render for
// any scope.
//
// `templates` is NOT here: TicketChecklistTemplatesPage is a dual-ownership
// (org XOR partner) surface that does its own scope gating internally — an
// org-scoped user creates org-owned checklist templates and never sees the
// owner selector. Gating the whole tab on partner scope regressed that (an
// org-scoped user lost checklist-template management entirely). Only the
// CannedResponsesCard half of this tab's panel is partner-only.
//
// `routing` is NOT here either, for the same reason: ticket routing rules are
// dual-ownership (an org owns its rules, the partner owns partner-wide ones).
// TicketRoutingTab gates internally — the owner selector, the org-links picker
// and the inbound fallback-assignee editor render only for partner scope.
const PARTNER_ONLY_TABS: Array<{ id: TicketingHubTab; labelKey: string }> = [
  { id: 'forms', labelKey: 'ticketingSettingsTabs.intakeForms' },
  { id: 'email', labelKey: 'ticketingSettingsTabs.email' },
  { id: 'timeTracking', labelKey: 'ticketingSettingsTabs.timeCapture' },
];
const PARTNER_ONLY_TAB_IDS: readonly TicketingHubTab[] = PARTNER_ONLY_TABS.map((tab) => tab.id);

// One set for all organizations of the partner: the server refuses these, reading
// included, to a partner user who is limited to some organizations.
const PARTNER_WIDE_TAB_IDS: readonly TicketingHubTab[] = ['statuses', 'priorities', 'categories'];

const BASE_TABS: Array<{ id: TicketingHubTab; labelKey: string }> = [
  { id: 'statuses', labelKey: 'ticketingSettingsTabs.statuses' },
  { id: 'priorities', labelKey: 'ticketingSettingsTabs.prioritiesSLAs' },
  { id: 'categories', labelKey: 'ticketingSettingsTabs.categories' },
  { id: 'routing', labelKey: 'ticketingSettingsTabs.routing' },
  { id: 'templates', labelKey: 'ticketingSettingsTabs.templates' },
];

const TAB_PREFIX = 'ticketing-tab-';

function tabFromHash(hash: string): TicketingHubTab | undefined {
  const head = hash.split('/')[0] as TicketingHubTab;
  return (TICKETING_HUB_TABS as readonly string[]).includes(head) ? head : undefined;
}

/**
 * `/settings/ticketing` — single-level hash tabs, symmetrical with
 * PartnerBillingSettingsPage. Was embedded two-hash-levels deep in the Partner
 * hub (`#ticketing` then `#tab=`); the Partner hub's Ticketing tab is now a
 * link out to this page (see PartnerSettingsPage.tsx). All child components
 * are unchanged imports — only this shell's tab set and hash ownership
 * changed (M0).
 *
 * THREE states, not two (#4013): access tokens are never persisted, so on a
 * cold load every user briefly decodes as `scope: null`. `'unresolved'` means
 * "not known yet", never "denied" — see the pending placeholder below.
 */
export default function TicketingSettingsTabs() {
  usePageHistory();
  const { t } = useTranslation('settings');
  const { permissions, can } = usePermissions();
  const canReadMailbox = can('ticket_mailbox', 'read');
  // Both reads of Time capture ask for it.
  const canReadOrgs = can('organizations', 'read');

  // Renamed from `canManageInbound` (M8): the name predates this tab covering
  // Forms/Email/Templates/Time capture. Local derived const only.
  const jwt = useJwtClaims();
  const inboundAccess: 'unresolved' | 'allowed' | 'denied' =
    jwt.status === 'unresolved' ? 'unresolved' : jwt.claims.scope === 'partner' ? 'allowed' : 'denied';
  const canManagePartnerTicketing = inboundAccess === 'allowed';
  const limitedPartnerUser = useAuthStore((s) => s.user?.canManagePartnerWide) === false && canManagePartnerTicketing;

  // A `?ticketMailbox=` query param on mount (M365 OAuth consent return) seeds
  // the Email tab even before scope resolves — the replacement for the old
  // parent-owned `initialTab` prop mechanism (see mailboxConnect.ts, which now
  // redirects straight here instead of to the Partner hub's embedded group).
  const [deepLinkMailbox] = useState(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('ticketMailbox')
  );
  // The hash is `<tab>` or `<tab>/<detail>` (e.g. `priorities/<calendarId>`, the selected
  // business-hours calendar) — only the head segment picks the tab.
  const defaultTab: TicketingHubTab = deepLinkMailbox ? 'email' : 'statuses';
  const [hashTab, setActiveTab] = useHashState<TicketingHubTab>(defaultTab, tabFromHash);
  const offered = (tab: TicketingHubTab) =>
    limitedPartnerUser && PARTNER_WIDE_TAB_IDS.includes(tab) ? 'routing' : tab;
  const activeTab = offered(hashTab);
  // An open routing rule is a view of its own: Back from it would drop its text.
  const viewOf = (hash: string) => {
    const tab = offered(tabFromHash(hash) ?? defaultTab);
    return tab === 'routing' && hash.startsWith('routing/') ? hash : tab;
  };
  const [hash] = useHashState('', (raw) => raw);
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: viewOf(hash), viewOf });

  const TABS: OverflowTab[] = [
    ...BASE_TABS.filter(({ id }) => offered(id) === id),
    ...(canManagePartnerTicketing ? PARTNER_ONLY_TABS.filter(({ id }) => id !== 'timeTracking' || canReadOrgs) : []),
  ].map(({ id, labelKey }) => ({ id, label: t(/* i18n-dynamic */ labelKey), icon: null }));

  // Opened by a link, a tab that this person is not offered has no name to take from the strip.
  const hiddenTab = TABS.some(({ id }) => id === activeTab) ? undefined : PARTNER_ONLY_TABS.find(({ id }) => id === activeTab);

  const switchTab = (tab: TicketingHubTab) => {
    const show = () => {
      window.location.hash = tab;
      setActiveTab(tab);
    };
    if (tab === activeTab) show();
    else leaveView(show);
  };

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <div data-testid="ticketing-settings-tabs">
        <OverflowTabs
          tabs={TABS}
          activeTab={activeTab}
          onTabChange={(id) => switchTab(id as TicketingHubTab)}
          testIdPrefix={TAB_PREFIX}
        />
      </div>

      <div
        role="tabpanel"
        id={overflowPanelId(activeTab, TAB_PREFIX)}
        aria-labelledby={hiddenTab ? undefined : overflowTabId(activeTab, TAB_PREFIX)}
        aria-label={hiddenTab && t(/* i18n-dynamic */ hiddenTab.labelKey)}
        tabIndex={-1}
      >
      {((inboundAccess === 'unresolved' && PARTNER_ONLY_TAB_IDS.includes(activeTab))
        || (activeTab === 'timeTracking' && canManagePartnerTicketing && permissions === undefined)) && (
        <div data-testid="ticketing-tab-panel-pending" className="text-sm text-muted-foreground">
          {t('ticketingSettingsTabs.checkingAccess')}
        </div>
      )}

      {activeTab === 'statuses' && (
        <div data-testid="ticketing-tab-panel-statuses"><TicketStatusesTab /></div>
      )}
      {activeTab === 'priorities' && (
        <div data-testid="ticketing-tab-panel-priorities"><TicketPrioritiesTab /></div>
      )}
      {activeTab === 'categories' && <TicketCategoriesPage />}
      {activeTab === 'routing' && (
        <div data-testid="ticketing-tab-panel-routing"><TicketRoutingTab /></div>
      )}
      {activeTab === 'forms' && canManagePartnerTicketing && (
        <div data-testid="ticketing-tab-panel-forms"><TicketFormsCard /></div>
      )}
      {activeTab === 'email' && canManagePartnerTicketing && (
        <div data-testid="ticketing-tab-panel-email" className="space-y-6">
          <AiReplyDisclosureCard />
          <InboundEmailCard />
          {canReadMailbox ? <M365MailboxCard /> : null}
          {canReadMailbox ? <GmailMailboxCard /> : null}
          {canReadMailbox ? <ImapMailboxCard /> : null}
        </div>
      )}
      {activeTab === 'templates' && (
        <div data-testid="ticketing-tab-panel-templates" className="space-y-6">
          {canManagePartnerTicketing && !limitedPartnerUser && <CannedResponsesCard />}
          <TicketChecklistTemplatesPage />
        </div>
      )}
      {activeTab === 'timeTracking' && canManagePartnerTicketing && permissions !== undefined && !canReadOrgs && <AccessDenied />}
      {activeTab === 'timeTracking' && canManagePartnerTicketing && canReadOrgs && (
        <div data-testid="ticketing-tab-panel-timeTracking"><TimeTrackingSettingsCard /></div>
      )}
      </div>
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}
