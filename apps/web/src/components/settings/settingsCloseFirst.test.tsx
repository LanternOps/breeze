/**
 * The windows and questions of the settings pages when the server has answered
 * a change: the window goes, the row shows what was saved, the message appears,
 * and the list is read behind them. In each case here that read is held.
 */
import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
const account = vi.hoisted(() => ({
  user: { id: 'me', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] }, tokens: null, preferencesUnread: false,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  applyOrgId: (url: string) => url,
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select(account), { getState: () => account, subscribe: () => () => {} }),
}));
vi.mock('../shared/Toast', () => ({ showToast: mocks.showToast }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../lib/fetchAllOrganizations', () => ({ fetchAllOrganizationsFrom: async () => [{ id: 'org-1', name: 'Acme' }] }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', async (orig) => {
  const claims = { scope: 'organization', partnerId: null, orgId: 'org-1' };
  return {
    ...(await orig<typeof import('../../lib/authScope')>()),
    getJwtClaims: () => claims,
    useJwtClaims: () => ({ status: 'resolved', claims }),
  };
});
const orgScope = vi.hoisted(() => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => orgScope, getOrgScope: () => orgScope }));
vi.mock('../../stores/orgStore', () => {
  const store = { currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }], fetchOrganizations: vi.fn() };
  return { useOrgStore: Object.assign((select: (s: unknown) => unknown) => select(store), { getState: () => store }) };
});
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({
  ...(await orig<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: ReactNode }) => table,
}));

import ConnectedAppsList from './ConnectedAppsList';
import CustomFieldsPage from './CustomFieldsPage';
import GmailMailboxCard from './GmailMailboxCard';
import KnownGuestsSettings from './KnownGuestsSettings';
import OrgPortalUsersEditor from './OrgPortalUsersEditor';
import PartnerServicePrincipalsPage from './PartnerServicePrincipalsPage';
import SitesPage from './SitesPage';
import SsoProvidersPage from './SsoProvidersPage';
import TenantVariablesPage from './TenantVariablesPage';
import UsersPage from './UsersPage';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const at = '2026-08-01T00:00:00.000Z';

const field = (id: string, name: string) => ({
  id, name, orgId: 'org-1', partnerId: null, fieldKey: name.toLowerCase(), type: 'text', required: false, scriptWrite: false,
  defaultValue: null, deviceTypes: null, options: null, createdAt: at, updatedAt: at,
});
const provider = (id: string, name: string) => ({
  id, name, status: 'inactive', type: 'oidc', autoProvision: true, enforceSSO: false, createdAt: at,
  issuer: 'https://login.example.com', attributeMapping: { email: 'email', name: 'name' }, hasClientSecret: true, clientId: 'client',
});
const member = (id: string, name: string) => ({
  id, name, email: `${id}@example.com`, roleName: 'Admin', status: 'active', mfaProtected: true, orgAccess: 'all', orgIds: null,
});
const mailbox = (id: string) => ({
  id, provider: 'gmail', orgId: 'org-1', orgName: 'Acme', mailboxAddress: `${id}@example.com`, displayName: null, status: 'connected',
  lastPolledAt: null, lastMessageAt: null, gmailHandling: { label: null, archive: true, error: null },
});
const variable = (id: string, key: string) => ({
  id, key, value: 'before', isSecret: false, description: 'old words', ownerScope: 'organization', orgId: 'org-1', orgName: 'Acme', partnerId: null, createdAt: at, updatedAt: at,
});
const principalKey = (id: string, name: string) => ({
  id, name, keyPrefix: `brz_${id}`, status: 'active', expiresAt: null, rateLimit: 100, lastUsedAt: null,
});
const principal = (id: string, name: string) => ({
  id, name, description: null, status: 'active', scopes: ['devices:read'], expiresAt: null, sourceCidrs: [],
  owner: { id: 'me', name: 'Owner' }, keys: [principalKey(`${id}-k1`, 'First'), principalKey(`${id}-k2`, 'Second')],
});
const guest = (id: string, label: string) => ({ id, label, macAddress: `AA:BB:CC:DD:EE:0${id.slice(-1)}`, notes: null, createdAt: at });
const app = (id: string, name: string) => ({ client_id: id, client_name: name, created_at: at, last_used_at: null });
const portalUser = (id: string, over: object = {}) => ({
  id, email: `${id}@example.com`, name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, ...over,
});
const DISABLED_METHOD = { id: 'i1', provider: 'entra', disabledAt: at, disabledBlockers: ['entra_directory'], disabledReason: null, rearmSince: null };
const site = (id: string, name: string) => ({ id, name, orgId: 'org-1', orgName: 'Acme', timezone: 'UTC', deviceCount: 0 });

type User = ReturnType<typeof userEvent.setup>;
/** Keyboard only, so that the focus is where a person with keys has it. */
const press = async (user: User, control: HTMLElement) => {
  control.focus();
  await user.keyboard('{Enter}');
};
const byId = (id: string) => screen.getByTestId(id);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const inDialog = () => within(screen.getAllByRole('dialog').at(-1)!);
const fillProvider = async (user: User) => {
  await user.type(await screen.findByLabelText(/provider name/i), 'Alpha');
  await user.type(screen.getByLabelText(/^issuer/i), 'https://login.example.com');
  await user.type(screen.getByLabelText(/^client id/i), 'client');
  await user.type(screen.getByLabelText(/^client secret/i), 'words');
};
/** Writes over what is in a field. */
const write = async (user: User, control: HTMLElement, text: string) => {
  await user.clear(control);
  await user.type(control, text);
};
const throughMenu = (menu: string, item: string) => async (user: User) => {
  await press(user, byId(menu));
  await press(user, await screen.findByTestId(item));
};

