import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the cards of the settings pages offer a person whose role may not use
 * the route behind a button. Each one is drawn with and without the grant.
 */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: 'partner', orgId: null as string | null, partnerId: 'p-1' as string | null }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }], fetchOrganizations: () => Promise.resolve(), setServiceManagementMode: () => {} }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));

import { useAuthStore } from '../../stores/auth';
import OrgBillingSettings from '../billing/OrgBillingSettings';
import PaymentsSettingsTab from '../billing/PaymentsSettingsTab';
import AiReplyDisclosureCard from './AiReplyDisclosureCard';
import BusinessHoursCard from './BusinessHoursCard';
import CannedResponsesCard from './CannedResponsesCard';
import CatalogDefaultsCard from './CatalogDefaultsCard';
import EmailTemplateEditor from './EmailTemplateEditor';
import InboundEmailCard from './InboundEmailCard';
import KnownGuestsSettings from './KnownGuestsSettings';
import OrgPortalSettingsEditor from './OrgPortalSettingsEditor';
import OrgSecuritySettings from './OrgSecuritySettings';
import OrgSettingsPage from './OrgSettingsPage';
import OrgTicketSettingsEditor from './OrgTicketSettingsEditor';
import PartnerMlFeaturesCard from './PartnerMlFeaturesCard';
import PartnerModulesCard from './PartnerModulesCard';
import PartnerSendingDomainTab from './PartnerSendingDomainTab';
import SsoProvidersPage from './SsoProvidersPage';
import TicketCategoriesPage from './TicketCategoriesPage';
import TicketFormsCard from './TicketFormsCard';
import TicketPrioritiesTab from './TicketPrioritiesTab';
import TicketStatusesTab from './TicketStatusesTab';
import TimeTrackingSettingsCard from './TimeTrackingSettingsCard';

const signIn = (grants: string[], canManagePartnerWide = true) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/settings/partner');
  answers = [];
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

/** Draws it for a reader, then for somebody with the grant. */
const forBoth = async (draw: () => void, grant: string, check: (mayChange: boolean) => Promise<void> | void) => {
  for (const mayChange of [false, true]) {
    cleanup();
    signIn(mayChange ? ['organizations:read', grant] : ['organizations:read']);
    draw();
    await check(mayChange);
  }
};
const expectUsable = (testId: string, usable: boolean) => {
  const el = screen.getByTestId(testId);
  if (usable) expect(el).toBeEnabled(); else expect(el).toBeDisabled();
};

