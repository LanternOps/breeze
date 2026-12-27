import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[], orgId: 'org-a' as string | null, isPartnerScope: true, partnerWide: true }));
vi.mock('../../stores/auth', () => {
  const state = () => ({
    user: {
      canManagePartnerWide: session.partnerWide,
      permissions: session.granted.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action };
      }),
    },
    tokens: null,
  });
  return {
    fetchWithAuth: vi.fn(),
    applyOrgId: (url: string, { ambient }: { ambient: string | null }) => `${url}#${ambient}`,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: session.isPartnerScope,
    defaultOwnerScope: session.isPartnerScope && !session.orgId ? 'partner' : 'organization',
  }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: session.orgId ? 'org' : 'all', orgId: session.orgId, org: null, error: null }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { organizations: [{ id: 'org-a', name: 'Acme North' }, { id: 'org-b', name: 'Brightside Law' }] };
  return { useOrgStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }) };
});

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
    for (const name of ['New variable', 'Edit variable', 'Delete variable']) {
      expect(screen.queryByRole('button', { name }), name).toBeNull();
    }
  });

  it('offers a person who reaches only some organizations nothing for all of them', async () => {
    session.partnerWide = false;
    rows = [variable('v-1'), variable('v-2', { ...everyone, key: 'repo_url' })];
    await openPage();
    expect(screen.getByTestId('tenant-variable-edit-syslog_host')).toBeInTheDocument();
    expect(screen.queryByTestId('tenant-variable-edit-repo_url')).toBeNull();
    expect(screen.queryByTestId('tenant-variable-delete-repo_url')).toBeNull();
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
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
    type('tenant-variable-description-input', 'Collector');
    fetchMock.mockImplementation(async (_url, init) => (init?.method ? json({ data: rows[0] }) : json({}, 500)));
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    expect(await screen.findByTestId('tenant-variables-error')).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveTextContent('logs.example.net');
  });

  it('keeps the list on screen while it is read again after a save', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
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
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
    expect(within(screen.getByRole('dialog', { name: 'Edit variable' })).getByTestId('tenant-variable-editor')).toBeInTheDocument();
  });

  it('shows the value of a plain variable, and sends it only when it was changed', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
    expect(screen.getByTestId('tenant-variable-value-input')).toHaveValue('logs.example.net');
    expect(screen.queryByText('Leave blank to keep the stored value.')).toBeNull();
    type('tenant-variable-description-input', 'Collector');
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(sent('PUT')).toEqual({ isSecret: false, description: 'Collector' }));
  });

  it('does not save an emptied value as if it were kept', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
    type('tenant-variable-value-input', '');
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    expect(screen.getByTestId('tenant-variable-issues')).toHaveTextContent('Enter a value.');
    expect(sent('PUT')).toBeUndefined();
  });

  it('asks before typed text is thrown away', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('tenant-variable-edit-syslog_host'));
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