interface Case {
  page: ReactElement;
  /** The address of the list, and what it holds first. */
  list: string;
  rows: unknown;
  /** The change, and the answer of the server to it. */
  change: [method: string, url: string];
  answer?: unknown;
  open: (user: User) => Promise<void>;
  /** Waits for it before anything is pressed. */
  ready: () => Promise<unknown>;
  submit: () => HTMLElement;
  message: string | RegExp;
  /** What the list shows before it is read again. */
  shown: () => void;
  /** What was typed, still there after a refusal. */
  typed?: () => void;
  /** What the list holds after the change. */
  after: () => unknown;
  /** Opens the same row again. */
  again?: () => HTMLElement;
  /** Where the focus is afterwards. */
  focus: () => HTMLElement;
}

const PORTAL = '/orgs/organizations/org-1/portal-users';
const SPS = '/partner-service-principals';
const CASES: Record<string, Case> = {
  'a custom field that is changed': {
    page: <CustomFieldsPage />, list: '/custom-fields', rows: { data: [field('f1', 'Rack'), field('f2', 'Shelf')] },
    change: ['PATCH', '/custom-fields/f1'], answer: { data: field('f1', 'Cabinet') },
    after: () => ({ data: [field('f1', 'Cabinet'), field('f2', 'Shelf')] }),
    ready: () => screen.findByRole('button', { name: 'Edit: Rack' }),
    open: async (user) => {
      await press(user, button('Edit: Rack'));
      await write(user, await screen.findByTestId('custom-field-name'), 'Cabinet');
    },
    submit: () => byId('custom-field-submit'), message: /updated/i,
    shown: () => expect(byId('custom-fields-table-row-f1')).toHaveTextContent('Cabinet'),
    typed: () => expect(byId('custom-field-name')).toHaveValue('Cabinet'),
    again: () => button('Edit: Cabinet'), focus: () => button('Edit: Cabinet'),
  },
  'a new custom field': {
    page: <CustomFieldsPage />, list: '/custom-fields', rows: { data: [field('f1', 'Rack')] },
    change: ['POST', '/custom-fields'], answer: { data: field('f2', 'Shelf') },
    after: () => ({ data: [field('f1', 'Rack'), field('f2', 'Shelf')] }),
    ready: () => screen.findByTestId('custom-field-add'),
    open: async (user) => {
      await press(user, byId('custom-field-add'));
      await write(user, await screen.findByTestId('custom-field-name'), 'Shelf');
    },
    submit: () => byId('custom-field-submit'), message: /created/i,
    shown: () => expect(byId('custom-fields-table-row-f2')).toHaveTextContent('Shelf'),
    typed: () => expect(byId('custom-field-name')).toHaveValue('Shelf'),
    focus: () => byId('custom-field-add'),
  },
  'a custom field that is deleted': {
    page: <CustomFieldsPage />, list: '/custom-fields', rows: { data: [field('f1', 'Rack'), field('f2', 'Shelf')] },
    change: ['DELETE', '/custom-fields/f1'],
    after: () => ({ data: [field('f2', 'Shelf')] }),
    ready: () => screen.findByTestId('custom-fields-menu-f1'),
    open: throughMenu('custom-fields-menu-f1', 'custom-fields-action-delete-f1'),
    submit: () => inDialog().getByRole('button', { name: /^Delete/ }), message: /deleted/i,
    shown: () => expect(screen.queryByTestId('custom-fields-table-row-f1')).toBeNull(),
    focus: () => byId('custom-fields-table-row-f2'),
  },
  'a sign-in provider that is changed': {
    page: <SsoProvidersPage />, list: '/sso/providers', rows: { data: [provider('p1', 'Alpha'), provider('p2', 'Bravo')] },
    change: ['PATCH', '/sso/providers/p1'], answer: { data: provider('p1', 'Omega') },
    after: () => ({ data: [provider('p1', 'Omega'), provider('p2', 'Bravo')] }),
    ready: () => screen.findByRole('button', { name: 'Edit: Alpha' }),
    open: async (user) => {
      await press(user, button('Edit: Alpha'));
      await write(user, await screen.findByDisplayValue('Alpha'), 'Omega');
    },
    submit: () => button('Save changes'), message: /Omega/,
    shown: () => expect(screen.getByText('Omega')).toBeInTheDocument(),
    typed: () => expect(screen.getByDisplayValue('Omega')).toBeInTheDocument(),
    again: () => button('Edit: Omega'), focus: () => button('Edit: Omega'),
  },
  'a new sign-in provider': {
    page: <SsoProvidersPage />, list: '/sso/providers', rows: { data: [] },
    change: ['POST', '/sso/providers'], answer: { data: provider('p1', 'Alpha') },
    ready: () => screen.findByText(/no SSO providers/i),
    after: () => ({ data: [provider('p1', 'Alpha')] }),
    open: async (user) => {
      await press(user, screen.getAllByRole('button', { name: 'Add provider' })[0]!);
      await fillProvider(user);
    },
    submit: () => button('Create provider'), message: /Alpha/,
    shown: () => expect(button('Edit: Alpha')).toBeInTheDocument(),
    focus: () => screen.getAllByRole('button', { name: 'Add provider' })[0]!,
  },
  'a sign-in provider that is deleted': {
    page: <SsoProvidersPage />, list: '/sso/providers', rows: { data: [provider('p1', 'Alpha'), provider('p2', 'Bravo')] },
    change: ['DELETE', '/sso/providers/p1'],
    after: () => ({ data: [provider('p2', 'Bravo')] }),
    ready: () => screen.findByRole('button', { name: 'Delete: Alpha' }),
    open: async (user) => press(user, button('Delete: Alpha')),
    submit: () => byId('sso-delete-confirm'), message: /Alpha/,
    shown: () => expect(screen.queryByText('Alpha')).toBeNull(),
    focus: () => button('Edit: Bravo'),
  },
  'the role of a user': {
    page: <UsersPage />, list: '/users', rows: { data: [member('u1', 'Tessa'), member('u2', 'Noor')] },
    change: ['POST', '/users/u1/role'],
    after: () => ({ data: [{ ...member('u1', 'Tessa'), roleName: 'Viewer' }, member('u2', 'Noor')] }),
    ready: () => screen.findByText('Tessa'),
    open: async (user) => {
      await press(user, screen.getByTestId('user-edit-u1'));
      await screen.findByRole('option', { name: 'Viewer' });
      await user.selectOptions(inDialog().getAllByRole('combobox')[0]!, 'role-b');
    },
    submit: () => button('Save changes'), message: /role/i,
    shown: () => expect(byId('users-table-row-u1')).toHaveTextContent('Viewer'),
    typed: () => expect(inDialog().getAllByRole('combobox')[0]).toHaveValue('role-b'),
    again: () => byId('user-edit-u1'), focus: () => byId('user-edit-u1'),
  },
  'a user who is removed': {
    page: <UsersPage />, list: '/users', rows: { data: [member('u1', 'Tessa'), member('u2', 'Noor')] },
    change: ['DELETE', '/users/u1'],
    after: () => ({ data: [member('u2', 'Noor')] }),
    ready: () => screen.findByText('Tessa'),
    open: throughMenu('user-menu-u1', 'user-remove-u1'),
    submit: () => byId('user-remove-confirm'), message: /Tessa/,
    shown: () => expect(screen.queryByText('Tessa')).toBeNull(),
    focus: () => byId('users-table-row-u2'),
  },
  'how a mailbox marks its mail': {
    page: <GmailMailboxCard />, list: '/tickets/mailbox/connections', rows: { connections: [mailbox('m1')] },
    change: ['PATCH', '/tickets/mailbox/connections/m1/gmail-handling'],
    answer: { ok: true, gmailHandling: { label: 'Done', archive: true, error: null, errorAt: null } },
    after: () => ({ connections: [{ ...mailbox('m1'), gmailHandling: { label: 'Done', archive: true, error: null } }] }),
    ready: () => screen.findByTestId('gmail-handling-edit'),
    open: async (user) => {
      await press(user, byId('gmail-handling-edit'));
      await write(user, byId('gmail-handling-label'), 'Done');
    },
    submit: () => byId('gmail-handling-save'), message: /saved/i,
    shown: () => expect(byId('gmail-handling-summary')).toHaveTextContent('Done'),
    typed: () => expect(byId('gmail-handling-label')).toHaveValue('Done'),
    again: () => byId('gmail-handling-edit'), focus: () => byId('gmail-handling-edit'),
  },
  'a mailbox that is disconnected': {
    page: <GmailMailboxCard />, list: '/tickets/mailbox/connections', rows: { connections: [mailbox('m1'), mailbox('m2')] },
    change: ['DELETE', '/tickets/mailbox/connections/m1'],
    after: () => ({ connections: [mailbox('m2')] }),
    ready: () => screen.findAllByTestId('gmail-disconnect'),
    open: async (user) => press(user, screen.getAllByTestId('gmail-disconnect')[0]!),
    submit: () => byId('gmail-disconnect-confirm'), message: /disconnected/i,
    shown: () => expect(screen.queryByText('m1@example.com')).toBeNull(),
    focus: () => screen.getByRole('heading', { name: 'Google Workspace support mailbox' }),
  },
  'a variable that is changed': {
    page: <TenantVariablesPage />, list: '/tenant-variables', rows: { data: [variable('v1', 'first'), variable('v2', 'second')] },
    change: ['PUT', '/tenant-variables/v1'], answer: { data: { ...variable('v1', 'first'), description: 'new words', orgName: null } },
    after: () => ({ data: [{ ...variable('v1', 'first'), description: 'new words' }, variable('v2', 'second')] }),
    ready: () => screen.findByTestId('tenant-variables-inline-edit-v1'),
    open: async (user) => {
      await press(user, byId('tenant-variables-inline-edit-v1'));
      await write(user, await screen.findByTestId('tenant-variable-description-input'), 'new words');
    },
    submit: () => byId('tenant-variable-save'), message: /saved/i,
    shown: () => expect(byId('tenant-variables-table-row-v1')).toHaveTextContent('new words'),
    typed: () => expect(byId('tenant-variable-description-input')).toHaveValue('new words'),
    again: () => byId('tenant-variables-inline-edit-v1'), focus: () => byId('tenant-variables-inline-edit-v1'),
  },
  'a new variable': {
    page: <TenantVariablesPage />, list: '/tenant-variables', rows: { data: [variable('v1', 'first')] },
    change: ['POST', '/tenant-variables'], answer: { data: { ...variable('v2', 'second'), orgName: null } },
    ready: () => screen.findByTestId('tenant-variable-create-button'),
    after: () => ({ data: [variable('v1', 'first'), variable('v2', 'second')] }),
    open: async (user) => {
      await press(user, byId('tenant-variable-create-button'));
      await user.type(await screen.findByTestId('tenant-variable-key-input'), 'second');
      await user.type(byId('tenant-variable-value-input'), 'words');
    },
    submit: () => byId('tenant-variable-save'), message: /saved/i,
    shown: () => expect(byId('tenant-variables-table-row-v2')).toHaveTextContent('second'),
    typed: () => expect(byId('tenant-variable-value-input')).toHaveValue('words'),
    focus: () => byId('tenant-variable-create-button'),
  },
  'a variable that becomes a secret': {
    page: <TenantVariablesPage />, list: '/tenant-variables', rows: { data: [variable('v1', 'first')] },
    change: ['PUT', '/tenant-variables/v1'], answer: { data: { ...variable('v1', 'first'), isSecret: true, value: null, orgName: null } },
    ready: () => screen.findByTestId('tenant-variables-inline-edit-v1'),
    after: () => ({ data: [{ ...variable('v1', 'first'), isSecret: true, value: null }] }),
    open: async (user) => {
      await press(user, byId('tenant-variables-inline-edit-v1'));
      await user.click(await screen.findByTestId('tenant-variable-secret-toggle'));
    },
    submit: () => byId('tenant-variable-save'), message: /saved/i,
    shown: () => {
      expect(byId('tenant-variable-secret-mask')).toBeInTheDocument();
      expect(screen.queryByText('before')).toBeNull();
    },
    focus: () => byId('tenant-variables-inline-edit-v1'),
  },
  'a variable that is deleted': {
    page: <TenantVariablesPage />, list: '/tenant-variables', rows: { data: [variable('v1', 'first'), variable('v2', 'second')] },
    change: ['DELETE', '/tenant-variables/v1'],
    after: () => ({ data: [variable('v2', 'second')] }),
    ready: () => screen.findByTestId('tenant-variables-menu-v1'),
    open: throughMenu('tenant-variables-menu-v1', 'tenant-variables-action-delete-v1'),
    submit: () => inDialog().getByRole('button', { name: /^Delete/ }), message: /deleted/i,
    shown: () => expect(screen.queryByTestId('tenant-variables-table-row-v1')).toBeNull(),
    focus: () => byId('tenant-variables-table-row-v2'),
  },
  'a service principal that is changed': {
    page: <PartnerServicePrincipalsPage />, list: SPS, rows: { data: [principal('s1', 'Backup'), principal('s2', 'Reports')] },
    change: ['PATCH', `${SPS}/s1`], answer: { data: { id: 's1', name: 'Archive', createdBy: 'me' } },
    after: () => ({ data: [principal('s1', 'Archive'), principal('s2', 'Reports')] }),
    ready: () => screen.findByTestId('edit-principal-s1'),
    open: async (user) => {
      await press(user, byId('edit-principal-s1'));
      await write(user, screen.getByDisplayValue('Backup'), 'Archive');
    },
    submit: () => byId('save-principal'), message: /updated/i,
    shown: () => {
      expect(screen.getByRole('heading', { name: 'Archive' })).toBeInTheDocument();
      // Not in the answer, and still there.
      expect(byId('principal-owner-s1')).toHaveTextContent('Owner');
      expect(byId('revoke-key-s1-k1')).toBeInTheDocument();
    },
    typed: () => expect(screen.getByDisplayValue('Archive')).toBeInTheDocument(),
    again: () => byId('edit-principal-s1'), focus: () => byId('edit-principal-s1'),
  },
  'a service principal that is disabled': {
    page: <PartnerServicePrincipalsPage />, list: SPS, rows: { data: [principal('s1', 'Backup')] },
    change: ['PATCH', `${SPS}/s1`], answer: { data: { id: 's1', status: 'disabled' } },
    after: () => ({ data: [{ ...principal('s1', 'Backup'), status: 'disabled' }] }),
    ready: () => screen.findByTestId('disable-principal-s1'),
    open: async (user) => press(user, byId('disable-principal-s1')),
    submit: () => byId('confirm-principal-action'), message: /disabled/i,
    shown: () => expect(byId('enable-principal-s1')).toBeEnabled(),
    focus: () => screen.getByRole('heading', { name: 'Backup' }).closest<HTMLElement>('[data-focus-row]')!,
  },
  'a key that is revoked': {
    page: <PartnerServicePrincipalsPage />, list: SPS, rows: { data: [principal('s1', 'Backup')] },
    change: ['DELETE', `${SPS}/s1/keys/s1-k1`],
    after: () => ({ data: [{ ...principal('s1', 'Backup'), keys: [{ ...principalKey('s1-k1', 'First'), status: 'revoked' }, principalKey('s1-k2', 'Second')] }] }),
    ready: () => screen.findByTestId('revoke-key-s1-k1'),
    open: async (user) => press(user, byId('revoke-key-s1-k1')),
    submit: () => byId('confirm-principal-action'), message: /revoked/i,
    shown: () => expect(screen.queryByTestId('revoke-key-s1-k1')).toBeNull(),
    focus: () => screen.getByRole('heading', { name: 'Backup' }).closest<HTMLElement>('[data-focus-row]')!,
  },
  'a guest that is removed': {
    page: <KnownGuestsSettings />, list: '/partner/known-guests', rows: { data: [guest('g1', 'Laptop'), guest('g2', 'Tablet')] },
    change: ['DELETE', '/partner/known-guests/g1'],
    after: () => ({ data: [guest('g2', 'Tablet')] }),
    ready: () => screen.findByRole('button', { name: 'Remove: Laptop' }),
    open: async (user) => press(user, button('Remove: Laptop')),
    submit: () => byId('known-guests-remove-confirm'), message: /removed/i,
    shown: () => expect(screen.queryByText('Laptop')).toBeNull(),
    focus: () => button('Remove: Tablet'),
  },
  'a connected app that is revoked': {
    page: <ConnectedAppsList />, list: '/settings/connected-apps', rows: { clients: [app('c1', 'Desk'), app('c2', 'Lamp')] },
    change: ['DELETE', '/settings/connected-apps/c1'],
    after: () => ({ clients: [app('c2', 'Lamp')] }),
    ready: () => screen.findByRole('button', { name: 'Revoke: Desk' }),
    open: async (user) => press(user, button('Revoke: Desk')),
    submit: () => inDialog().getByRole('button', { name: 'Revoke' }), message: /Desk/,
    shown: () => expect(screen.queryByText('Desk')).toBeNull(),
    focus: () => button('Revoke: Lamp'),
  },
  'a portal user who is invited': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a')] },
    change: ['POST', `${PORTAL}/invite`], answer: { data: { id: 'b' }, emailSent: true },
    after: () => ({ data: [portalUser('a'), portalUser('b', { status: 'invited', effectiveStatus: 'pending_setup' })] }),
    ready: () => screen.findByTestId('portal-users-invite-open'),
    open: async (user) => {
      await press(user, byId('portal-users-invite-open'));
      await user.type(await screen.findByTestId('portal-users-invite-email'), 'b@example.com');
    },
    submit: () => byId('portal-users-invite-submit'), message: /sent/i,
    shown: () => expect(byId('portal-users-table-row-a')).toBeInTheDocument(),
    typed: () => expect(byId('portal-users-invite-email')).toHaveValue('b@example.com'),
    focus: () => byId('portal-users-invite-open'),
  },
  'a portal user who is disabled': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL,
    rows: { data: [portalUser('a', { status: 'invited', effectiveStatus: 'pending_setup', inviteMail: 'not_sent' }), portalUser('b')] },
    change: ['PATCH', `${PORTAL}/a`], answer: { data: { id: 'a', status: 'disabled' } },
    after: () => ({ data: [portalUser('a', { status: 'disabled', effectiveStatus: 'disabled', disabledBy: 'msp' }), portalUser('b')] }),
    ready: () => screen.findByTestId('portal-users-menu-a'),
    open: throughMenu('portal-users-menu-a', 'portal-users-action-disable-a'),
    submit: () => byId('portal-user-disable-confirm'), message: /disabled/i,
    shown: () => {
      expect(byId('portal-user-status-a')).toHaveTextContent('Disabled');
      expect(screen.queryByTestId('portal-user-invite-mail-a')).toBeNull();
      expect(byId('portal-user-disabled-by-a')).toHaveTextContent('Disabled by your team');
    },
    focus: () => byId('portal-users-menu-a'),
  },
  'a portal user who is removed': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a'), portalUser('b')] },
    change: ['DELETE', `${PORTAL}/a`],
    after: () => ({ data: [portalUser('b')] }),
    ready: () => screen.findByTestId('portal-users-menu-a'),
    open: throughMenu('portal-users-menu-a', 'portal-users-action-delete-a'),
    submit: () => byId('portal-user-delete-confirm'), message: /removed/i,
    shown: () => expect(screen.queryByTestId('portal-users-table-row-a')).toBeNull(),
    focus: () => byId('portal-users-table-row-b'),
  },
  'a sign-in method that is restored': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a', { identities: [DISABLED_METHOD] })] },
    change: ['POST', `${PORTAL}/a/identities/i1/restore`], answer: { data: { accountStatus: 'active', blockersCleared: 1 } },
    ready: () => screen.findByTestId('portal-user-identity-restore-i1'),
    after: () => ({ data: [portalUser('a', { identities: [{ ...DISABLED_METHOD, disabledAt: null, disabledBlockers: [] }] })] }),
    open: async (user) => press(user, byId('portal-user-identity-restore-i1')),
    submit: () => byId('portal-user-restore-confirm'), message: /./,
    shown: () => {
      expect(screen.queryByTestId('portal-user-identity-restore-i1')).toBeNull();
      expect(byId('portal-user-badge-entra-a')).toBeInTheDocument();
    },
    focus: () => byId('portal-users-table-row-a'),
  },
  'a sign-in method that is removed': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a', { identities: [DISABLED_METHOD] })] },
    change: ['DELETE', `${PORTAL}/a/identities/i1`], answer: { data: { identityId: 'i1' } },
    ready: () => screen.findByTestId('portal-user-identity-remove-i1'),
    after: () => ({ data: [portalUser('a', { identities: [] })] }),
    open: async (user) => press(user, byId('portal-user-identity-remove-i1')),
    submit: () => byId('portal-user-identity-remove-confirm'), message: /./,
    shown: () => expect(screen.queryByTestId('identity-directory-disabled-i1')).toBeNull(),
    focus: () => byId('portal-users-table-row-a'),
  },
  'a new site': {
    page: <SitesPage />, list: '/orgs/sites?', rows: { data: [site('x1', 'Harbour')] },
    change: ['POST', '/orgs/sites'], answer: site('x2', 'Hill'),
    after: () => ({ data: [site('x1', 'Harbour'), site('x2', 'Hill')] }),
    ready: () => screen.findByTestId('sites-list-table-row-x1'),
    open: async (user) => {
      await press(user, byId('sites-add-button'));
      await user.type(await screen.findByLabelText('Site name'), 'Hill');
    },
    submit: () => byId('site-form-submit'), message: /Hill/,
    shown: () => expect(byId('sites-list-table-row-x2')).toHaveTextContent('Hill'),
    typed: () => expect(screen.getByLabelText('Site name')).toHaveValue('Hill'),
    focus: () => byId('sites-add-button'),
  },
  'a site that is deleted': {
    page: <SitesPage />, list: '/orgs/sites?', rows: { data: [site('x1', 'Harbour'), site('x2', 'Hill')] },
    change: ['DELETE', '/orgs/sites/x1'],
    after: () => ({ data: [site('x2', 'Hill')] }),
    ready: () => screen.findByTestId('sites-list-table-row-x1'),
    open: throughMenu('sites-list-menu-x1', 'sites-list-action-delete-x1'),
    submit: () => byId('site-delete-confirm'), message: /Harbour/,
    shown: () => expect(screen.queryByTestId('sites-list-table-row-x1')).toBeNull(),
    focus: () => byId('sites-list-table-row-x2'),
  },
};

