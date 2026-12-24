/** A new job and the organization in the header: the real store, the real form, only the network is replaced. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pickEntity, pickedEntity } from '../configurationPolicies/featureTabs/entityPickerTestUtils';

const net = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async () => ({ ...(await vi.importActual<object>('../../stores/auth')), fetchWithAuth: net.fetchWithAuth }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<object>('@/lib/authScope')),
  getJwtClaims: () => ({ scope: 'partner', partnerId: 'p1', orgId: null }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } }),
}));
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: false, loaded: true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

// The real picker, with a button that sets a filter as its builder would.
const target = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../filters/DeviceTargetSelector', async () => {
  const { DeviceTargetSelector } = await vi.importActual<typeof import('../filters/DeviceTargetSelector')>('../filters/DeviceTargetSelector');
  return {
    DeviceTargetSelector: (props: Parameters<typeof DeviceTargetSelector>[0]) => (
      <>
        <button type="button" data-testid="set-target" onClick={() => props.onChange(target.current as never)} />
        <DeviceTargetSelector {...props} />
      </>
    ),
  };
});

import AutomationEditPage from './AutomationEditPage';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';

const A = 'org-a';
const B = 'org-b';
const organizations = [{ id: A, name: 'Acme' }, { id: B, name: 'Globex' }] as Organization[];
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
type Init = { method?: string; body?: string; orgIdOverride?: string | null; skipOrgIdInjection?: boolean };
const askedFor = (url: string, init?: Init) =>
  new URL(url, 'http://x').searchParams.get('orgId') ?? (init?.skipOrgIdInjection ? null : init?.orgIdOverride);
let refuse: (path: string) => boolean = () => false;
const reads = (path: string) => net.fetchWithAuth.mock.calls
  .filter(([url, init]) => new URL(String(url), 'http://x').pathname === path && !init?.method).map(([url, init]) => askedFor(String(url), init));
const created = () => net.fetchWithAuth.mock.calls.filter(([url, init]) => String(url) === '/automations' && init?.method === 'POST')
  .map(([url, init]) => ({ ...JSON.parse(String(init.body)), asked: askedFor(String(url), init) }));
const header = (org: string) => act(async () => useOrgStore.getState().selectOrganization(org));
const LISTS = ['/orgs/sites', '/groups', '/scripts', '/software/catalog', '/alerts/channels'];

beforeEach(() => {
  refuse = () => false;
  useAuthStore.setState({ user: { canManagePartnerWide: false } as never });
  useOrgStore.setState({ currentOrgId: A, allOrgs: false, organizations, organizationsLoaded: true, error: null, sites: [] });
  net.fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: Init) => {
    const org = askedFor(url, init);
    if (init?.method) return json({ id: 'job-1' }, 201);
    if (refuse(url)) return json({ error: 'no' }, 403);
    if (url.startsWith('/scripts')) return json({ data: (org ? [org] : [A, B]).map((id) => ({ id: `script-${id}`, orgId: id, name: `Clean ${id}` })) });
    if (url.startsWith('/device-groups')) return json({ data: [{ id: `group-${org}`, name: `Group ${org}` }] });
    return json({ data: [] });
  });
});

const open = async () => {
  render(<AutomationEditPage isNew />);
  await screen.findByRole('button', { name: /create/i });
};
const script = () => screen.getByTestId('action-0-script');
const fill = async (org: string) => {
  fireEvent.change(document.getElementById('automation-name')!, { target: { value: 'Nightly' } });
  await pickEntity(script(), `Clean ${org}`);
};
const save = () => fireEvent.click(screen.getByRole('button', { name: /create/i }));

describe('a new job and the organization in the header', () => {
  it('stays with the one it was opened for, says so, and saves to it', async () => {
    await open();
    await fill(A);
    for (const list of LISTS) expect([list, ...reads(list)]).toEqual([list, A]);
    expect(screen.queryByTestId('new-record-org-elsewhere')).toBeNull();
    await header(B);
    expect(screen.getByTestId('new-record-org-elsewhere')).toHaveTextContent('Acme');
    expect(pickedEntity(script())).toBe(`Clean ${A}`);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A, asked: A, ownerScope: 'organization' });
  });

  it('keeps a group that was picked, and offers the groups of its own organization', async () => {
    await open();
    await fill(A);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    fireEvent.click(screen.getByRole('button', { name: /device groups/i }));
    fireEvent.click(await screen.findByLabelText(/Group org-a/));
    await header(B);
    expect(screen.getByLabelText(/Group org-a/)).toBeChecked();
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A, conditions: { type: 'groups', groupIds: [`group-${A}`] } });
  });

  it('changes when the person changes it in the form, with every list, and drops what belongs to the other', async () => {
    await open();
    await fill(A);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    fireEvent.click(screen.getByRole('button', { name: /device groups/i }));
    fireEvent.click(await screen.findByLabelText(/Group org-a/));
    await header(B);
    fireEvent.change(screen.getByTestId('automation-org'), { target: { value: B } });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('automation-org')).toHaveValue(A);
    expect(screen.getByLabelText(/Group org-a/)).toBeChecked();
    fireEvent.change(screen.getByTestId('automation-org'), { target: { value: B } });
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(await screen.findByLabelText(/Group org-b/)).not.toBeChecked();
    expect(screen.getByTestId('automation-target-groups-empty')).toBeInTheDocument();
    expect(pickedEntity(script())).toBe('Select a script...');
    for (const list of LISTS) expect([list, reads(list).at(-1)]).toEqual([list, B]);
    fireEvent.click(screen.getByLabelText(/Group org-b/));
    await fill(B);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: B, conditions: { groupIds: [`group-${B}`] } });
  });

  it.each([['siteId', true], ['hostname', false]])('a filter on %s is unset with another organization: %s', async (field, unset) => {
    target.current = { type: 'filter', filter: { operator: 'AND', conditions: [{ operator: 'OR', conditions: [{ field, operator: 'equals', value: 'v' }] }] } };
    await open();
    await fill(A);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    fireEvent.click(screen.getByTestId('set-target'));
    await header(B);
    fireEvent.change(screen.getByTestId('automation-org'), { target: { value: B } });
    expect(screen.queryByTestId('target-owner-change') !== null).toBe(unset);
    if (unset) fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(screen.queryByTestId('automation-target-filter-incomplete') !== null).toBe(unset);
    save();
    if (unset) {
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(created()).toHaveLength(0);
    } else {
      await waitFor(() => expect(created()).toHaveLength(1));
      expect(created()[0].conditions).toEqual(target.current);
    }
  });

  it.each(['/scripts', '/groups', '/alerts/channels', '/device-groups'])('does not save while %s cannot be read for it, and says so', async (list) => {
    refuse = (url) => url.startsWith(list);
    await open();
    fireEvent.change(document.getElementById('automation-name')!, { target: { value: 'Nightly' } });
    if (list === '/device-groups') fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    await header(B);
    expect(await screen.findByTestId('new-record-lists-failed')).toHaveTextContent('Acme');
    save();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(created()).toHaveLength(0);
    refuse = () => false;
    fireEvent.click(screen.getByTestId('new-record-lists-failed').querySelector('button')!);
    await waitFor(() => expect(screen.queryByTestId('new-record-lists-failed')).toBeNull());
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0].orgId).toBe(A);
  });

  it('opened with all organizations in view it does not take the one of the header: it asks', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    await open();
    fireEvent.click(screen.getByTestId('automation-owner-org'));
    fireEvent.change(document.getElementById('automation-name')!, { target: { value: 'Nightly' } });
    await header(B);
    expect(screen.getByTestId('automation-org')).toHaveValue('');
    save();
    expect(await screen.findByTestId('automation-org-unset')).toBeInTheDocument();
    expect(created()).toHaveLength(0);
    fireEvent.change(screen.getByTestId('automation-org'), { target: { value: A } });
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A });
  });
});