describe('organization settings without the right to change them', () => {
  it('portal: reads the switches, and the preview still works', async () => {
    answers = [['portal-settings', { data: { enableTickets: true } }], ['portal-users', { data: [] }], ['portal-preview', { data: {} }]];
    await forBoth(() => render(<OrgPortalSettingsEditor orgId="org-1" onDirty={vi.fn()} onSave={vi.fn()} />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('org-portal-settings');
      expectUsable('org-portal-support-email', mayChange);
      expectUsable('org-portal-enable-all-visibility', mayChange);
      fireEvent.change(screen.getByTestId('org-portal-support-email'), { target: { value: 'help@example.com' } });
      if (!mayChange) expectUsable('org-portal-save', false);
      expect(screen.queryAllByTestId('settings-read-only')).toHaveLength(mayChange ? 0 : 1);
    });
  });

  it('ticketing: Save and the fields need organizations:write, Retry does not', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => url.includes('/business-calendars')
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify({ data: {}, settings: {} }), { status: 200 }));
    await forBoth(() => render(<OrgTicketSettingsEditor orgId="org-1" onDirty={vi.fn()} onSave={vi.fn()} />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('org-ticket-settings');
      expectUsable('org-ticket-save', mayChange);
      expectUsable('org-ticket-sla-urgent-response', mayChange);
      const failed = await screen.findByTestId('org-business-calendar-load-error');
      expect(within(failed).getByRole('button')).toBeEnabled();
    });
  });

  it('billing: the currency, the tax fields and Save need invoices:write', async () => {
    answers = [['/orgs/organizations/org-1', { id: 'org-1', currencyCode: 'USD' }]];
    await forBoth(() => render(<OrgBillingSettings orgId="org-1" />), 'invoices:write', async (mayChange) => {
      await screen.findByTestId('org-billing-settings');
      for (const id of ['org-billing-currency', 'org-billing-taxid', 'org-billing-terms-days', 'org-billing-line1', 'org-billing-save']) expectUsable(id, mayChange);
    });
  });

  it('billing: with billing:manage alone the payment settings are changed and saved, and nothing else is sent', async () => {
    const own = (value: unknown) => ({ value, source: 'default' });
    const fields = {
      autopayOffsetDays: own(0), autopayOffsetRule: own('later'), autopayCap: own({ enabled: false }), achMode: own('ach_preferred'),
      cardFeeBps: own(0), achFeeAmount: own('0.00'), feeAttested: false,
      remindersEnabled: own(false), reminderBeforeDueDays: own(5), reminderRepeatDays: own(null), overdueReminderEveryDays: own(7),
    };
    answers = [
      ['/billing/payment-settings', { autopayEnabled: false, effective: fields, inherited: fields, values: {
        autopayOffsetDays: null, autopayOffsetRule: null, autopayCapEnabled: null, autopayCapAmount: null, autopayCapCurrency: null, achMode: null, cardFeeBps: null, achFeeAmount: null,
      } }],
      ['/orgs/organizations/org-1', { id: 'org-1', currencyCode: 'USD' }],
    ];
    signIn(['organizations:read', 'billing:manage']);
    render(<OrgBillingSettings orgId="org-1" />);
    const before = await screen.findByTestId('autopay-reminders-before');
    expect(before).toBeEnabled();
    expectUsable('org-billing-taxid', false);
    expectUsable('org-billing-save', false);
    fireEvent.change(before, { target: { value: '9' } });
    expectUsable('org-billing-save', true);
    fireEvent.click(screen.getByTestId('org-billing-save'));
    const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init.method} ${url}`);
    await waitFor(() => expect(writes()).toEqual(['PUT /orgs/org-1/billing/payment-settings']));
    await waitFor(() => expectUsable('org-billing-save', false));
    expect(writes()).toHaveLength(1);
  });

  it('payments: who may manage billing asks a client again, also without the right over the whole partner', async () => {
    const own = (value: unknown) => ({ value, source: 'default' });
    const fields = {
      autopayOffsetDays: own(0), autopayOffsetRule: own('later'), autopayCap: own({ enabled: false }), achMode: own('ach_preferred'),
      cardFeeBps: own(300), achFeeAmount: own('0.00'), feeAttested: true,
      remindersEnabled: own(false), reminderBeforeDueDays: own(5), reminderRepeatDays: own(null), overdueReminderEveryDays: own(7),
    };
    answers = [
      ['/billing/autopay/requests', { requested: ['org-1'], skipped: [] }],
      ['payment-settings', { autopayEnabled: true, effective: fields, inherited: fields, values: {
        autopayOffsetDays: null, autopayOffsetRule: null, autopayCapEnabled: null, autopayCapAmount: null, autopayCapCurrency: null, achMode: null, cardFeeBps: null, achFeeAmount: null,
      }, feeAuthorizationGaps: [{ orgId: 'org-1', orgName: 'Acme', methodType: 'card', authorizedCardFeeBps: 0, authorizedAchFeeAmount: '0.00', cardFeeBps: 300, achFeeAmount: '0.00' }] }],
      ['/orgs/organizations/org-1', { id: 'org-1', currencyCode: 'USD' }],
    ];
    const ask = 'autopay-reauthorize-org-1';
    const requests = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/billing/autopay/requests').length;
    for (const [grants, wide, mayAsk, mayEditPartner] of [
      [['organizations:read'], true, false, false],
      [['organizations:read', 'billing:manage'], false, true, false],
      [['organizations:read', 'billing:manage'], true, true, true],
    ] as const) {
      for (const page of ['partner', 'organization']) {
        cleanup();
        signIn([...grants], wide);
        render(page === 'partner' ? <PaymentsSettingsTab /> : <OrgBillingSettings orgId="org-1" />);
        await screen.findByTestId(ask);
        expectUsable(ask, mayAsk);
        expectUsable('autopay-card-fee-bps', page === 'partner' ? mayEditPartner : mayAsk);
        const before = requests();
        fireEvent.click(screen.getByTestId(ask));
        await waitFor(() => expect(requests()).toBe(before + (mayAsk ? 1 : 0)));
      }
    }
  });

  it('security: the certificate rule is locked apart from the sign-in rules', async () => {
    signIn(['organizations:write']);
    render(<OrgSecuritySettings orgId="org-1" security={undefined} mtls={undefined} onDirty={vi.fn()} onSave={vi.fn()} locked={[]} effective={undefined} /> as never);
    const spin = screen.getAllByRole('spinbutton');
    expect(spin[0]).toBeEnabled();
    expect(spin.at(-1)).toBeDisabled();
  });
});

describe('organization settings that could not be read', () => {
  it.each([
    ['branding', 'branding-load-error', true],
    ['event-logs', 'org-log-forwarding-load-error', true],
    // Whose destination is in force is not known then.
    ['event-logs', 'org-event-logs-partner-error', false],
  ])('%s: a reader can try again (%s)', async (tab, testId, partnerRead) => {
    // `orgs:read` is what the route of Event Logs asks for; without it the tab is not open at all.
    signIn(['organizations:read', 'orgs:read']);
    window.history.replaceState({}, '', `/settings/organizations/org-1#${tab}`);
    fetchWithAuth.mockImplementation(async (url: string) => (/\/orgs\/organizations\/org-1(\?|$)/.test(url)
      ? new Response(JSON.stringify({ id: 'org-1', name: 'Acme', status: 'active', type: 'customer', createdAt: '2026-01-01T00:00:00Z', settings: {} }), { status: 200 })
      : partnerRead && url.endsWith('/effective-settings')
        ? new Response(JSON.stringify({ locked: [], effective: {} }), { status: 200 })
        : new Response('{}', { status: 500 })));
    render(<OrgSettingsPage orgId="org-1" />);
    expect(within(await screen.findByTestId(testId)).getByRole('button')).toBeEnabled();
  });
});