/** Reads of the list; each after the first is held until `readAgain`. */
let reads: number;
let changed: boolean;
let answerChange: (answer: Response) => Promise<void>;
let readAgain: (answer: Response) => Promise<void>;

type Served = Pick<Case, 'list' | 'rows' | 'change' | 'answer'>;
function serve({ list, rows, change: [method, url], answer: saved }: Served) {
  reads = 0;
  changed = false;
  const change = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  answerChange = (answer) => act(async () => { changed = answer.ok; change.resolve(answer); });
  readAgain = (answer) => act(async () => { second.resolve(answer); });
  mocks.fetchWithAuth.mockImplementation(async (to: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET') return to === url && init!.method === method ? change.promise : json({ data: {} });
    if (list.endsWith('?') ? to.startsWith(list) : to === list) {
      reads += 1;
      return reads === 1 ? json(rows) : second.promise;
    }
    if (to === '/users/roles') return json({ data: [{ id: 'role-a', name: 'Admin', scope: 'partner' }, { id: 'role-b', name: 'Viewer', scope: 'partner' }] });
    if (to.endsWith('/usage')) return json({ data: { scripts: [], totalScripts: 0 } });
    // One row by itself is read anew, so it holds what was saved.
    if (changed && to === url) return json(saved);
    const found = (rows as { data?: { id: string }[] }).data?.find(({ id }) => to === `${list}/${id}`);
    return json({ data: found ?? [] });
  });
}
const changes = ({ change: [method, url] }: Served) =>
  mocks.fetchWithAuth.mock.calls.filter(([to, init]) => to === url && init?.method === method);
