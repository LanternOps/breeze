import '@/lib/i18n';
import type { ReactElement } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';
import { showToast } from './shared/Toast';
import AccountingConnectionPanel from './integrations/AccountingConnectionPanel';
import BusinessHoursCard from './settings/BusinessHoursCard';
import ContactsCard from './settings/ContactsCard';
import CustomFieldsPage from './settings/CustomFieldsPage';
import DeployKeysPanel from './devices/deployKeys/DeployKeysPanel';
import DeviceGroupsPage from './devices/DeviceGroupsPage';
import DeviceLinkedProfilesTab from './devices/DeviceLinkedProfilesTab';
import EnrollmentKeyManager from './settings/EnrollmentKeyManager';
import GmailMailboxCard from './settings/GmailMailboxCard';
import ImapMailboxCard from './settings/ImapMailboxCard';
import M365MailboxCard from './settings/M365MailboxCard';
import PsaConnectionsPage from './psa/PsaConnectionsPage';
import { EntraTenantPanel } from './settings/portalAccess/EntraTenantPanel';
import { PortalAccessRequestsList } from './settings/portalAccess/PortalAccessRequestsList';
import { ScimProvisioningPanel } from './settings/portalAccess/ScimProvisioningPanel';
import SitePoliciesTab from './sites/record/SitePoliciesTab';
import TicketPartsCard from './tickets/TicketPartsCard';
import UsersPage from './settings/UsersPage';
import WorkTypesCard from './settings/WorkTypesCard';

/**
 * A question closes the moment the server has confirmed the change, and the list
 * is read behind it. Every question that used to wait for that read, or left its
 * page waiting, is put through the same steps here.
 */

vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/authScope', async (importOriginal) => {
  const claims = { scope: 'partner', orgId: null, partnerId: 'p-1' };
  return {
    ...(await importOriginal<typeof import('@/lib/authScope')>()),
    getJwtClaims: () => claims,
    useJwtClaims: () => ({ status: 'resolved', claims }),
  };
});

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const SITE = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const KEPT = '44444444-4444-4444-8444-444444444444';
const AT = '2026-11-01T00:00:00.000Z';
const LATER = '2099-01-01T00:00:00.000Z';

interface Case {
  page: string;
  view: () => ReactElement;
  /** What the server answers a read with, by the start of its path. */
  reads: Record<string, unknown>;
  /** The reads that follow the change. */
  reread: string;
  change: [method: string, path: string];
  /** What the server answers the change with. */
  answer?: unknown;
  ask: () => Promise<unknown>;
  confirm: string | RegExp;
  /** The thing asked about is out of the list, or offers the action no more. */
  gone: () => void;
  /** The rest of the list can be worked with while it is read again. */
  kept?: () => void;
  /** What the page shows when it cannot be read again. */
  cannotRead: () => unknown;
  /** The question closes on the press, and a refusal is told by the toast alone. */
  closesOnPress?: true;
}

/** A browser focuses the button that is pressed. */
const click = (button: HTMLElement) => { button.focus(); fireEvent.click(button); };
const press = async (name: string | RegExp) => click(await screen.findByRole('button', { name }));
const pressId = async (testId: string) => click((await screen.findAllByTestId(testId))[0]!);
const noText = (text: string | RegExp) => () => expect(screen.queryByText(text)).toBeNull();
const noId = (testId: string) => () => expect(screen.queryByTestId(testId)).toBeNull();
/** Opens the menu of a list row, if the action stands in one, and presses it. */
const rowAction = async (row: string, action: string) => {
  const line = (await screen.findAllByText(row))[0]!.closest('tr')!;
  const direct = within(line).queryByRole('button', { name: action });
  if (direct) return click(direct);
  const menu = within(line).getAllByRole('button').find((b) => b.getAttribute('aria-haspopup') === 'menu')!;
  click(menu);
  click(await screen.findByRole('menuitem', { name: action }));
};

