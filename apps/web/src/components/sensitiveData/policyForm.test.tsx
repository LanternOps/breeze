/** The owner of a new scan policy, and the Active switch of a policy while its change is on the way. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, owner } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), owner: { isPartnerScope: true, defaultOwnerScope: 'partner' } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => owner }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { answer, deferred, serve, settle, type Handler } from '../security/readStatesTestKit';
import PoliciesTab from './PoliciesTab';

const policy = (name: string, over: object = {}) => ({ id: name, orgId: 'org-1', name, detectionClasses: ['pci'], scope: {}, schedule: { type: 'manual' }, isActive: true, createdAt: null, updatedAt: null, ...over });
const orgs = [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }];

let routes: Record<string, Handler>;
const signIn = (over: object) => useAuthStore.setState({
  user: { id: 'u1', permissions: ['write', 'execute'].map((action) => ({ resource: 'devices', action })), ...over }, preferencesUnread: false,
} as never);
const view = (orgId: string | null) => {
  useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null, organizations: orgs, organizationsLoaded: true, error: null } as never);
  owner.defaultOwnerScope = orgId === null ? 'partner' : 'organization';
};
const writes = (method: string) => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === method);
const created = () => writes('POST').map(([, init]) => JSON.parse(init.body));
const openForm = async () => {
  render(<PoliciesTab />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'New Policy' }));
  fireEvent.change(screen.getByPlaceholderText('Policy name'), { target: { value: 'Cards' } });
};
const save = async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); await settle(); };

beforeEach(() => {
  localStorage.clear();
  signIn({ canManagePartnerWide: false });
  view(null);
  routes = { '/sensitive-data/policies': (_url, init) => answer(init?.method ? { data: { id: 'new' } } : { data: [] }) };
  serve(fetchWithAuth, routes);
});
afterEach(() => { window.location.hash = ''; useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false } as never); });

describe('a new policy of someone who may not manage policies of every organization', () => {
  it('is not offered for all organizations, and waits until one is chosen', async () => {
    await openForm();
    expect(screen.queryByText('All organizations')).toBeNull();
    const choice = screen.getByRole('combobox', { name: 'Organization' });
    expect(choice).toHaveValue('');
    await save();
    expect(created()).toEqual([]);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose the organization this policy is for.');
    expect(choice).toHaveFocus();
    fireEvent.change(choice, { target: { value: 'org-2' } });
    await save();
    expect(created()).toEqual([expect.objectContaining({ name: 'Cards', ownerScope: 'organization', orgId: 'org-2' })]);
  });

  it('is for the organization in the switcher, unless another one is chosen', async () => {
    view('org-1');
    await openForm();
    expect(screen.queryByText('All organizations')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Organization' })).toHaveValue('org-1');
    await save();
    expect(created()).toEqual([expect.objectContaining({ ownerScope: 'organization', orgId: 'org-1' })]);
  });

  it('starts again with the organization in the switcher after one was made for another', async () => {
    view('org-1');
    await openForm();
    fireEvent.change(screen.getByRole('combobox', { name: 'Organization' }), { target: { value: 'org-2' } });
    await save();
    fireEvent.click(screen.getByRole('button', { name: 'New Policy' }));
    expect(screen.getByRole('combobox', { name: 'Organization' })).toHaveValue('org-1');
  });
});

it('a new policy can still be for all organizations when the person may manage those', async () => {
  signIn({ canManagePartnerWide: true });
  await openForm();
  expect(screen.getByRole('radio', { name: /All organizations/ })).toBeChecked();
  expect(screen.queryByRole('combobox', { name: 'Organization' })).toBeNull();
  await save();
  expect(created()).toEqual([expect.objectContaining({ ownerScope: 'partner' })]);
});

describe('the Active switch', () => {
  const toggle = (name: string) => within(screen.getByRole('table')).getByRole('switch', { name: `Active: ${name}` });

  it('sends one change for a double click, and is off limits until the list shows it; other policies stay usable', async () => {
    const change = deferred<Response>();
    const reread = deferred<Response>();
    let reads = 0;
    routes['/sensitive-data/policies'] = (url, init) => {
      if (init?.method) return url.endsWith('Alpha') ? change.promise : answer({ data: {} });
      reads += 1;
      return reads === 1 ? answer({ data: [policy('Alpha'), policy('Beta')] }) : reread.promise;
    };
    render(<PoliciesTab />);
    await screen.findByRole('table');
    fireEvent.click(toggle('Alpha'));
    fireEvent.click(toggle('Alpha'));
    await settle();
    expect(writes('PUT')).toHaveLength(1);
    expect(toggle('Alpha')).toBeDisabled();
    expect(toggle('Beta')).toBeEnabled();
    await act(async () => change.resolve(answer({ data: {} })));
    await settle();
    // The row still shows the old state: a click now would send the same change again.
    expect(toggle('Alpha')).toBeDisabled();
    await act(async () => reread.resolve(answer({ data: [policy('Alpha', { isActive: false }), policy('Beta')] })));
    await waitFor(() => expect(toggle('Alpha')).toBeEnabled());
    expect(toggle('Alpha')).not.toBeChecked();
  });

  it('can be used again after a change that failed', async () => {
    routes['/sensitive-data/policies'] = (_url, init) => (init?.method ? answer({ error: 'no' }, 500) : answer({ data: [policy('Alpha')] }));
    render(<PoliciesTab />);
    await screen.findByRole('table');
    fireEvent.click(toggle('Alpha'));
    await settle();
    expect(toggle('Alpha')).toBeEnabled();
  });
});