const messages = (type: string) => mocks.showToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === type);
const windows = () => [...screen.queryAllByRole('dialog'), ...screen.queryAllByTestId('gmail-handling-form')];

async function open(it: Case) {
  serve(it);
  const user = userEvent.setup();
  render(it.page);
  await it.ready();
  await it.open(user);
  await waitFor(() => expect(windows()).toHaveLength(1));
  return user;
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings');
  mocks.fetchWithAuth.mockReset();
  mocks.showToast.mockReset();
});

// A read that never ends would be shared with the page of the next case.
afterEach(async () => { await readAgain(json({ data: [] })); });

describe.each(Object.entries(CASES))('%s', (_name, it_) => {
  it('closes its window and says so while the list is still being read', async () => {
    const user = await open(it_);
    await press(user, it_.submit());
    expect(windows()).toHaveLength(1);
    await answerChange(json(it_.answer ?? { success: true }));

    expect(windows()).toHaveLength(0);
    it_.shown();
    expect(messages('success')).toEqual([expect.objectContaining({ message: expect.stringMatching(it_.message) })]);
    expect(reads).toBe(2);
    expect(document.querySelector('[data-state-loading], .animate-spin')).toBeNull();
    expect(document.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
  });
});

describe.each(Object.entries(CASES))('%s', (_name, it_) => {
  it('keeps the window, its text and the reason when the server refuses, and sends a second press nothing', async () => {
    const user = await open(it_);
    // Its name can change while it is on its way.
    const submit = it_.submit();
    await press(user, submit);
    await user.keyboard('{Enter}');
    await user.click(submit);
    expect(changes(it_)).toHaveLength(1);
    await answerChange(json({ error: 'Refused by the server' }, 409));

    expect(windows()).toHaveLength(1);
    it_.typed?.();
    expect(messages('success')).toHaveLength(0);
    const inWindow = screen.queryByText('Refused by the server') !== null;
    expect(inWindow || messages('error').length === 1).toBe(true);
    expect(reads).toBe(1);
    // It can be sent again.
    await press(user, it_.submit());
    expect(changes(it_)).toHaveLength(2);
  });
});

describe.each(Object.entries(CASES))('%s', (_name, it_) => {
  it('gives the focus back to its button, or to the next row, also when the list was read again', async () => {
    const user = await open(it_);
    await press(user, it_.submit());
    await answerChange(json(it_.answer ?? { success: true }));
    const inPlace = () => expect(it_.focus()).toContainElement(document.activeElement as HTMLElement);
    await waitFor(inPlace);
    // The server sends what the list shows already.
    await readAgain(json(it_.after()));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    inPlace();
  });
});

describe.each(Object.entries(CASES).filter(([, { again }]) => again))('%s', (_name, it_) => {
  it('opens again at once with the saved values, not with those from before', async () => {
    const user = await open(it_);
    await press(user, it_.submit());
    await answerChange(json(it_.answer ?? { success: true }));
    await press(user, it_.again!());
    await waitFor(() => expect(windows()).toHaveLength(1));
    it_.typed!();
    expect(reads).toBe(2);
  });
});

/** The pressed control belongs to a row or to the page, and no window is open. */
type Direct = Pick<Case, 'page' | 'list' | 'rows' | 'change' | 'answer' | 'ready' | 'message' | 'shown'> & {
  control: () => HTMLElement;
  before?: (user: User) => Promise<void>;
  /** Free again while the list is read, if it is still there. */
  free?: () => void;
  tone?: string;
};
const DIRECT: Record<string, Direct> = {
  'a sign-in provider that is activated': {
    page: <SsoProvidersPage />, list: '/sso/providers', rows: { data: [provider('p1', 'Alpha'), provider('p2', 'Bravo')] },
    change: ['POST', '/sso/providers/p1/status'], answer: { data: { status: 'active' } },
    ready: () => screen.findByRole('button', { name: 'Activate: Alpha' }),
    control: () => button('Activate: Alpha'), message: /Alpha/,
    shown: () => expect(button('Deactivate: Alpha')).toHaveAttribute('aria-disabled', 'false'),
  },
  'a guest that is added': {
    page: <KnownGuestsSettings />, list: '/partner/known-guests', rows: { data: [guest('g1', 'Laptop')] },
    change: ['POST', '/partner/known-guests'], answer: { data: guest('g2', 'Tablet') },
    ready: () => screen.findByText('Laptop'),
    before: async (user) => {
      await user.type(byId('known-guests-mac'), 'AA:BB:CC:DD:EE:02');
      await user.type(byId('known-guests-label'), 'Tablet');
    },
    control: () => byId('known-guests-add'), message: /added/i,
    shown: () => expect(screen.getByText('Tablet')).toBeInTheDocument(),
    free: () => expect(byId('known-guests-add')).not.toHaveAttribute('aria-disabled'),
  },
  'a mailbox that is connected again': {
    page: <GmailMailboxCard />, list: '/tickets/mailbox/connections', rows: { connections: [{ ...mailbox('m1'), status: 'reauth_required' }] },
    change: ['POST', '/tickets/mailbox/connect/gmail'], answer: { connectionId: 'm1', status: 'connected' },
    ready: () => screen.findByTestId('gmail-reconnect'),
    control: () => byId('gmail-reconnect'), message: /connected/i,
    shown: () => expect(byId('gmail-status')).toHaveTextContent('Connected'),
    free: () => expect(byId('gmail-disconnect')).toBeEnabled(),
  },
  'a service principal that is enabled': {
    page: <PartnerServicePrincipalsPage />, list: SPS, rows: { data: [{ ...principal('s1', 'Backup'), status: 'disabled' }] },
    change: ['PATCH', `${SPS}/s1`], answer: { data: { id: 's1', status: 'active' } },
    ready: () => screen.findByTestId('enable-principal-s1'),
    control: () => byId('enable-principal-s1'), message: /enabled/i,
    shown: () => expect(byId('disable-principal-s1')).toBeEnabled(),
  },
  'a portal user who is invited again': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a', { status: 'invited', effectiveStatus: 'pending_setup' })] },
    change: ['POST', `${PORTAL}/a/resend-invite`], answer: { data: { id: 'a' }, emailSent: true },
    ready: () => screen.findByTestId('portal-users-inline-resend-a'),
    control: () => byId('portal-users-inline-resend-a'), message: /sent/i,
    shown: () => expect(byId('portal-user-status-a')).toBeInTheDocument(),
    free: () => expect(byId('portal-users-inline-resend-a')).not.toHaveAttribute('aria-disabled', 'true'),
  },
  'a portal user who is enabled': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a', { status: 'disabled', effectiveStatus: 'disabled' })] },
    // Without a way to sign in the account is invited again, not active.
    change: ['PATCH', `${PORTAL}/a`], answer: { data: { id: 'a', status: 'invited' } },
    ready: () => screen.findByTestId('portal-users-inline-enable-a'),
    control: () => byId('portal-users-inline-enable-a'), message: /./,
    shown: () => expect(byId('portal-users-inline-resend-a')).not.toHaveAttribute('aria-disabled', 'true'),
  },
  'every open portal invitation': {
    page: <OrgPortalUsersEditor orgId="org-1" />, list: PORTAL, rows: { data: [portalUser('a', { status: 'invited', effectiveStatus: 'pending_setup' })] },
    change: ['POST', `${PORTAL}/bulk-invite`], answer: { data: [{ emailSent: true }] },
    ready: () => screen.findByTestId('portal-users-bulk-invite'),
    control: () => byId('portal-users-bulk-invite'), message: /./,
    shown: () => expect(byId('portal-user-status-a')).toBeInTheDocument(),
    free: () => expect(byId('portal-users-bulk-invite')).not.toHaveAttribute('aria-disabled'),
  },
};

