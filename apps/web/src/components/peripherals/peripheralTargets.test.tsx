/** Aiming a peripheral policy: at an organization, or at sites, device groups or devices in it. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/authScope')>()),
  getJwtClaims: vi.fn(() => ({ scope: 'partner', partnerId: 'p-1', orgId: null })),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } }),
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { devicesListHref } from '../devices/list/devicesHref';
import PeripheralPoliciesList from './PeripheralPoliciesList';
import PeripheralPolicyForm from './PeripheralPolicyForm';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GROUP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DEVICE = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const stored = {
  id: '11111111-1111-4111-8111-111111111111', orgId: ORG, name: 'Block sticks', deviceClass: 'storage', action: 'block',
  isActive: true, exceptions: [], targetType: 'site', targetIds: { siteIds: [SITE] },
};

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const urls = () => fetchWithAuth.mock.calls.map(([url]) => String(url));
const saved = () => fetchWithAuth.mock.calls
  .filter(([url, init]) => String(url) === '/peripherals/policies' && init?.method === 'POST').map(([, init]) => JSON.parse(String(init.body)));
const aim = (type: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Applies to' }), { target: { value: type } });
const named = (name = 'Block sticks') => fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } });
const save = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  showToast.mockReset();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Acme' }, { id: ORG2, name: 'Birch' }], organizationsLoaded: true, error: null } as never);
  fetchWithAuth.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith('/devices/query/counts')) {
      const asked = JSON.parse(String(init!.body)) as { counts: Array<{ key: string }> };
      return reply({ data: { counts: Object.fromEntries(asked.counts.map(({ key }) => [key, 12])) }, counts: Object.fromEntries(asked.counts.map(({ key }) => [key, 12])) });
    }
    if (path === `/orgs/sites/${SITE}`) return reply({ id: SITE, orgId: ORG, name: 'HQ' });
    if (path.startsWith('/orgs/sites')) return reply({ data: [{ id: SITE, name: 'HQ' }] });
    if (path.startsWith('/device-groups')) return reply({ data: [{ id: GROUP, name: 'Kiosks' }] });
    if (path.startsWith('/devices?')) return reply({ data: [{ id: DEVICE, hostname: 'PC-1', siteName: 'HQ' }] });
    if (path === '/peripherals/policies') return reply({ data: { id: 'new' } });
    return reply({ data: [] });
  });
});

describe('Aiming a new policy', () => {
  it.each([
    ['site', 'HQ', { siteIds: [SITE] }, `/orgs/sites?orgId=${ORG}`],
    ['group', 'Kiosks', { groupIds: [GROUP] }, `/device-groups?orgId=${ORG}`],
    ['device', 'PC-1', { deviceIds: [DEVICE] }, `/devices?orgId=${ORG}`],
  ])('at a %s of its organization', async (type, name, targetIds, url) => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    named();
    aim(type);
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) }));
    expect(screen.getByRole('button', { name: `Remove ${name}` })).toBeInTheDocument();
    // Never the groups of the MSP, which the server refuses for this kind of policy.
    expect(urls().some((asked) => asked.startsWith(url))).toBe(true);
    expect(urls().some((asked) => asked.includes('ownerScope=partner'))).toBe(false);
    save(/Create Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({ orgId: ORG, targetType: type, targetIds });
  });

  it('is refused without a target, and says why: it would apply to no device', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    named();
    aim('site');
    await screen.findByRole('button', { name: 'HQ' });
    save(/Create Policy/);
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose at least one target');
    expect(saved()).toEqual([]);
  });

  it('says how many devices a target holds, and opens them', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    aim('site');
    fireEvent.click(await screen.findByRole('button', { name: 'HQ' }));
    const count = await screen.findByRole('link', { name: '12 devices you can see' }, { timeout: 3000 });
    const filter = { operator: 'AND' as const, conditions: [{ field: 'siteId', operator: 'equals' as const, value: SITE }] };
    expect(count).toHaveAttribute('href', devicesListHref({ orgId: ORG, cls: 'agent', filter }));
    // The number is asked for the same devices.
    const asked = JSON.parse(String(fetchWithAuth.mock.calls.filter(([url]) => url === '/devices/query/counts').at(-1)![1].body));
    expect(asked.counts[0].filter).toEqual(filter);
  });

  it('keeps what was chosen when another kind of target is looked at', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    aim('site');
    fireEvent.click(await screen.findByRole('button', { name: 'HQ' }));
    aim('group');
    await screen.findByRole('button', { name: /Kiosks/ });
    expect(screen.queryByRole('button', { name: 'Remove HQ' })).toBeNull();
    aim('site');
    expect(screen.getByRole('button', { name: 'Remove HQ' })).toBeInTheDocument();
  });

  it('is not widened by a look at the policy for all organizations', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    named();
    aim('site');
    fireEvent.click(await screen.findByRole('button', { name: 'HQ' }));
    fireEvent.click(screen.getByTestId('peripheral-policy-owner-partner'));
    fireEvent.click(screen.getByTestId('peripheral-policy-owner-org'));
    save(/Create Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({ ownerScope: 'organization', targetType: 'site', targetIds: { siteIds: [SITE] } });
  });

  it('drops the targets of another organization, and offers those of the new one', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    // A policy for all organizations covers all their devices.
    expect(screen.queryByRole('combobox', { name: 'Applies to' })).toBeNull();
    expect(screen.getByTestId('peripheral-policy-target')).toHaveTextContent('Every device in every organization');
    fireEvent.click(screen.getByTestId('peripheral-policy-owner-org'));
    expect(screen.queryByRole('combobox', { name: 'Applies to' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: ORG } });
    aim('site');
    fireEvent.click(await screen.findByRole('button', { name: 'HQ' }));
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: ORG2 } });
    expect(screen.queryByRole('button', { name: 'Remove HQ' })).toBeNull();
    await waitFor(() => expect(urls().some((url) => url.startsWith(`/orgs/sites?orgId=${ORG2}`))).toBe(true));
  });

  it('says for a whole organization how many devices that is', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    const count = await screen.findByRole('link', { name: '12 devices you can see' }, { timeout: 3000 });
    expect(count.getAttribute('href')).toContain(`orgId=${ORG}`);
  });

  it('does not save the policy when Enter is pressed in the search for a target', async () => {
    render(<PeripheralPolicyForm onClose={vi.fn()} />);
    named();
    aim('site');
    expect(fireEvent.keyDown(await screen.findByTestId('target-picker-search'), { key: 'Enter' })).toBe(false);
  });
});

describe('Aiming a stored policy', () => {
  it('names its targets, and leaves them out of a save that did not change them', async () => {
    render(<PeripheralPolicyForm policy={stored} onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Remove HQ' })).toBeInTheDocument();
    named('Block all sticks');
    save(/Update Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).not.toHaveProperty('targetType');
    expect(saved()[0]).not.toHaveProperty('targetIds');
  });

  it('sends the new target when it was changed, and asks before that is thrown away', async () => {
    const onClose = vi.fn();
    render(<PeripheralPolicyForm policy={stored} onClose={onClose} />);
    aim('organization');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(await screen.findByTestId('settings-discard-confirm'), { key: 'Escape' });
    save(/Update Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({ targetType: 'organization', targetIds: {} });
  });
});

it('the list says what each policy applies to', async () => {
  fetchWithAuth.mockImplementation(async () => reply({ data: [stored, { ...stored, id: '2', name: 'All', targetType: 'organization', targetIds: {} }], pagination: { total: 2 } }));
  render(<PeripheralPoliciesList />);
  await screen.findAllByText('Block sticks');
  const row = screen.getByTestId(`peripheral-policies-table-row-${stored.id}`);
  expect(within(row).getByText('Specific sites (1)')).toBeInTheDocument();
  expect(within(screen.getByTestId('peripheral-policies-table-row-2')).getByText('All devices')).toBeInTheDocument();
});

it('a policy with very many targets lists the first of them, and saves them all', async () => {
  const siteIds = Array.from({ length: 60 }, (_, i) => `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`);
  render(<PeripheralPolicyForm policy={{ ...stored, targetIds: { siteIds } }} onClose={vi.fn()} />);
  expect(screen.getByText(/The first 50 of 60 targets are listed/)).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: /^Remove / })[0]!);
  save(/Update Policy/);
  await waitFor(() => expect(saved()).toHaveLength(1));
  expect(saved()[0].targetIds.siteIds).toHaveLength(59);
});

describe('A stored policy', () => {
  it('that also holds ids of another kind does not bring them back', async () => {
    const hidden = Array.from({ length: 60 }, (_, i) => `ffffffff-ffff-4fff-8fff-${String(i).padStart(12, '0')}`);
    render(<PeripheralPolicyForm policy={{ ...stored, targetIds: { siteIds: [SITE], deviceIds: hidden } }} onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Remove HQ' })).toBeInTheDocument();
    aim('device');
    const pc = await screen.findByRole('button', { name: /PC-1/ });
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    fireEvent.click(pc);
    // What was chosen since the form was opened does come back.
    aim('site');
    aim('device');
    save(/Update Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({ targetType: 'device', targetIds: { deviceIds: [DEVICE] } });
  });

  it('says what its targets mean when a configuration policy uses it', async () => {
    render(<PeripheralPolicyForm policy={stored} onClose={vi.fn()} />);
    const hint = await screen.findByText(/If a configuration policy uses this policy/);
    expect(hint).toHaveTextContent('not the targets chosen here');
    expect(hint).toHaveTextContent(/kind of target still decides which policy wins/);
  });

  it('shows an exception that does not say "allow" as not allowing, and saves it so', async () => {
    render(<PeripheralPolicyForm policy={{ ...stored, exceptions: [{ vendor: 'Acme' }, { vendor: 'Birch', allow: true }] }} onClose={vi.fn()} />);
    expect(screen.getByTestId('peripheral-policy-exception-allow-0')).not.toBeChecked();
    expect(screen.getByTestId('peripheral-policy-exception-allow-1')).toBeChecked();
    fireEvent.change(screen.getByTestId('peripheral-policy-exception-reason-1'), { target: { value: 'Scanner' } });
    save(/Update Policy/);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0].exceptions).toEqual([{ vendor: 'Acme', allow: false }, { vendor: 'Birch', allow: true, reason: 'Scanner' }]);
  });
});
