// The pages whose settings hold for a whole organization. The server refuses changing them to a
// person who is limited to some sites, so each page says so and does not offer what is refused.
// A page that gets such a setting belongs in this table.
import '@/lib/i18n';
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/alerts/AlertsTabStrip', () => ({ default: () => null }));

import AiForOfficePage from '@/components/clientAi/AiForOfficePage';
import CustomFieldsPage from '@/components/settings/CustomFieldsPage';
import DeliveryPage from '@/components/alerts/DeliveryPage';
import DetectionRulesPage from '@/components/security/detectionRules/DetectionRulesPage';
import DnsSecurityPage from '@/components/dnsSecurity/DnsSecurityPage';
import PamRulesTab from '@/components/pam/PamRulesTab';
import PamSignerGroupsTab from '@/components/pam/PamSignerGroupsTab';
import PeripheralPage from '@/components/peripherals/PeripheralPage';
import { useAuthStore } from '@/stores/auth';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { useOrgStore } from '@/stores/orgStore';

const ORG = 'org-1';
const POLICY = '55555555-5555-4555-8555-555555555555';
const AT = '2026-03-01T12:00:00.000Z';
const peripheralPolicy = { id: POLICY, orgId: ORG, name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true, exceptions: [], targetType: 'organization', targetIds: {} };
const ruleSet = {
  id: 'set-1', orgId: ORG, partnerId: null, name: 'Own rules', description: null, source: 'custom', isBuiltin: false, enabled: true, autoQuarantine: false,
  currentVersion: 1, publishedVersion: 1, publishedSha256: null, publishedAt: AT, publishedEngine: null, stale: false, ruleCount: 1, createdAt: AT, updatedAt: AT,
};
const yaraRule = { id: 'rule-1', name: 'Dropper', source: 'rule Dropper {}', severity: 'high', tags: [], enabled: true, compileError: null, createdAt: AT, updatedAt: AT };