describe.each(Object.entries(DIRECT))('%s', (_name, it_) => {
  const start = async () => {
    serve(it_);
    const user = userEvent.setup();
    render(it_.page);
    await it_.ready();
    await it_.before?.(user);
    return user;
  };

  it('is sent once, and the page is free while the list is still being read', async () => {
    const user = await start();
    await press(user, it_.control());
    await press(user, it_.control());
    expect(changes(it_)).toHaveLength(1);
    await answerChange(json(it_.answer));

    it_.shown();
    it_.free?.();
    expect(messages('success')).toEqual([expect.objectContaining({ message: expect.stringMatching(it_.message) })]);
    expect(reads).toBe(2);
    expect(document.querySelector('[data-state-loading], .animate-spin')).toBeNull();
  });
});

describe('a secret that is shown once', () => {
  const ONE_TIME = 'one-time-value';
  const keyShown = () => screen.queryByText(ONE_TIME);
  const issue: Served = { list: SPS, rows: { data: [principal('s1', 'Backup')] }, change: ['POST', `${SPS}/s1/keys`] };
  const rotate: Served = { ...issue, change: ['POST', `${SPS}/s1/keys/s1-k1/rotate`] };
  const rows = { data: [principal('s1', 'Renamed')] };

  const show = async (served: Served) => {
    serve(served);
    const user = userEvent.setup();
    render(<PartnerServicePrincipalsPage />);
    await screen.findByTestId('issue-key-s1');
    if (served === issue) {
      await press(user, byId('issue-key-s1'));
      await user.type(screen.getByLabelText('Key name'), 'Third');
      await press(user, byId('confirm-issue-key'));
    } else {
      await press(user, byId('rotate-key-s1-k1'));
      await press(user, byId('confirm-principal-action'));
    }
    await answerChange(json({ keyId: 'new', key: ONE_TIME, keyPrefix: 'brz_new' }, 201));
    return user;
  };

  it.each([
    ['issued', 'was read', issue, json(rows)],
    ['issued', 'could not be read', issue, json({ error: 'down' }, 500)],
    ['rotated', 'was read', rotate, json(rows)],
    ['rotated', 'could not be read', rotate, json({ error: 'down' }, 500)],
  ])('a key that was %s is there at once, and stays when the list %s', async (_how, _read, served, answer) => {
    const user = await show(served);
    expect(keyShown()).toBeInTheDocument();
    expect(windows()).toHaveLength(1);
    expect(reads).toBe(2);
    await readAgain(answer);
    await user.keyboard('{Escape}');
    expect(keyShown()).toBeInTheDocument();
    await press(user, byId('close-key-reveal'));
    expect(keyShown()).toBeNull();
  });

  it('an invitation link stays until it is closed, whatever the read behind it brings', async () => {
    const link = 'https://app.example.com/accept-invite?token=once';
    serve({ list: '/users', rows: { data: [{ ...member('u1', 'Tessa'), status: 'invited' }] }, change: ['POST', '/users/resend-invite'] });
    const user = userEvent.setup();
    render(<UsersPage />);
    await screen.findByText('Tessa');
    await throughMenu('user-menu-u1', 'user-resend-invite-u1')(user);
    await answerChange(json({ success: true, inviteEmailSent: false, inviteUrl: link }));
    expect(reads).toBe(2);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ duration: 0 }));
    expect(JSON.stringify(mocks.showToast.mock.calls[0])).toContain(link);
    await readAgain(json({ error: 'down' }, 500));
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
  });
});

