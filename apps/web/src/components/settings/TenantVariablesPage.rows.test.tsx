import '@/lib/i18n';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[], orgId: 'org-a' as string | null, isPartnerScope: true, partnerWide: true, scope: 'partner', orgStatus: 'resolved', organizations: [] as { id: string; name: string }[] }));
const ORGS = [{ id: 'org-a', name: 'Acme North' }, { id: 'org-b', name: 'Brightside Law' }];
vi.mock('../../stores/auth', () => {
  const state = () => ({
    user: {
      canManagePartnerWide: session.partnerWide,
      permissions: session.granted.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action };
      }),
    },
    tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: session.scope, partnerId: session.scope === 'partner' ? 'p-1' : null }))}.s` },
  });
  return {
    fetchWithAuth: vi.fn(),
    applyOrgId: (url: string, { ambient }: { ambient: string | null }) => `${url}#${ambient}`,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: session.isPartnerScope,
    defaultOwnerScope: session.isPartnerScope && !session.orgId ? 'partner' : 'organization',
  }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: session.orgStatus === 'resolved', status: session.orgStatus, scope: session.orgStatus !== 'resolved' ? null : session.orgId ? 'org' : 'all', orgId: session.orgId, org: null, error: null }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = () => ({ organizations: session.organizations });
  return { useOrgStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }) };
});

import { pressVariable, variableAction } from './settingsListTestKit';
import TenantVariablesPage from './TenantVariablesPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const variable = (id: string, over: object = {}) => ({
  id, key: 'syslog_host', value: 'logs.example.net', isSecret: false, description: null, ownerScope: 'organization',
  orgId: 'org-a', orgName: 'Acme North', partnerId: null, version: 1,
  createdAt: '2026-08-11T00:00:00.000Z', updatedAt: '2026-08-11T00:00:00.000Z', ...over,
});
const everyone = { ownerScope: 'partner', orgId: null, orgName: null, partnerId: 'p-1' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.mocked(fetchWithAuth);
let rows: ReturnType<typeof variable>[];
const sent = (method: string) => {
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === method);
  return call && JSON.parse(String(call[1]!.body));
};

beforeEach(() => {
  vi.clearAllMocks();
  session.granted = ['*:*'];
  session.orgId = 'org-a';
  session.isPartnerScope = true;
  session.partnerWide = true;
  session.scope = 'partner';
  session.orgStatus = 'resolved';
  session.organizations = ORGS;
  rows = [variable('v-1')];
  fetchMock.mockImplementation(async (_url, init) => {
    if (init?.method) return json({ data: rows[0] });
    return json({ data: rows });
  });
});

async function openPage() {
  render(<TenantVariablesPage />);
  await screen.findByRole('table');
}
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

describe('TenantVariablesPage — rows', () => {
  it('says which of two values with the same key applies to the organization', async () => {
    rows = [variable('v-1'), variable('v-2', { ...everyone, value: 'all.example.net' }), variable('v-3', { ...everyone, key: 'repo_url' })];
    await openPage();
    expect(screen.getByTestId('tenant-variable-replaced-v-2')).toHaveTextContent('Not used for Acme North, which has its own value.');
    expect(screen.queryByTestId('tenant-variable-replaced-v-1')).toBeNull();
    expect(screen.queryByTestId('tenant-variable-replaced-v-3')).toBeNull();
  });

  it('says that a stored value cannot be read instead of showing it as empty', async () => {
    rows = [variable('v-1', { value: null })];
    await openPage();
    expect(screen.getByRole('table')).toHaveTextContent('The stored value cannot be read. Enter it again.');
  });

  it('offers nothing that changes a variable without variables:manage', async () => {
    session.granted = ['variables:read'];
    await openPage();
    expect(screen.queryByRole('button', { name: 'New variable' })).toBeNull();
    expect(variableAction('edit', 'syslog_host')).toBeNull();
    expect(variableAction('delete', 'syslog_host')).toBeNull();
  });

  it('offers a person who reaches only some organizations nothing for all of them', async () => {
    session.partnerWide = false;
    rows = [variable('v-1'), variable('v-2', { ...everyone, key: 'repo_url' })];
    await openPage();
    expect(variableAction('edit', 'syslog_host')).toBeInTheDocument();
    expect(variableAction('edit', 'repo_url')).toBeNull();
    expect(variableAction('delete', 'repo_url')).toBeNull();
  });

  it.each([
    ['system', true],
    ['organization', false],
  ])('a value for all organizations can be changed by a session of scope %s: %s', async (scope, offered) => {
    session.scope = scope;
    session.isPartnerScope = false;
    rows = [variable('v-1'), variable('v-2', { ...everyone, key: 'repo_url' })];
    await openPage();
    expect(variableAction('edit', 'repo_url') !== null).toBe(offered);
    expect(variableAction('delete', 'repo_url') !== null).toBe(offered);
  });

  it('starts a new variable of such a person at one organization', async () => {
    session.partnerWide = false;
    session.orgId = null;
    rows = [variable('v-2', everyone)];
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    expect(screen.queryByTestId('tenant-variable-owner-partner')).toBeNull();
    expect(screen.getByTestId('tenant-variable-owner-org')).toBeChecked();
  });

  it('keeps the list when it could not be read again after a save, and says so', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    type('tenant-variable-description-input', 'Collector');
    fetchMock.mockImplementation(async (_url, init) => (init?.method ? json({ data: rows[0] }) : json({}, 500)));
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    expect(await screen.findByTestId('tenant-variables-error')).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveTextContent('logs.example.net');
  });

  it('keeps the list on screen while it is read again after a save', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    type('tenant-variable-description-input', 'Collector');
    let answer = (_: Response) => {};
    fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.resolve(json({ data: rows[0] })) : new Promise((resolve) => { answer = resolve; })));
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(screen.queryByTestId('tenant-variable-editor')).toBeNull());
    const shown = screen.queryByRole('table')?.textContent;
    await act(async () => answer(json({ data: rows })));
    expect(shown).toContain('logs.example.net');
  });
});