/** What the server answers to a read, by the start of its address; the longest one counts. */
const ANSWERS: Record<string, unknown> = {
  '/peripherals/policies': { data: [peripheralPolicy], pagination: { total: 1 } },
  [`/peripherals/policies/${POLICY}`]: { data: peripheralPolicy },
  '/peripherals/devices/': { data: [{ id: POLICY, name: 'Block sticks', source: 'organization', deviceClass: 'storage', action: 'block' }] },
  '/peripherals/activity': {
    data: [{
      id: 'e1', orgId: ORG, eventType: 'blocked', peripheralType: 'usb', vendor: 'Kingston', product: 'Stick', serialNumber: 'SN-7',
      deviceId: '44444444-4444-4444-8444-444444444444', deviceName: 'WS-1', policyId: POLICY, policyName: 'Block sticks', occurredAt: AT,
    }],
    pagination: { total: 1 },
  },
  '/security/yara/rule-sets': { data: [ruleSet] },
  '/security/yara/rule-sets/set-1': { data: { ...ruleSet, rules: [yaraRule] } },
  '/dns-security/integrations': { data: [{ id: 'int-1', orgId: ORG, name: 'Main Umbrella', provider: 'umbrella', isActive: true, lastSync: null, lastSyncStatus: null, lastSyncError: null, totalEventsProcessed: 1 }] },
  '/dns-security/policies': { data: [{
    id: 'pol-1', orgId: ORG, integrationId: 'int-1', integrationName: 'Main Umbrella', provider: 'umbrella', name: 'Block list', description: null, type: 'blocklist',
    domains: [{ domain: 'bad.example' }], categories: null, isActive: true, syncStatus: 'synced', lastSynced: null,
  }] },
  '/dns-security/events': {
    data: [{
      id: 'evt-1', orgId: ORG, timestamp: AT, domain: 'bad.example', action: 'blocked', category: null, threatType: null,
      deviceId: null, deviceHostname: null, sourceHostname: 'desk', sourceIp: null, integrationId: 'int-1',
    }],
    pagination: { total: 1, nextCursor: null },
  },
  '/alerts/delivery/rails?rail=channels': { data: [{ id: 'ch-1', orgId: ORG, name: 'Ops mail', type: 'email', enabled: true, config: { recipients: ['a@example.com'] }, createdAt: '', updatedAt: '' }], inherited: [] },
  '/alerts/delivery/rails?rail=routing': { data: [
    { id: 'r-1', orgId: ORG, partnerId: null, name: 'Night shift', priority: 5, enabled: true, isDefault: false, conditions: { siteIds: ['s-1'] }, channelIds: ['ch-1'], escalationPolicyId: 'ep-1' },
    { id: 'r-0', orgId: ORG, partnerId: null, name: 'Default', priority: 100, enabled: true, isDefault: true, conditions: {}, channelIds: ['ch-1'], escalationPolicyId: null },
  ] },
  '/alerts/delivery/rails?rail=escalation': { data: [{ id: 'ep-1', orgId: ORG, partnerId: null, name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'], userIds: [] }] }] },
  '/alerts/channels/ch-1/routing-impact': { data: { emptied: [], reduced: [] } },
  '/orgs/sites': { data: [{ id: 's-1', name: 'Head office' }] },
  '/custom-fields': { data: [{ id: 'f1', orgId: ORG, name: 'Rack', fieldKey: 'rack', type: 'text', required: false, scriptWrite: false, defaultValue: null, deviceTypes: null, options: null, createdAt: AT, updatedAt: AT }] },
  '/client-ai/admin/orgs': { data: [{ orgId: ORG, orgName: 'Northwind', mapped: true, entraTenantId: 'tenant', suggestedEntraTenantId: null, consentStatus: 'granted', policyEnabled: true, currentMonthCostCents: 0, currentMonthMessages: 0 }] },
  '/client-ai/admin/orgs/org-1/policy': { orgName: 'Northwind', policy: {
    orgId: ORG, enabled: true, userAccess: 'all', selectedUserIds: [], allowedProviders: [], writeMode: 'readwrite',
    dlpConfig: { customRules: [{ id: 'c1', name: 'Badge', pattern: 'B-\\d+', action: 'redact' }] }, dailyBudgetCents: null, monthlyBudgetCents: null,
    perUserMessagesPerMinute: 10, orgMessagesPerHour: 500, retentionDays: null, branding: {},
  } },
  '/client-ai/admin/templates': { data: [{ id: 't1', orgId: ORG, partnerId: null, orgName: 'Northwind', name: 'Month end', description: null, promptBody: 'x', category: null, hosts: null, createdAt: AT, updatedAt: AT }] },
  '/pam/signer-groups': { signerGroups: [{ id: 'g1', orgId: ORG, name: 'Vendors', description: null, signers: ['Acme'], createdAt: AT, updatedAt: AT }] },
  '/pam/rules': { rules: [] },
  '/pam/config': { config: { defaultUnmatchedVerdict: 'require_approval' } },
};

/** Whether the page offers it: a control that is there and not disabled, or an entry of a row's menu. */
type Offer = [what: string, offered: () => boolean | Promise<boolean>];
const usable = (found: HTMLElement[]) => found.some((el) => !el.matches(':disabled'));
const control = (testId: string): Offer => [testId, () => usable(screen.queryAllByTestId(testId))];
const button = (name: string): Offer => [name, () => usable(screen.queryAllByRole('button', { name }))];
const row = (text: string, action: string): Offer => [`${action} on ${text}`, async () => rowOffers(await tableRow(text)).includes(action)];
const shown = (what: string, testId: string): Offer => [what, () => screen.queryByTestId(testId) !== null];

interface PageCase {
  page: string;
  draw: ReactElement;
  hash: string;
  /** In sight once the page has its data. */
  ready: string;
  notice: string;
  /** What the server refuses for the limit. */
  refused: Offer[];
  /** What the server allows all the same. */
  kept: Offer[];
  /** What takes the place of a refused form: the same one, to read. */
  limitedOnly?: Offer[];
}

const PAGES: PageCase[] = [
  {
    page: 'peripherals: policies', draw: <PeripheralPage />, hash: '#policies', ready: 'Block sticks', notice: 'Peripheral policies hold',
    refused: [control('peripheral-policies-create'), row('Block sticks', 'Switch off')], kept: [button('Refresh')],
  },
  {
    page: 'peripherals: a policy opened by a link', draw: <PeripheralPage />, hash: `#policies&policy=${POLICY}`, ready: 'Exceptions', notice: 'Peripheral policies hold',
    refused: [shown('the form', 'peripheral-policy-form')], kept: [],
  },
  {
    page: 'peripherals: activity', draw: <PeripheralPage />, hash: '#activity', ready: 'Kingston', notice: 'Peripheral policies hold',
    refused: [button('Allow Stick')], kept: [button('Refresh')],
  },
  {
    page: 'detection rules', draw: <DetectionRulesPage />, hash: '', ready: 'Own rules', notice: 'Rule sets hold',
    refused: [control('rule-set-new')], kept: [],
  },
  {
    page: 'detection rules: a rule set', draw: <DetectionRulesPage />, hash: '#set-1', ready: 'Dropper', notice: 'Rule sets hold',
    refused: ['rule-set-edit-details', 'rule-set-toggle-enabled', 'rule-set-toggle-auto-quarantine', 'rule-set-delete', 'rule-add', 'rule-edit-rule-1', 'rule-delete-rule-1', 'rule-set-tab-import'].map(control),
    kept: ['rule-view-rule-1', 'rule-set-sweep-now', 'rule-set-tab-test'].map(control),
  },
  {
    page: 'DNS security: integrations', draw: <DnsSecurityPage />, hash: '#integrations', ready: 'Main Umbrella', notice: 'DNS integrations, policies and domain rules hold',
    refused: [button('Add integration'), button('Stored data'), button('Delete integration')], kept: [button('Sync now')],
  },
  {
    page: 'DNS security: policies', draw: <DnsSecurityPage />, hash: '#policies&policy=pol-1', ready: 'bad.example', notice: 'DNS integrations, policies and domain rules hold',
    refused: [button('New policy'), button('Remove bad.example'), ['domains to add', () => screen.queryAllByLabelText(/^Add domains/).length > 0]], kept: [],
  },
  {
    page: 'DNS security: events', draw: <DnsSecurityPage />, hash: '#events', ready: 'bad.example', notice: 'DNS integrations, policies and domain rules hold',
    refused: [control('dns-event-rule-evt-1')], kept: [button('Refresh')],
  },
  {
    page: 'alert delivery', draw: <DeliveryPage />, hash: '', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: [
      control('delivery-new-channel'), button('Test'), button('Edit channel'), button('Delete channel'), control('routing-default-edit'), control('routing-default-use-partner'),
      control('escalation-new'), control('escalation-row-edit'), control('escalation-row-delete'),
      ['a link to the form of the channel', () => screen.queryAllByRole('link', { name: 'Ops mail' }).length > 0],
    ],
    kept: [
      ...['routing-add-rule', 'routing-row-edit', 'routing-row-delete'].map(control),
      ['a link to the form of the escalation policy', () => screen.queryAllByRole('link', { name: 'On-call' }).length > 0],
    ],
    limitedOnly: [control('escalation-row-view')],
  },
  {
    page: 'alert delivery: a channel opened by a link', draw: <DeliveryPage />, hash: '#channel=ch-1', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: [shown('the form', 'channel-drawer')], kept: [],
  },
  {
    page: 'alert delivery: an escalation policy opened by a link', draw: <DeliveryPage />, hash: '#escalation=ep-1', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: ['escalation-step-0-repeat', 'escalation-step-0-channel-ch-1', 'escalation-add-step', 'escalation-policy-drawer-save'].map(control),
    kept: [shown('the form', 'escalation-policy-drawer')],
  },
  {
    page: 'custom fields', draw: <CustomFieldsPage />, hash: '', ready: 'Rack', notice: 'Custom fields hold',
    refused: [control('custom-field-add'), row('Rack', 'Edit'), row('Rack', 'Delete')], kept: [control('custom-field-import-rmm')],
  },
  {
    page: 'AI for Office: organizations', draw: <AiForOfficePage />, hash: '#orgs', ready: 'Northwind', notice: 'The AI for Office settings hold',
    refused: [row('Northwind', 'Unmap')], kept: [row('Northwind', 'Policy'), row('Northwind', 'Manage')],
  },
  {
    page: 'AI for Office: the policy', draw: <AiForOfficePage />, hash: '#policy/org-1', ready: 'Policy for Northwind', notice: 'The AI for Office settings hold',
    refused: [
      'save', 'enabled', 'writemode', 'writeapproval', 'useraccess', 'daily-budget', 'monthly-budget', 'per-user-rate', 'org-rate', 'retention', 'brand-name', 'brand-logo',
      'dlp-ssn', 'dlp-add-rule', 'dlp-rule-name-0', 'dlp-rule-pattern-0', 'dlp-rule-action-0', 'dlp-rule-remove-0',
    ].map((id) => control(`ai-office-policy-${id}`)),
    kept: ['back', 'dlp-sample'].map((id) => control(`ai-office-policy-${id}`)),
  },
  {
    page: 'AI for Office: templates', draw: <AiForOfficePage />, hash: '#templates', ready: 'Month end', notice: 'Prompt templates hold',
    refused: [control('ai-office-template-create'), row('Month end', 'Edit'), row('Month end', 'Delete')], kept: [control('ai-office-template-name-t1')],
    limitedOnly: [row('Month end', 'View')],
  },
  {
    page: 'AI for Office: a template opened by a link', draw: <AiForOfficePage />, hash: '#templates&template=t1', ready: 'Month end', notice: 'Prompt templates hold',
    refused: ['host-excel', 'save'].map((id) => control(`ai-office-template-${id}`)), kept: [shown('the text', 'ai-office-template-body')],
  },
  {
    page: 'PAM: signer groups', draw: <PamSignerGroupsTab />, hash: '', ready: 'Vendors', notice: 'Signer groups hold',
    refused: ['pam-add-signer-group-btn', 'pam-signer-group-edit-g1', 'pam-signer-group-delete-g1'].map(control), kept: [],
  },
  {
    page: 'PAM: the default verdict', draw: <PamRulesTab />, hash: '', ready: 'Default verdict', notice: 'The default verdict holds',
    refused: [control('pam-default-unmatched-verdict')], kept: [control('pam-add-rule-btn')],
  },
];

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let me: () => Promise<Response>;
const EVERYTHING = [{ resource: '*', action: '*' }];
const signIn = (permissions: unknown[] = EVERYTHING) => useAuthStore.setState({
  user: { id: 'u1', permissions, canManagePartnerWide: false } as never,
  tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization', orgId: ORG }))}.x` } as never,
  preferencesUnread: false,
});

async function open({ draw, hash, ready }: PageCase) {
  window.history.replaceState(null, '', `/page${hash}`);
  render(draw);
  await waitFor(() => expect(document.body).toHaveTextContent(ready), { timeout: 5000 });
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/users/me'));
  // Rows that came with a later answer than the first text.
  await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
}
async function offeredOf(offers: Offer[]) {
  const names: string[] = [];
  for (const [what, offered] of offers) if (await offered()) names.push(what);
  return names;
}
const names = (offers: Offer[]) => offers.map(([what]) => what);
const notices = () => screen.queryAllByTestId('site-limit-notice');

let limited = false;
const limitedPerson = async () => { limited = true; return reply({ siteRestricted: true }); };

beforeEach(() => {
  limited = false;
  window.localStorage.clear();
  runLogoutHooks();
  signIn();
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: ORG, name: 'Northwind' }] } as never);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    if (url === '/users/me') return me();
    // The server keeps the rule for everything else from a person limited to some sites.
    if (url.startsWith('/alerts/delivery/rails?rail=routing') && limited) return reply({ ...ANSWERS['/alerts/delivery/rails?rail=routing'] as object, data: (ANSWERS['/alerts/delivery/rails?rail=routing'] as { data: { isDefault: boolean }[] }).data.filter((rule) => !rule.isDefault) });
    const key = Object.keys(ANSWERS).filter((start) => url.startsWith(start)).sort((a, b) => b.length - a.length)[0];
    return reply(key ? ANSWERS[key] : { data: [] });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // A row of tabs that has room for all of them.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe.each(PAGES)('$page', (page) => {
  it('a person limited to some sites is told so once, and is offered what the server allows and nothing that it refuses', async () => {
    me = limitedPerson; limited = true;
    await open(page);
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]).toHaveTextContent(page.notice);
    const kept = [...page.kept, ...page.limitedOnly ?? []];
    await waitFor(async () => expect(await offeredOf(kept)).toEqual(names(kept)));
    expect(await offeredOf(page.refused)).toEqual([]);
  });

  it.each([
    ['a person without the limit', async () => reply({ siteRestricted: false })],
    ['while nobody knows, everybody', () => new Promise<Response>(() => {})],
  ])('%s is offered everything and told nothing', async (_who, answer) => {
    me = answer;
    await open(page);
    const all = [...page.refused, ...page.kept];
    await waitFor(async () => expect(await offeredOf(all)).toEqual(names(all)));
    expect(await offeredOf(page.limitedOnly ?? [])).toEqual([]);
    expect(notices()).toHaveLength(0);
  });
});