describe('SSO providers', () => {
  const provider = (id: string, over = {}) => ({ id, name: id, type: 'oidc', status: 'active', enforceSSO: false, createdAt: '2026-01-01T00:00:00Z', partnerId: null, redirectUriMode: 'own', ...over });
  it('Test goes by the SSO permission; Edit, the switch and Delete of a provider for everybody ask for the whole partner too', async () => {
    answers = [
      ['/sso/providers?scope=partner', { data: [provider('wide', { partnerId: 'p-1' })] }],
      ['/test', { success: true }],
      ['/sso/providers/wide', { data: { id: 'wide', issuer: 'https://login.example.com' } }],
      ['/sso/providers', { data: [provider('mine')] }],
    ];
    const buttons = async (name: string) => within((await screen.findByText(name)).closest('tr')!).queryAllByRole('button').map((b) => b.textContent);
    for (const [grants, wide, mine, all] of [
      [['organizations:read'], true, [], []],
      [['sso:admin'], false, ['Edit', 'Test', 'Deactivate', 'Delete'], ['Test']],
      [['sso:admin'], true, ['Edit', 'Test', 'Deactivate', 'Delete'], ['Edit', 'Test', 'Deactivate', 'Delete']],
    ] as const) {
      cleanup();
      signIn([...grants], wide);
      render(<SsoProvidersPage />);
      expect(await buttons('mine')).toEqual(mine);
      expect(await buttons('wide')).toEqual(all);
    }
    cleanup();
    signIn(['sso:admin'], false);
    render(<SsoProvidersPage />);
    fireEvent.click(within((await screen.findByText('wide')).closest('tr')!).getByRole('button', { name: 'Test: wide' }));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/sso/providers/wide/test', { method: 'POST' }));
  });
});

describe('known guests', () => {
  it('reads the list without a form and without Remove', async () => {
    answers = [['known-guests', { data: [{ id: 'g-1', macAddress: 'aa:bb:cc:dd:ee:ff', label: 'Printer', notes: null }] }]];
    await forBoth(() => render(<KnownGuestsSettings />), 'organizations:write', async (mayChange) => {
      await screen.findAllByText('Printer'); // in the table and on the card
      expect(screen.queryAllByTestId('known-guests-add')).toHaveLength(mayChange ? 1 : 0);
      expect(screen.queryAllByTestId('known-guests-remove-aa:bb:cc:dd:ee:ff')).toHaveLength(mayChange ? 1 : 0);
    });
    cleanup();
    signIn(['organizations:write'], false);
    render(<KnownGuestsSettings />);
    await screen.findAllByText('Printer'); // in the table and on the card
    expect(screen.queryByTestId('known-guests-add')).toBeNull();
  });
});