const mailbox = (provider: string, id: string, address: string) => ({
  id, provider, orgId: ORG, mailboxAddress: address, displayName: null, status: 'connected',
  lastPolledAt: null, lastMessageAt: null, imapSettings: { host: 'mail.example.com', username: 'u', folder: 'INBOX' },
});
const calendar = (id: string, name: string) => ({
  id, name, ownerScope: 'partner', orgId: null, partnerId: 'p-1', isPartnerDefault: false, archivedAt: null, inherited: false,
  currentRevision: { id: `rev-${id}`, revision: 1, timezone: 'UTC', createdAt: AT, intervals: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] },
  holidays: [], createdAt: AT, updatedAt: AT,
});
const contact = (id: string, name: string) => ({
  id, orgId: ORG, siteId: null, name, email: null, phone: '555-0100', mobile: null, title: null, roles: [],
  isPrimary: false, notes: null, createdAt: AT, updatedAt: AT,
});
const key = (id: string, name: string) => ({
  id, orgId: ORG, siteId: null, name, shortCode: id.slice(0, 6), usageCount: 0, maxUsage: null, expiresAt: LATER, createdBy: null, createdAt: AT,
});
const field = (id: string, name: string) => ({
  id, name, fieldKey: name.toLowerCase().replace(/ /g, '_'), type: 'text', required: false, scriptWrite: false, defaultValue: null,
  deviceTypes: null, options: null, orgId: ORG, partnerId: null, createdAt: AT, updatedAt: AT,
});
const person = (id: string, name: string) => ({ id, name, email: `${name.toLowerCase()}@example.com`, roleName: 'Technician', status: 'active' });
const part = (id: string, description: string) => ({
  id, ticketId: 'tk-1', description, partNumber: null, vendor: null, quantity: '1.00', unitPrice: '10.00', costBasis: null,
  isBillable: true, billingStatus: 'not_billed', notes: null, currencyCode: 'EUR',
});
const member = (deviceId: string) => ({
  deviceId, hostname: deviceId, displayName: null, osType: 'linux', osVersion: '1', agentVersion: '1', status: 'online', lastSeenAt: null,
});
const assignment = (id: string, policyName: string) => ({
  assignment: { id, configPolicyId: `pol-${id}`, level: 'site', targetId: SITE, priority: 0 }, policyName, policyStatus: 'active', policyOrgId: ORG,
});
const request = (id: string) => ({
  id, email: `${id}@acme.test`, name: id, source: 'self', status: 'pending', requestedAt: AT, lastRequestedAt: AT, expiresAt: LATER,
  decidedAt: null, decidedBy: null, portalUserId: null, accountExists: false, domainVerified: true, googleHostedDomain: null,
});
const deployKey = (id: string, name: string) => ({
  id, name, imageLabel: 'img', status: 'active', createdAt: AT, expiresAt: LATER, expired: false, maxUsage: 10, usageCount: 0, maxParked: 5,
  parkedCount: 2, revokedAt: null, rotatedFromId: null, lastUsedAt: null, lastUsedIp: null, sourceCidrs: null,
});
const scimToken = (id: string, label: string) => ({
  id, label, hint: 'SSSS', tenantId: ID, createdAt: AT, lastUsedAt: null, revokedAt: null, usable: true,
});

const PORTAL = `/orgs/organizations/${ORG}`;
const linked = {
  page: 'linked profiles',
  view: () => <DeviceLinkedProfilesTab deviceId="dev-1" />,
  reads: { '/devices/dev-1/link-group': { group: { id: 'g1', name: 'Dual boot' }, members: [member('dev-1'), member('dev-2'), member('dev-3')] } },
  reread: '/devices/dev-1/link-group',
  gone: noId('linked-profiles-tab'),
  cannotRead: () => screen.findByTestId('linked-profiles-error'),
};