describe('a person limited to some sites who has no permission to change anything', () => {
  // For them the limit is not the reason: somebody without the limit could not change it with these permissions either.
  it.each(PAGES.filter(({ page }) => !/the policy$/.test(page)))('$page does not name the limit as the reason', async (page) => {
    me = limitedPerson; limited = true;
    signIn([{ resource: 'client_ai_templates', action: 'read' }]);
    await open(page);
    expect(await offeredOf(page.refused)).toEqual([]);
    expect(notices()).toHaveLength(0);
  });
});

describe('the limit becomes known after something was opened', () => {
  const late = () => {
    let tell = () => {};
    me = () => new Promise<Response>((resolve) => { tell = () => resolve(reply({ siteRestricted: true })); });
    return async () => { await act(async () => { tell(); }); await waitFor(() => expect(notices()).toHaveLength(1)); };
  };
  const page = (name: RegExp) => PAGES.find((one) => name.test(one.page))!;

  const click = (name: string) => () => { fireEvent.click(screen.getAllByRole('button', { name })[0]!); };
  const press = (testId: string) => () => { fireEvent.click(screen.getAllByTestId(testId)[0]!); };
  const choose = (text: string, action: string) => async () => { fireEvent.click(rowAction(await tableRow(text), action)); };
  const isOpen = (testId?: string) => (testId ? screen.queryByTestId(testId) : screen.queryByRole('dialog')) !== null;

  // Everything on these pages that was opened to be sent, and that the server refuses for the limit.
  it.each<[what: string, on: RegExp, openIt: () => void | Promise<void>, testId?: string]>([
    ['a new peripheral policy', /^peripherals: policies/, press('peripheral-policies-create')],
    ['the question before a peripheral policy is switched', /^peripherals: policies/, choose('Block sticks', 'Switch off')],
    ['the form that allows a peripheral', /^peripherals: activity/, click('Allow Stick')],
    ['a new rule set', /^detection rules$/, press('rule-set-new'), 'rule-set-create-name'],
    ['the name of a rule set', /a rule set$/, press('rule-set-edit-details'), 'rule-set-name-input'],
    ['a new rule', /a rule set$/, press('rule-add')],
    ['the form of a rule', /a rule set$/, press('rule-edit-rule-1')],
    ['the question before a rule is deleted', /a rule set$/, press('rule-delete-rule-1')],
    ['the question before a rule set is deleted', /a rule set$/, press('rule-set-delete')],
    ['a new DNS integration', /^DNS security: integrations/, click('Add integration')],
    ['the stored data of a DNS integration', /^DNS security: integrations/, click('Stored data')],
    ['the question before a DNS integration is deleted', /^DNS security: integrations/, click('Delete integration')],
    ['a new DNS policy', /^DNS security: policies/, click('New policy')],
    ['the question before a domain is removed', /^DNS security: policies/, click('Remove bad.example')],
    ['a rule for a domain', /^DNS security: events/, press('dns-event-rule-evt-1')],
    ['a new channel', /^alert delivery$/, press('delivery-new-channel')],
    ['the form of a channel', /^alert delivery$/, click('Edit channel')],
    ['the question before a channel is deleted', /^alert delivery$/, click('Delete channel')],
    ['the form of the rule for everything else', /^alert delivery$/, press('routing-default-edit')],
    ['the question before the partner default is used', /^alert delivery$/, press('routing-default-use-partner')],
    ['a new escalation policy', /^alert delivery$/, press('escalation-new')],
    ['the question before an escalation policy is deleted', /^alert delivery$/, press('escalation-row-delete')],
    ['a new custom field', /^custom fields/, press('custom-field-add')],
    ['the form of a custom field', /^custom fields/, choose('Rack', 'Edit')],
    ['the question before a custom field is deleted', /^custom fields/, choose('Rack', 'Delete')],
    ['the question before a mapping is removed', /organizations$/, choose('Northwind', 'Unmap')],
    ['a new template', /templates$/, press('ai-office-template-create')],
    ['the question before a template is deleted', /templates$/, choose('Month end', 'Delete')],
    ['a new signer group', /signer groups$/, press('pam-add-signer-group-btn')],
    ['the form of a signer group', /signer groups$/, press('pam-signer-group-edit-g1')],
    ['the question before a signer group is deleted', /signer groups$/, press('pam-signer-group-delete-g1')],
  ])('%s closes, and does not open again by itself', async (_what, on, openIt, testId) => {
    const tell = late();
    await open(page(on));
    await openIt();
    await waitFor(() => expect(isOpen(testId)).toBe(true));
    await tell();
    expect(isOpen(testId)).toBe(false);
    // Another answer, as after a new sign-in: what was open before stays closed.
    act(() => runLogoutHooks());
    await waitFor(() => expect(notices()).toHaveLength(0));
    // A form that reads something first comes up later.
    await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
    expect(isOpen(testId)).toBe(false);
  });

  const unsavedGuardAsks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

  it('a rule of their own sites opens after the form of "everything else" was closed', async () => {
    const tell = late();
    await open(page(/^alert delivery$/));
    press('routing-default-edit')();
    fireEvent.click(within(await screen.findByTestId('routing-rule-drawer')).getAllByRole('checkbox')[0]!);
    expect(unsavedGuardAsks()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByTestId('routing-discard-dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('routing-discard-dialog')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
    press('routing-row-edit')();
    expect(await screen.findByTestId('routing-rule-drawer')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Night shift')).toBeInTheDocument();
  });

  it('a typed custom field is gone with its question, and leaving the page asks nothing', async () => {
    const tell = late();
    await open(page(/^custom fields/));
    press('custom-field-add')();
    fireEvent.change(await screen.findByTestId('custom-field-name'), { target: { value: 'Shelf' } });
    expect(unsavedGuardAsks()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
  });

  it('a question about leaving the AI for Office policy goes with the edits it was about', async () => {
    const tell = late();
    await open(page(/the policy$/));
    fireEvent.change(screen.getByTestId('ai-office-policy-daily-budget'), { target: { value: '77.00' } });
    press('ai-office-tab-usage')();
    expect(await screen.findByTestId('ai-office-policy-discard-confirm')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('ai-office-policy-discard-confirm')).toBeNull();
  });

  it('a typed escalation policy turns into the saved one, to read', async () => {
    const tell = late();
    await open(page(/^alert delivery$/));
    press('escalation-row-edit')();
    fireEvent.change(await screen.findByTestId('escalation-name'), { target: { value: 'Typed' } });
    await tell();
    expect(screen.getByTestId('escalation-name')).toHaveValue('On-call');
    expect(screen.queryByTestId('escalation-policy-drawer-save')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
  });

  it('a typed template turns into the saved one, to read', async () => {
    const tell = late();
    await open(page(/templates$/));
    press('ai-office-template-name-t1')();
    fireEvent.change(await screen.findByTestId('ai-office-template-body'), { target: { value: 'Typed' } });
    await tell();
    expect(screen.getByTestId('ai-office-template-body')).toHaveValue('x');
    expect(screen.queryByTestId('ai-office-template-save')).toBeNull();
  });

  it('a typed value of the AI for Office policy goes back to the one that is saved', async () => {
    const tell = late();
    await open(page(/the policy$/));
    const budget = screen.getByTestId('ai-office-policy-daily-budget') as HTMLInputElement;
    const saved = budget.value;
    fireEvent.change(budget, { target: { value: '77.00' } });
    expect(budget.value).toBe('77.00');
    await tell();
    expect(budget.value).toBe(saved);
    expect(budget).toBeDisabled();
  });

  it('the form for a DNS integration closes: the server would refuse it', async () => {
    const tell = late();
    await open(page(/^DNS security: integrations/));
    fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('domains typed for a DNS policy ask no question about text that is gone', async () => {
    const tell = late();
    await open(page(/^DNS security: policies/));
    fireEvent.change(screen.getAllByLabelText(/^Add domains/)[0]!, { target: { value: 'worse.example' } });
    await tell();
    fireEvent.click(screen.getByRole('tab', { name: 'Integrations' }));
    expect(screen.queryByTestId('settings-discard-confirm')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Integrations' })).toHaveAttribute('aria-selected', 'true');
  });
});

it('alert delivery does not call the rule for everything else "inbox only" when it was not sent', async () => {
  me = limitedPerson; limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  expect(await screen.findByTestId('routing-default-not-shown')).toHaveTextContent('Where these alerts go is shown only to people whose access is not limited to some sites.');
  expect(screen.getByTestId('routing-row-default')).not.toHaveTextContent('Inbox only');
});

it('alert delivery says "Unknown" for everything else while nobody knows whether the rule was kept back', async () => {
  me = () => new Promise<Response>(() => {}); limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Send to: Unknown');
  expect(screen.getByTestId('routing-row-default')).not.toHaveTextContent('Inbox only');
});

it('alert delivery says "Inbox only" to a person without the limit when there is no rule for everything else', async () => {
  me = async () => reply({ siteRestricted: false }); limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  await waitFor(() => expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Inbox only'));
});

describe('a person limited to some sites reads what they may not change', () => {
  it('the steps and recipients of an escalation policy, from its row and with a way to close it', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => /^alert delivery$/.test(one.page))!);
    fireEvent.click(await screen.findByTestId('escalation-row-view'));
    const form = await screen.findByRole('dialog', { name: 'View escalation policy' });
    expect(within(form).getByTestId('escalation-name')).toHaveAttribute('readonly');
    expect(within(form).getByTestId('escalation-step-0-delay')).toHaveValue(5);
    expect(within(form).getByTestId('escalation-step-0-channel-ch-1')).toBeChecked();
    fireEvent.click(within(form).getByTestId('escalation-policy-drawer-cancel'));
    expect(screen.queryByTestId('escalation-policy-drawer')).toBeNull();
  });

  it('the text of a template, from its row and with a way to close it', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => /templates$/.test(one.page))!);
    fireEvent.click(rowAction(await tableRow('Month end'), 'View'));
    const form = await screen.findByRole('dialog', { name: 'View template' });
    for (const field of ['name', 'category', 'description', 'body']) expect(within(form).getByTestId(`ai-office-template-${field}`)).toHaveAttribute('readonly');
    expect(within(form).getByTestId('ai-office-template-body')).toHaveValue('x');
    expect(window.location.hash).toContain('template=t1');
    fireEvent.click(within(form).getByTestId('ai-office-template-close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).not.toContain('template=t1');
  });

  it('a link to a template that is not there says so', async () => {
    me = limitedPerson; limited = true;
    await open({ ...PAGES.find((one) => /templates$/.test(one.page))!, hash: '#templates&template=gone' });
    expect(await screen.findByTestId('ai-office-template-link-failed')).toBeInTheDocument();
  });

  it('imports the values of custom fields: the step that creates fields is locked and says why', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => one.page === 'custom fields')!);
    fireEvent.click(screen.getByTestId('custom-field-import-rmm'));
    expect(await screen.findByTestId('rmm-import-definitions-locked')).toHaveTextContent('Only people whose access is not limited to some sites can create fields here.');
    fireEvent.click(screen.getByTestId('rmm-import-to-values'));
    expect(await screen.findByTestId('cf-val-import-step')).toBeInTheDocument();
  });
});