describe('business hours', () => {
  const calendar = (id: string, over = {}) => ({
    id, name: id, ownerScope: 'organization', orgId: 'org-1', isPartnerDefault: false, archivedAt: null, holidays: [{ id: 'h-1', date: '2026-12-25', name: 'Holiday' }],
    currentRevision: { timezone: 'UTC', intervals: [] }, ...over,
  });
  const select = async (id: string) => fireEvent.click(await screen.findByTestId(`business-hours-select-${id}`));

  it('reads a calendar without the buttons that need tickets:write', async () => {
    answers = [['/business-calendars', { data: [calendar('cal-acme')] }]];
    await forBoth(() => render(<BusinessHoursCard />), 'tickets:write', async (mayChange) => {
      await select('cal-acme');
      await screen.findByTestId('business-hours-summary');
      for (const id of ['business-hours-create', 'business-hours-edit', 'business-hours-delete', 'business-hours-holiday-add', 'business-hours-holiday-remove-h-1'])
        expect(screen.queryAllByTestId(id), id).toHaveLength(mayChange ? 1 : 0);
      await select('cal-acme');
      await waitFor(() => expect(screen.queryByTestId('business-hours-detail')).toBeNull());
    });
  });

  it('a person with some organizations changes no calendar for all of them, and creates only for one', async () => {
    answers = [['/business-calendars', { data: [calendar('cal-all', { ownerScope: 'partner', orgId: null })] }]];
    signIn(['tickets:write'], false);
    render(<BusinessHoursCard />);
    await select('cal-all');
    await screen.findByTestId('business-hours-summary');
    expect(screen.queryByTestId('business-hours-edit')).toBeNull();
    fireEvent.click(screen.getByTestId('business-hours-create'));
    expect(screen.getByTestId('business-hours-owner-scope')).toHaveValue('organization');
    expect(screen.getByTestId('business-hours-owner-scope').querySelector('option[value="partner"]')).toBeDisabled();
  });

  it('an open form keeps its text and is locked when the permissions arrive late and say no', async () => {
    answers = [['/business-calendars', { data: [calendar('cal-acme')] }]];
    for (const mode of ['edit', 'create']) {
      cleanup();
      window.history.replaceState({}, '', '/settings/partner');
      // A session from before /users/me answered knows no permissions yet.
      useAuthStore.setState({ user: { id: 'u-1' } as never });
      render(<BusinessHoursCard />);
      await select('cal-acme');
      fireEvent.click(await screen.findByTestId(`business-hours-${mode}`));
      fireEvent.change(screen.getByTestId('business-hours-name'), { target: { value: 'Typed text' } });
      act(() => signIn(['organizations:read'], false));
      expect(screen.getByTestId('business-hours-name')).toHaveValue('Typed text');
      expectUsable('business-hours-name', false);
      expectUsable('business-hours-save', false);
      expect(within(screen.getByTestId('business-hours-form')).getByTestId('settings-read-only')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('business-hours-cancel'));
      expect(screen.queryByTestId('business-hours-form')).toBeNull();
      act(() => signIn(['tickets:write']));
      fireEvent.click(await screen.findByTestId(`business-hours-${mode}`));
      expectUsable('business-hours-name', true);
      expectUsable('business-hours-save', true);
    }
  });

  it('links the organization of a calendar, sorts and has pages', async () => {
    answers = [['/business-calendars', { data: Array.from({ length: 60 }, (_, i) => calendar(`Cal ${i}`)) }]];
    signIn(['organizations:read', 'tickets:write']);
    render(<BusinessHoursCard />);
    expect((await screen.findAllByRole('link', { name: 'Acme' }))[0]).toHaveAttribute('href', '/organizations/org-1');
    const rows = () => screen.getAllByTestId(/^business-hours-row-/);
    expect(rows()).toHaveLength(50);
    fireEvent.change(screen.getByTestId('business-hours-sort'), { target: { value: 'name:desc' } });
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Cal 59'));
    fireEvent.click(screen.getByTestId('business-hours-pager-next'));
    expect(rows()).toHaveLength(10);
  });
});