const CASES: Case[] = [
  {
    page: 'users: removing a person',
    view: () => <UsersPage />,
    reads: { '/users/roles': { data: [] }, '/users': { data: [person(ID, 'Trevor'), person(KEPT, 'Tessa')] } },
    reread: '/users',
    change: ['DELETE', `/users/${ID}`],
    ask: () => rowAction('Trevor', 'Remove'),
    confirm: 'Remove',
    gone: noText('Trevor'),
    cannotRead: () => screen.findByText(/failed to (fetch|load) users/i),
  },
  {
    page: 'users: resetting MFA',
    view: () => <UsersPage />,
    reads: { '/users/roles': { data: [] }, '/users': { data: [{ ...person(ID, 'Trevor'), mfaEnabled: true }] } },
    reread: '/users',
    change: ['POST', `/users/${ID}/mfa/reset`],
    ask: () => rowAction('Trevor', 'Reset MFA'),
    confirm: /reset mfa/i,
    gone: () => {},
    cannotRead: () => screen.findByText(/failed to (fetch|load) users/i),
  },
  {
    page: 'PSA connections',
    view: () => <PsaConnectionsPage />,
    reads: {
      '/psa/tickets': { data: [], pagination: { total: 0 } },
      '/psa/connections': { data: [{ id: 'c1', provider: 'jira', name: 'Primary', status: 'active' }, { id: 'c2', provider: 'jira', name: 'Second', status: 'active' }] },
    },
    reread: '/psa/connections',
    change: ['DELETE', '/psa/connections/c1'],
    ask: () => rowAction('Primary', 'Delete'),
    confirm: 'Delete connection',
    gone: noText('Primary'),
    cannotRead: () => screen.findByText(/failed to (fetch|load).*connections/i),
  },
  {
    page: 'custom fields',
    view: () => <CustomFieldsPage />,
    reads: { '/custom-fields': { data: [field(ID, 'RAM type'), field(KEPT, 'Asset tag')] } },
    reread: '/custom-fields',
    change: ['DELETE', `/custom-fields/${ID}`],
    ask: () => rowAction('RAM type', 'Delete'),
    confirm: /delete field/i,
    gone: noText('RAM type'),
    cannotRead: () => screen.findByTestId('custom-fields-error'),
  },
  {
    page: 'enrollment keys',
    view: () => <EnrollmentKeyManager />,
    reads: { '/enrollment-keys': { data: [key(ID, 'Prod key'), key(KEPT, 'Test key')], pagination: { page: 1, limit: 50, total: 2 } } },
    reread: '/enrollment-keys',
    change: ['DELETE', `/enrollment-keys/${ID}`],
    ask: () => rowAction('Prod key', 'Delete'),
    confirm: 'Delete Key',
    gone: noText('Prod key'),
    cannotRead: () => screen.findByTestId('enrollment-keys-stale'),
  },
  {
    page: 'contacts',
    view: () => <ContactsCard orgId={ORG} />,
    reads: { [`${PORTAL}/contacts`]: { data: [contact(ID, 'Ada Byron'), contact(KEPT, 'Alan Turing')], pagination: { page: 1, limit: 25, total: 2 } } },
    reread: `${PORTAL}/contacts`,
    change: ['DELETE', `/orgs/contacts/${ID}`],
    ask: () => rowAction('Ada Byron', 'Delete: Ada Byron'),
    confirm: /delete/i,
    gone: noText('Ada Byron'),
    cannotRead: () => screen.findByTestId('org-contacts-load-error'),
  },
  {
    page: 'business hours',
    view: () => <BusinessHoursCard />,
    reads: { '/business-calendars': { data: [calendar(ID, 'Support hours'), calendar(KEPT, 'Night hours')] } },
    reread: '/business-calendars?',
    change: ['DELETE', `/business-calendars/${ID}`],
    ask: async () => { await pressId(`business-hours-select-${ID}`); await pressId('business-hours-delete'); },
    confirm: /delete/i,
    gone: noText('Support hours'),
    cannotRead: () => screen.findByTestId('business-hours-load-error'),
  },
  {
    page: 'work types',
    view: () => <WorkTypesCard />,
    reads: { '/billing-profiles/work-types': { workTypes: [{ id: ID, name: 'Remote', isActive: true }, { id: KEPT, name: 'On-site', isActive: true }] } },
    reread: '/billing-profiles/work-types',
    change: ['DELETE', `/billing-profiles/work-types/${ID}`],
    ask: () => pressId(`work-type-archive-${ID}`),
    confirm: /archive/i,
    gone: noId(`work-type-archive-${ID}`),
    kept: () => expect(screen.getByTestId(`work-type-archive-${KEPT}`)).toBeEnabled(),
    cannotRead: () => screen.findByTestId('work-types-load-error'),
  },
  {
    page: 'Gmail mailboxes',
    view: () => <GmailMailboxCard />,
    reads: { '/tickets/mailbox/connections': { connections: [mailbox('gmail', ID, 'one@acme.test'), mailbox('gmail', KEPT, 'two@acme.test')] } },
    reread: '/tickets/mailbox/connections',
    change: ['DELETE', `/tickets/mailbox/connections/${ID}`],
    ask: () => pressId('gmail-disconnect'),
    confirm: /disconnect/i,
    gone: noText('one@acme.test'),
    kept: () => expect(screen.getByTestId('gmail-disconnect')).toBeEnabled(),
    cannotRead: () => screen.findByTestId('gmail-load-error'),
  },
  {
    page: 'Microsoft 365 mailboxes',
    view: () => <M365MailboxCard />,
    reads: { '/tickets/mailbox/connections': { connections: [mailbox('m365', ID, 'one@acme.test'), mailbox('m365', KEPT, 'two@acme.test')] } },
    reread: '/tickets/mailbox/connections',
    change: ['DELETE', `/tickets/mailbox/connections/${ID}`],
    ask: async () => click((await screen.findAllByRole('button', { name: /disconnect/i }))[0]!),
    confirm: /disconnect/i,
    gone: noText('one@acme.test'),
    kept: () => expect(screen.getByRole('button', { name: /disconnect/i })).toBeEnabled(),
    cannotRead: () => screen.findByTestId('m365-mailbox-error'),
  },
  {
    page: 'IMAP mailboxes',
    view: () => <ImapMailboxCard />,
    reads: { '/tickets/mailbox/connections': { imapAvailable: true, connections: [mailbox('imap', ID, 'one@acme.test')] } },
    reread: '/tickets/mailbox/connections',
    change: ['DELETE', `/tickets/mailbox/connections/${ID}`],
    ask: () => press('Disable mailbox'),
    confirm: 'Disable mailbox',
    gone: () => {
      expect(screen.queryByRole('button', { name: 'Disable mailbox' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Edit connection' })).toBeEnabled();
    },
    cannotRead: () => screen.findByTestId('imap-mailbox-error'),
  },
  {
    page: 'deploy keys',
    view: () => <DeployKeysPanel />,
    reads: {
      '/pre-assignment/deploy-keys': {
        partnerId: 'p-1', deployKeys: [deployKey(ID, 'Front desk'), deployKey(KEPT, 'Back office')], holdingArea: { parkedCount: 4, parkedCap: 50 },
        enrollment: { switchEnabled: true, eligible: true, reason: null },
        limits: { maxTtlDays: 365, maxUsage: 1000, maxParked: 20, maxActivePerImage: 2, maxActivePerPartner: 50 },
      },
    },
    reread: '/pre-assignment/deploy-keys',
    change: ['POST', `/pre-assignment/deploy-keys/${ID}/revoke`],
    answer: { alreadyRevoked: false, expiry: { matched: 2, expired: 2, skipped: 0, failed: 0 } },
    ask: () => rowAction('Front desk', 'Revoke'),
    confirm: /revoke/i,
    gone: () => {
      expect(screen.getAllByTestId(`deploy-key-state-${ID}`)[0]).toHaveTextContent('Revoked');
      expect(screen.getAllByTestId(`deploy-key-state-${KEPT}`)[0]).toHaveTextContent('Active');
    },
    cannotRead: () => screen.findByTestId('deploy-keys-refresh-error'),
  },
  {
    page: 'device groups',
    view: () => <DeviceGroupsPage />,
    reads: {
      '/device-groups?': { data: [
        { id: ID, orgId: ORG, name: 'Kiosks', type: 'static', deviceCount: 0, deviceIds: [] },
        { id: KEPT, orgId: ORG, name: 'Spares', type: 'static', deviceCount: 0, deviceIds: [] },
      ] },
    },
    reread: '/device-groups?',
    change: ['DELETE', `/device-groups/${ID}`],
    ask: async () => click(within(await screen.findByTestId(`device-group-${ID}`)).getByRole('button', { name: 'Delete' })),
    confirm: /delete/i,
    gone: () => {
      noId(`device-group-${ID}`)();
      expect(screen.getByTestId(`device-group-${KEPT}`)).toBeInTheDocument();
    },
    cannotRead: () => screen.findByText(/failed to (fetch|load) device groups/i),
  },
  {
    ...linked,
    page: `${linked.page}: unlinking this device`,
    change: ['PATCH', '/devices/link-groups/g1'],
    ask: () => pressId('linked-profiles-unlink-self'),
    confirm: /unlink/i,
  },
  {
    ...linked,
    page: `${linked.page}: removing the group`,
    change: ['DELETE', '/devices/link-groups/g1'],
    ask: () => pressId('linked-profiles-dissolve'),
    confirm: /remove/i,
  },
  {
    page: 'policies of a site',
    view: () => <SitePoliciesTab site={{ id: SITE, orgId: ORG }} />,
    reads: {
      '/configuration-policies/assignments/target': { data: [assignment(ID, 'Baseline'), assignment(KEPT, 'Servers')] },
      '/configuration-policies?': { data: [] },
      [`/orgs/sites/${SITE}`]: { siteId: SITE, deviceCount: 0, rows: [] },
    },
    reread: '/configuration-policies/assignments/target',
    change: ['DELETE', `/configuration-policies/pol-${ID}/assignments/${ID}`],
    ask: () => rowAction('Baseline', 'Remove'),
    confirm: 'Remove',
    gone: noText('Baseline'),
    cannotRead: () => screen.findByTestId('site-policies-load-error'),
  },
  {
    page: 'parts of a ticket',
    view: () => <TicketPartsCard ticketId="tk-1" />,
    reads: { '/tickets/tk-1/parts': { data: [part(ID, 'SSD 1TB'), part(KEPT, 'Cable')] }, '/catalog': { data: [] } },
    reread: '/tickets/tk-1/parts',
    change: ['DELETE', `/tickets/parts/${ID}`],
    answer: { data: { id: ID } },
    ask: async () => click(within(await screen.findByTestId(`ticket-part-${ID}`)).getByRole('button', { name: /delete/i })),
    confirm: /delete/i,
    gone: noId(`ticket-part-${ID}`),
    cannotRead: () => screen.findByTestId('ticket-parts-error'),
  },
  {
    page: 'provisioning tokens',
    view: () => <ScimProvisioningPanel orgId={ORG} canEdit />,
    reads: {
      [`${PORTAL}/portal-scim`]: { data: {
        tenant: { proven: true, tenantId: ID }, baseUrl: 'https://api.example.com/scim', counts: { provisioned: 0, deactivated: 0 },
        tokens: [scimToken(ID, 'First token'), scimToken(KEPT, 'Second token')],
      } },
    },
    reread: `${PORTAL}/portal-scim`,
    change: ['DELETE', `${PORTAL}/portal-scim/tokens/${ID}`],
    ask: () => pressId('portal-scim-revoke'),
    confirm: /revoke/i,
    gone: noText(/First token/),
    cannotRead: () => screen.findByTestId('portal-scim-refresh-failed'),
  },
  {
    page: 'requests for portal access',
    view: () => <PortalAccessRequestsList orgId={ORG} />,
    reads: { [`${PORTAL}/portal-access-requests`]: { data: [request('ada'), request('bo')], hasMore: false } },
    reread: `${PORTAL}/portal-access-requests`,
    change: ['POST', `${PORTAL}/portal-access-requests/ada/deny`],
    ask: async () => click(within(await screen.findByTestId('portal-access-requests-list-table-row-ada')).getByRole('button', { name: /deny/i })),
    confirm: /deny/i,
    gone: () => {
      noId('portal-access-requests-list-table-row-ada')();
      expect(within(screen.getByTestId('portal-access-requests-list-table-row-bo')).getByRole('button', { name: /deny/i })).toBeEnabled();
    },
    cannotRead: () => screen.findByTestId('portal-access-requests-refresh-error'),
    closesOnPress: true,
  },
];

const fetchMock = vi.mocked(fetchWithAuth);
const toasts = (type: string) => vi.mocked(showToast).mock.calls.filter(([toast]) => toast.type === type);

let sent: string[];
/** How the reads that follow the change go: `waits` is a read that does not answer. */
let afterwards: 'waits' | 'fails';
let refuse: boolean;
/** Holds the answer to the change back while set. */
let hold: Promise<void> | null;

function serve({ reads, reread, change: [method, path], answer }: Pick<Case, 'reads' | 'reread' | 'change' | 'answer'>) {
  let changed = false;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const verb = init?.method ?? 'GET';
    if (verb !== 'GET') {
      sent.push(`${verb} ${url}`);
      expect(`${verb} ${url}`).toBe(`${method} ${path}`);
      await hold;
      if (refuse) return Response.json({ error: 'It is still in use.' }, { status: 409 });
      changed = true;
      return Response.json(answer ?? { success: true });
    }
    if (changed && url.startsWith(reread)) {
      if (afterwards === 'waits') return new Promise<Response>(() => {});
      return Response.json({ error: 'The list is out of reach.' }, { status: 503 });
    }
    const start = Object.keys(reads).find((prefix) => url.startsWith(prefix));
    return start ? Response.json(reads[start]) : Response.json({ data: [], total: 0 });
  });
}

async function open(c: Case) {
  serve(c);
  render(c.view());
  await c.ask();
  return within(await screen.findByRole('dialog'));
}
const confirmIn = (dialog: ReturnType<typeof within>, name: Case['confirm']) => dialog.getAllByRole('button', { name }).at(-1)!;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  window.location.hash = '';
  window.localStorage.clear();
  sent = [];
  afterwards = 'waits';
  refuse = false;
  hold = null;
  useAuthStore.setState({
    user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } as never,
    preferencesUnread: false,
  });
  useOrgStore.setState({
    currentOrgId: ORG, allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: ORG, partnerId: 'p-1', name: 'Acme Corp' }] as never,
  });
});