describe('a service principal that just got a new key', () => {
  const issued = principalKey('s1-k3', 'Third');
  const start = async () => {
    serve({ list: SPS, rows: { data: [principal('s1', 'Backup'), principal('s2', 'Reports')] }, change: ['POST', `${SPS}/s1/keys`] });
    const user = userEvent.setup();
    render(<PartnerServicePrincipalsPage />);
    await press(user, await screen.findByTestId('issue-key-s1'));
    await user.type(screen.getByLabelText('Key name'), 'Third');
    await press(user, byId('confirm-issue-key'));
    await answerChange(json({ key: 'one-time-value' }, 201));
    await press(user, byId('close-key-reveal'));
    return user;
  };

  it('asks about Disable when its keys were read, so that the question names every one', async () => {
    const user = await start();
    await press(user, byId('disable-principal-s1'));
    expect(windows()).toHaveLength(0);
    await readAgain(json({ data: [{ ...principal('s1', 'Backup'), keys: [...principal('s1', '').keys, issued] }] }));
    expect(byId('principal-action-dialog')).toHaveTextContent('First, Second, Third');
  });

  it('keeps no other service principal waiting', async () => {
    const user = await start();
    await press(user, byId('disable-principal-s2'));
    expect(byId('principal-action-dialog')).toHaveTextContent('Reports');
  });

  it('asks with the keys that are there when they could not be read again, and the page says so', async () => {
    const user = await start();
    await press(user, byId('disable-principal-s1'));
    expect(windows()).toHaveLength(0);
    await readAgain(json({ error: 'down' }, 500));
    expect(byId('principal-action-dialog')).toHaveTextContent('First, Second');
    expect(byId('service-principals-error')).toBeInTheDocument();
    await press(user, inDialog().getByRole('button', { name: 'Cancel' }));
    expect(windows()).toHaveLength(0);
    // The next press asks at once: it waits for no other read.
    await press(user, byId('disable-principal-s1'));
    expect(byId('principal-action-dialog')).toHaveTextContent('First, Second');
    expect(reads).toBe(2);
  });

  it('asks only what was pressed last when the read fails', async () => {
    const user = await start();
    await press(user, byId('disable-principal-s1'));
    await press(user, byId('edit-principal-s2'));
    await readAgain(json({ error: 'down' }, 500));
    expect(windows()).toHaveLength(1);
    expect(byId('principal-dialog')).toBeInTheDocument();
  });
});