describe('TenantVariablesPage — editor', () => {
  it('opens in a drawer over the list', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    expect(within(screen.getByRole('dialog', { name: 'Edit variable' })).getByTestId('tenant-variable-editor')).toBeInTheDocument();
  });

  it('shows the value of a plain variable, and sends it only when it was changed', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    expect(screen.getByTestId('tenant-variable-value-input')).toHaveValue('logs.example.net');
    expect(screen.queryByText('Leave blank to keep the stored value.')).toBeNull();
    type('tenant-variable-description-input', 'Collector');
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(sent('PUT')).toEqual({ isSecret: false, description: 'Collector' }));
  });

  it('keeps the line breaks of a plain value', async () => {
    rows = [variable('v-1', { value: 'a\nb' })];
    await openPage();
    await pressVariable('edit', 'syslog_host');
    const field = screen.getByTestId<HTMLTextAreaElement>('tenant-variable-value-input');
    expect(field).toHaveValue('a\nb');
    type('tenant-variable-value-input', `${field.value}x`);
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(sent('PUT')).toMatchObject({ value: 'a\nbx' }));
  });

  it('takes line breaks in a new plain value, and hides a secret one', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    type('tenant-variable-value-input', 'a\nb');
    expect(screen.getByTestId('tenant-variable-value-input')).toHaveValue('a\nb');
    fireEvent.click(screen.getByTestId('tenant-variable-secret-toggle'));
    expect(screen.getByTestId('tenant-variable-value-input')).toHaveAttribute('type', 'password');
  });

  async function saveFor(orgId: string) {
    type('tenant-variable-key-input', 'repo_url');
    type('tenant-variable-value-input', 'https://repo.example.net');
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: orgId } });
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(sent('POST')).toMatchObject({ ownerScope: 'organization', orgId }));
  }

  it('lets a system administrator with all organizations choose one', async () => {
    session.scope = 'system';
    session.isPartnerScope = false;
    session.orgId = null;
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    await saveFor('org-b');
  });

  it('lets a person choose who opened the form before the organizations were known', async () => {
    session.orgId = null;
    session.orgStatus = 'loading';
    session.organizations = [];
    const { rerender } = render(<TenantVariablesPage />);
    await screen.findByRole('table');
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    fireEvent.click(screen.getByTestId('tenant-variable-owner-org'));
    session.orgStatus = 'resolved';
    session.orgId = 'org-a';
    session.organizations = ORGS;
    rerender(<TenantVariablesPage />);
    await saveFor('org-b');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Variable saved for Brightside Law. Select that organization to see it in the list.',
    })));
  });

  it('asks for no organization when one is selected', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    expect(screen.queryByTestId('tenant-variable-org-select')).toBeNull();
  });

  it('does not save an emptied value as if it were kept', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    type('tenant-variable-value-input', '');
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    expect(screen.getByTestId('tenant-variable-issues')).toHaveTextContent('Enter a value.');
    expect(sent('PUT')).toBeUndefined();
  });

  it('asks before typed text is thrown away', async () => {
    await openPage();
    await pressVariable('edit', 'syslog_host');
    type('tenant-variable-description-input', 'Collector');
    fireEvent.click(screen.getByTestId('tenant-variable-cancel'));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('tenant-variable-description-input')).toHaveValue('Collector');
  });

  it('asks which organization with all in view, and says where the new variable is', async () => {
    session.orgId = null;
    rows = [variable('v-2', everyone)];
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-create-button'));
    fireEvent.click(screen.getByLabelText('One organization'));
    type('tenant-variable-key-input', 'repo_url');
    type('tenant-variable-value-input', 'https://repo.example.net');
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    expect(screen.getByTestId('tenant-variable-issues')).toHaveTextContent('Choose the organization the variable is for.');
    expect(sent('POST')).toBeUndefined();
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'org-b' } });
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(sent('POST')).toMatchObject({ ownerScope: 'organization', orgId: 'org-b', key: 'repo_url' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Variable saved for Brightside Law. Select that organization to see it in the list.',
    })));
  });
});