describe.each(CASES)('$page', (c) => {
  it('the question is gone once the change is done, though the list does not answer yet', async () => {
    const dialog = await open(c);
    fireEvent.click(confirmIn(dialog, c.confirm));
    await waitFor(() => expect(toasts('success')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    c.gone();
    c.kept?.();
    // The keyboard is somewhere on the page, not on nothing.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).not.toBeDisabled();
  });

  it('a list that then cannot be read says so itself; the change is told once, as done', async () => {
    afterwards = 'fails';
    const dialog = await open(c);
    fireEvent.click(confirmIn(dialog, c.confirm));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await c.cannotRead();
    c.gone();
    expect(toasts('success')).toHaveLength(1);
    expect(toasts('error')).toHaveLength(0);
  });

  it('a refused change says why, and can be sent again', async () => {
    refuse = true;
    const dialog = await open(c);
    fireEvent.click(confirmIn(dialog, c.confirm));
    await waitFor(() => expect(toasts('error')).toHaveLength(1));
    expect(toasts('success')).toHaveLength(0);
    if (c.closesOnPress) return;
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    refuse = false;
    await act(async () => {});
    fireEvent.click(confirmIn(within(screen.getByRole('dialog')), c.confirm));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toHaveLength(2);
  });

  it('a second press while the change is under way sends nothing', async () => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    const dialog = await open(c);
    const confirm = confirmIn(dialog, c.confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await act(async () => {});
    if (confirm.isConnected) fireEvent.click(confirm);
    await act(async () => { release(); });
    expect(sent).toHaveLength(1);
  });
});

const firstButton = (name: RegExp) => async () => click((await screen.findAllByRole('button', { name }))[0]!);
it.each([
  ['custom fields', [() => rowAction('RAM type', 'Delete'), () => rowAction('Asset tag', 'Delete')]],
  ['policies of a site', [() => rowAction('Baseline', 'Remove'), () => rowAction('Servers', 'Remove')]],
  ['Gmail mailboxes', [firstButton(/^disconnect$/i), firstButton(/^disconnect$/i)]],
  ['device groups', [firstButton(/^delete$/i), firstButton(/^delete$/i)]],
  ['work types', [firstButton(/^archive: /i), firstButton(/^archive: /i)]],
] as const)(
  '%s: a list read before a second change does not bring back what that change took out', async (page, asks) => {
    const c = CASES.find((one) => one.page === page)!;
    const answers: Array<() => void> = [];
    let changes = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method && init.method !== 'GET') { changes += 1; return Response.json({ success: true }); }
      const start = Object.keys(c.reads).find((prefix) => url.startsWith(prefix));
      const body = start ? c.reads[start] : { data: [], total: 0 };
      if (changes > 0 && url.startsWith(c.reread)) await new Promise<void>((resolve) => { answers.push(resolve); });
      return Response.json(body);
    });
    render(c.view());
    const list = () => document.body.textContent;
    for (const [i, ask] of asks.entries()) {
      await ask();
      const dialog = within(await screen.findByRole('dialog'));
      click(confirmIn(dialog, c.confirm));
      await waitFor(() => expect(answers).toHaveLength(i + 1));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    const shown = list();
    await act(async () => { answers[0]!(); });
    expect(list()).toBe(shown);
  },
);