describe('partner settings cards that save by themselves', () => {
  it('service modules', async () => {
    await forBoth(() => render(<PartnerModulesCard serviceManagementMode="native" topologyFeatureFlags={undefined} />), 'organizations:write', (mayChange) => {
      expectUsable('partner-modules-mode-off', mayChange);
      expectUsable('partner-modules-topology', mayChange);
    });
  });

  it('machine learning switches', async () => {
    await forBoth(() => render(<PartnerMlFeaturesCard value={undefined} onSaved={vi.fn()} />), 'organizations:write', (mayChange) => {
      expectUsable('partner-ml-anomalies-enabled', mayChange);
    });
  });

  it('e-mail templates: the text can be read, not saved or reset', async () => {
    await forBoth(() => render(<EmailTemplateEditor templateId="ticket_comment_notification" value={undefined} onBack={vi.fn()} onSaved={vi.fn()} />), 'organizations:write', (mayChange) => {
      for (const id of ['email-template-subject', 'email-template-save', 'email-template-reset']) expectUsable(id, mayChange);
      expectUsable('email-template-back', true);
    });
  });

  it('sending domains: nothing is added, checked, removed or sent', async () => {
    answers = [['/partner/sending-domains', {
      capability: { eligible: true, reason: null, verifiesByDns: true, maxDomains: 3, supported: true, provider: 'fake' },
      domains: [{ id: 'd-1', domain: 'mail.example.com', provider: 'fake', status: 'verified', dnsRecords: [], providerManaged: true, createdAt: '2026-01-01T00:00:00Z', statusChangedAt: '2026-01-01T00:00:00Z' }],
      identities: [],
    }]];
    await forBoth(() => render(<PartnerSendingDomainTab />), 'organizations:write', async (mayChange) => {
      expectUsable((await screen.findByTestId('sending-domain-d-1-remove')).dataset.testid!, mayChange);
      expectUsable('sending-domain-d-1-check', mayChange);
      expect(screen.queryAllByTestId('settings-read-only')).toHaveLength(mayChange ? 0 : 1);
    });
  });
});