describe('a key that cannot be rotated', () => {
  it('keeps the question, and shows no key', async () => {
    const served: Served = { list: SPS, rows: { data: [principal('s1', 'Backup')] }, change: ['POST', `${SPS}/s1/keys/s1-k1/rotate`] };
    serve(served);
    const user = userEvent.setup();
    render(<PartnerServicePrincipalsPage />);
    await press(user, await screen.findByTestId('rotate-key-s1-k1'));
    const confirm = byId('confirm-principal-action');
    await press(user, confirm);
    await user.click(confirm);
    expect(changes(served)).toHaveLength(1);
    await answerChange(json({ error: 'Refused by the server' }, 409));
    expect(byId('principal-action-dialog')).toHaveTextContent('First');
    expect(screen.queryByTestId('close-key-reveal')).toBeNull();
    expect(messages('error')).toHaveLength(1);
    await press(user, byId('confirm-principal-action'));
    expect(changes(served)).toHaveLength(2);
  });
});

describe('a user of whom only the role could be changed', () => {
  it('keeps the window, says both, and the row has the new role', async () => {
    const served: Served = { list: '/users', rows: { data: [member('u1', 'Tessa')] }, change: ['POST', '/users/u1/org-access'] };
    serve(served);
    const user = userEvent.setup();
    render(<UsersPage />);
    await press(user, await screen.findByTestId('user-edit-u1'));
    await screen.findByRole('option', { name: 'Viewer' });
    await user.selectOptions(inDialog().getAllByRole('combobox')[0]!, 'role-b');
    await user.selectOptions(inDialog().getAllByRole('combobox')[1]!, 'none');
    await press(user, button('Save changes'));
    await answerChange(json({ error: 'Refused by the server' }, 409));
    expect(windows()).toHaveLength(1);
    // The reason why the window is still open comes last.
    expect(mocks.showToast.mock.calls.map(([{ type }]) => type)).toEqual(['success', 'error']);
    expect(byId('users-table-row-u1')).toHaveTextContent('Viewer');
  });
});

describe('the focus after a one-time key', () => {
  it('goes from a rotated key, whose button is gone, to its service principal', async () => {
    serve({ list: SPS, rows: { data: [principal('s1', 'Backup')] }, change: ['POST', `${SPS}/s1/keys/s1-k1/rotate`] });
    const user = userEvent.setup();
    render(<PartnerServicePrincipalsPage />);
    await press(user, await screen.findByTestId('rotate-key-s1-k1'));
    await press(user, byId('confirm-principal-action'));
    await answerChange(json({ key: 'one-time-value' }, 201));
    await press(user, byId('close-key-reveal'));
    const row = screen.getByRole('heading', { name: 'Backup' }).closest<HTMLElement>('[data-focus-row]');
    await waitFor(() => expect(row).toContainElement(document.activeElement as HTMLElement));
  });
});

describe('a mailbox form that is left', () => {
  it('gives the focus back to its button after Cancel', async () => {
    const user = await open(CASES['how a mailbox marks its mail']!);
    await press(user, within(byId('gmail-handling-form')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(byId('gmail-handling-edit')).toHaveFocus());
  });
});