describe('device groups', () => {
  const c = CASES.find((one) => one.page === 'device groups')!;
  const ask = async (id: string) => click(within(await screen.findByTestId(`device-group-${id}`)).getByRole('button', { name: 'Delete' }));

  it('the note that the groups could not be read goes once they were', async () => {
    afterwards = 'fails';
    fireEvent.click(confirmIn(await open(c), c.confirm));
    await c.cannotRead();
    const unchanged = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') return Response.json({ success: true });
      return String(input).startsWith('/device-groups?') ? Response.json({ data: [] }) : unchanged(input, init);
    });
    await ask(KEPT);
    fireEvent.click(confirmIn(within(await screen.findByRole('dialog')), c.confirm));
    await waitFor(() => expect(toasts('success')).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText(/failed to (fetch|load) device groups/i)).toBeNull());
  });

  it('a refusal for the former organization does not stand in a question of the new one', async () => {
    refuse = true;
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    fireEvent.click(confirmIn(await open(c), c.confirm));
    await waitFor(() => expect(sent).toHaveLength(1));
    act(() => useOrgStore.setState({ currentOrgId: OTHER_ORG }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await ask(KEPT);
    const dialog = await screen.findByRole('dialog');
    await act(async () => { release(); });
    await waitFor(() => expect(toasts('error')).toHaveLength(1));
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).queryByText(/still in use/)).toBeNull();
  });
});