describe('ticketing and catalog settings', () => {
  const offered = (testId: string, yes: boolean) => expect(screen.queryAllByTestId(testId)).toHaveLength(yes ? 1 : 0);

  it('statuses: only an administrator is offered the changes, not everybody who may work on tickets', async () => {
    answers = [['/ticket-config', { data: { statuses: [{ id: 's-1', name: 'Parts', coreStatus: 'open', color: '#111111', sortOrder: 1, isSystem: false, isActive: true }] } }]];
    for (const [grants, wide, yes] of [[['tickets:read'], true, false], [['tickets:read', 'tickets:write'], true, false], [['*:*'], false, false], [['*:*'], true, true]] as const) {
      cleanup();
      signIn([...grants], wide);
      render(<TicketStatusesTab />);
      await screen.findByText('Parts');
      for (const id of ['status-add-toggle', 'status-edit-s-1', 'status-toggle-s-1', 'status-up-s-1']) offered(id, yes);
      offered('settings-read-only', !yes);
    }
  });

  it('priorities: the labels and times can be read, only an administrator saves them', async () => {
    answers = [['/ticket-config', { data: { priorities: Object.fromEntries(['urgent', 'high', 'normal', 'low'].map((p) => [p, { label: null, responseSlaMinutes: null, resolutionSlaMinutes: null }])) } }]];
    for (const [grants, yes] of [[['tickets:read', 'tickets:write'], false], [['*:*'], true]] as const) {
      cleanup();
      signIn([...grants]);
      render(<TicketPrioritiesTab />);
      await screen.findByTestId('priorities-save');
      expectUsable('priorities-save', yes);
      expectUsable('priority-label-urgent', yes);
    }
  });

  it('categories: a person of one organization, or without tickets:write, only reads them', async () => {
    answers = [['/ticket-categories', { data: [{ id: 'c-1', name: 'Hardware', color: '#111111', parentId: null, isActive: true, sortOrder: 1 }] }]];
    for (const [grants, scope, yes] of [[['tickets:read'], 'partner', false], [['tickets:write'], 'organization', false], [['tickets:write'], 'partner', true]] as const) {
      cleanup();
      claims.scope = scope;
      signIn([...grants]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId('ticket-category-row-c-1');
      for (const id of ['ticket-categories-create-button', 'ticket-category-edit-c-1', 'ticket-category-toggle-c-1', 'ticket-category-move-up-c-1']) offered(id, yes);
    }
    claims.scope = 'partner';
  });

  const form = (id: string, orgId: string | null) => ({ id, orgId, name: id, fields: [], isActive: true, showInPortal: false, visibleOrgIds: null, categoryId: null });
  it('intake forms: without tickets:write none can be made or changed', async () => {
    answers = [['/ticket-forms', { data: [form('shared', null), form('own', 'org-1')] }]];
    await forBoth(() => render(<TicketFormsCard />), 'tickets:write', async (mayChange) => {
      await screen.findByTestId('ticket-form-row-own');
      for (const id of ['ticket-form-create', 'ticket-form-edit-shared', 'ticket-form-delete-shared', 'ticket-form-edit-own']) offered(id, mayChange);
    });
  });

  it('intake forms: with only some of the organizations, a shared form is read and a new one belongs to one organization', async () => {
    answers = [['/ticket-forms', { data: [form('shared', null), form('own', 'org-1')] }]];
    signIn(['tickets:write'], false);
    render(<TicketFormsCard />);
    await screen.findByTestId('ticket-form-row-own');
    offered('ticket-form-edit-shared', false);
    offered('ticket-form-delete-shared', false);
    offered('ticket-form-edit-own', true);
    fireEvent.click(screen.getByTestId('ticket-form-create'));
    expectUsable('ticket-form-owner-partner', false);
    expect(screen.getByTestId('ticket-form-owner-org')).toBeChecked();
  });

  it('canned responses', async () => {
    answers = [['response-templates', { data: [{ id: 'r-1', name: 'Hello', body: 'Hi', category: null }] }]];
    await forBoth(() => render(<CannedResponsesCard />), 'tickets:write', async (mayChange) => {
      await screen.findByTestId('canned-response-row-r-1');
      for (const id of ['canned-response-new', 'canned-response-edit-r-1', 'canned-response-delete-r-1']) offered(id, mayChange);
    });
  });

  it('inbound e-mail: the address can still be copied', async () => {
    answers = [['/ticket-config', { data: { inbound: { enabled: true, defaultTriageOrgId: null, unknownSenderMode: 'quarantine', autoresponderEnabled: false, domainConfigured: true, address: 'acme@mail.example.com', inboundLocalPart: 'acme' } } }]];
    await forBoth(() => render(<InboundEmailCard />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('inbound-email-card');
      for (const id of ['inbound-enabled-toggle', 'inbound-triage-org', 'inbound-unknown-drop', 'inbound-autoresponder-toggle', 'inbound-localpart']) expectUsable(id, mayChange);
      expectUsable('inbound-address-copy', true);
    });
  });

  it('the line under AI replies', async () => {
    await forBoth(() => render(<AiReplyDisclosureCard />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('ai-reply-disclosure-card');
      for (const id of ['ai-reply-disclosure-line', 'ai-reply-disclosure-save']) expectUsable(id, mayChange);
    });
  });

  it('time tracking', async () => {
    answers = [['/orgs/partners/me', { settings: { timeTracking: { sessionSuggestions: { enabled: true, minSessionSeconds: 777, mergeGapMinutes: 5 } } } }]];
    await forBoth(() => render(<TimeTrackingSettingsCard />), 'organizations:write', async (mayChange) => {
      await screen.findByDisplayValue('777');
      for (const id of ['time-suggestions-enabled', 'time-suggestions-save']) expectUsable(id, mayChange);
    });
  });

  it('catalog defaults need invoices:write', async () => {
    await forBoth(() => render(<CatalogDefaultsCard />), 'invoices:write', async (mayChange) => {
      await screen.findByTestId('catalog-defaults-card');
      for (const id of ['catalog-defaults-markup', 'catalog-defaults-save']) expectUsable(id, mayChange);
    });
  });
});