it('accounting: a connection that was ended offers no Disconnect when its status cannot be read again', async () => {
  afterwards = 'fails';
  serve({
    reads: { '/accounting/quickbooks/': { count: 0, data: [] }, '/accounting/quickbooks': {
      status: 'connected', environment: 'production', pushMode: 'auto', connectedAt: AT, lastError: null, pullPayments: true, lastReconcileAt: null,
    } },
    reread: '/accounting/quickbooks',
    change: ['POST', '/accounting/quickbooks/disconnect'],
  });
  render(<AccountingConnectionPanel provider="quickbooks" />);
  await pressId('quickbooks-disconnect');
  await pressId('quickbooks-disconnect-confirm');
  expect(await screen.findByTestId('quickbooks-refresh-failed')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByTestId('quickbooks-disconnect')).toBeNull();
  expect(toasts('error')).toHaveLength(0);
});

describe('the organization is another one when the server answers', () => {
  const entra = (orgId: string) => `/orgs/organizations/${orgId}/portal-entra-tenant`;
  const tenant = { data: { tenantId: ID, state: 'proven', provenAt: AT, provenVia: 'proof_run', connectionTenantId: null, consentUrl: null } };
  const scim = CASES.find((c) => c.page === 'provisioning tokens')!;
  const contacts = CASES.find((c) => c.page === 'contacts')!;
  const onChanged = vi.fn();
  const moves = [
    {
      page: 'Microsoft tenant', of: (org: string) => <EntraTenantPanel orgId={org} onChanged={onChanged} />,
      c: { reads: { [entra(ORG)]: tenant, [entra(OTHER_ORG)]: tenant }, reread: '/none', change: ['DELETE', entra(ORG)] as Case['change'] },
      ask: () => pressId('entra-tenant-remove'), confirm: /remove/i, path: 'portal-entra-tenant',
    },
    {
      page: 'provisioning tokens', of: (org: string) => <ScimProvisioningPanel orgId={org} canEdit />,
      c: { ...scim, reads: { ...scim.reads, [`/orgs/organizations/${OTHER_ORG}/portal-scim`]: scim.reads[`${PORTAL}/portal-scim`] }, reread: '/none' },
      ask: scim.ask, confirm: scim.confirm, path: 'portal-scim',
    },
    {
      page: 'contacts', of: (org: string) => <ContactsCard orgId={org} onContactsChanged={onChanged} />,
      c: { ...contacts, reads: { ...contacts.reads, [`/orgs/organizations/${OTHER_ORG}/contacts`]: contacts.reads[`${PORTAL}/contacts`] }, reread: '/none' },
      ask: contacts.ask, confirm: contacts.confirm, path: 'contacts?',
    },
  ];

  it.each(moves)('$page: nothing of the former one is read or shown', async ({ of, c, ask, confirm, path }) => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    serve(c);
    const view = render(of(ORG));
    await ask();
    fireEvent.click(confirmIn(within(await screen.findByRole('dialog')), confirm));
    await waitFor(() => expect(sent).toHaveLength(1));
    view.rerender(of(OTHER_ORG));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(`${OTHER_ORG}/${path}`))).toBe(true));
    await act(async () => {});
    const reads = fetchMock.mock.calls.length;
    await act(async () => { release(); });
    await waitFor(() => expect(toasts('success')).toHaveLength(1));
    expect(fetchMock.mock.calls).toHaveLength(reads);
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
