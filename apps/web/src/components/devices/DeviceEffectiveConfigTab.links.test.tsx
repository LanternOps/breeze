import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { parseListHash } from '../shared/list/useListHashState';
import { referencedGroupId } from './deviceGroupMenuData';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;

const feature = (featureType: string, over: Record<string, unknown> = {}) => ({
  featureType, featurePolicyId: null, inlineSettings: null, sourceLevel: 'organization', sourceTargetId: 'org-1',
  sourcePolicyId: 'pol-org', sourcePolicyName: 'Standard', sourcePriority: 0, ...over,
});
const row = (level: string, targetId: string, policyId: string, policyName: string, featureTypes: string[]) =>
  ({ level, targetId, policyId, policyName, priority: 0, featureTypes });

const GROUP = { id: 'grp-1', name: 'Front desk', orgId: 'org-1' };

function serve(body: Record<string, unknown>, reads: Record<string, Response> = {}) {
  const known: Record<string, Response> = {
    '/orgs/sites/site-1': json({ id: 'site-1', name: 'Headquarters' }),
    '/device-groups/grp-1': json({ data: GROUP }),
    ...reads,
  };
  fetchMock.mockImplementation(async (url: string) =>
    url.startsWith('/configuration-policies/effective/')
      ? json({ deviceId: 'dev-1', features: {}, inheritanceChain: [], ...body })
      : known[url] ?? json({}, 404));
}

function signIn(scope: 'partner' | 'organization', permissions = [{ resource: '*', action: '*' }]) {
  useAuthStore.setState({
    user: { id: 'u1', permissions } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope, orgId: scope === 'organization' ? 'org-1' : null, partnerId: 'partner-1' }))}.x` } as never,
  });
}
const show = () => render(
  <RecordOrgProvider value="org-1"><DeviceEffectiveConfigTab deviceId="dev-1" /></RecordOrgProvider>,
);
const card = async (name: string) =>
  (await screen.findByRole('heading', { level: 4, name })).closest('div.rounded-lg') as HTMLElement;
const groupOf = (link: HTMLElement) =>
  referencedGroupId(parseListHash(link.getAttribute('href')!.slice('/devices'.length)).filter);

beforeEach(() => {
  vi.clearAllMocks();
  signIn('partner');
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true,
    organizations: [
      { id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never,
      { id: 'org-2', partnerId: 'partner-1', name: 'Customer Two' } as never,
    ],
  });
});

describe('DeviceEffectiveConfigTab, the parent of a policy', () => {
  const body = { features: { patch: feature('patch', { inheritedFromPolicyId: 'pol-parent', inheritedFromPolicyName: 'MSP Baseline' }) } };

  it('opens that policy', async () => {
    serve(body);
    show();
    expect(await screen.findByTestId('effective-config-inherited-from')).toHaveTextContent('Based on MSP Baseline');
    expect(screen.getByRole('link', { name: 'MSP Baseline' })).toHaveAttribute('href', '/configuration-policies/pol-parent');
  });

  it('opens it for a person of the organization when it is the organization\'s own', async () => {
    signIn('organization');
    serve({ ...body, policyOwners: { 'pol-org': 'organization', 'pol-parent': 'organization' } });
    show();
    expect(await screen.findByRole('link', { name: 'MSP Baseline' })).toHaveAttribute('href', '/configuration-policies/pol-parent');
  });

  it('is text for a person who may not open it', async () => {
    signIn('organization');
    serve({ ...body, policyOwners: { 'pol-org': 'organization', 'pol-parent': 'partner' } });
    show();
    expect(await screen.findByTestId('effective-config-inherited-from')).toHaveTextContent('Based on MSP Baseline');
    expect(screen.getByRole('link', { name: 'Standard' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'MSP Baseline' })).toBeNull();
  });
});

describe('DeviceEffectiveConfigTab, a link inside a sentence', () => {
  it('keeps the focus while the page draws itself again', async () => {
    serve({ features: { patch: feature('patch', { inheritedFromPolicyId: 'pol-parent', inheritedFromPolicyName: 'MSP Baseline' }) } });
    const page = () => <RecordOrgProvider value="org-1"><DeviceEffectiveConfigTab deviceId="dev-1" /></RecordOrgProvider>;
    const { rerender } = render(page());
    const link = await screen.findByRole('link', { name: 'MSP Baseline' });
    link.focus();
    rerender(page());
    expect(screen.getByRole('link', { name: 'MSP Baseline' })).toBe(link);
    expect(link).toHaveFocus();
  });
});

describe('DeviceEffectiveConfigTab, where a policy is assigned', () => {
  const body = {
    features: {
      patch: feature('patch'),
      warranty: feature('warranty', { sourceLevel: 'site', sourceTargetId: 'site-1' }),
      helper: feature('helper', { sourceLevel: 'device_group', sourceTargetId: 'grp-1' }),
    },
    inheritanceChain: [
      row('device_group', 'grp-1', 'pol-g', 'Group policy', ['helper']),
      row('site', 'site-1', 'pol-s', 'Site policy', ['warranty']),
      row('organization', 'org-1', 'pol-org', 'Standard', ['patch']),
      row('partner', 'partner-1', 'pol-p', 'For everyone', ['patch']),
    ],
  };

  it('names the organization, the site and the group on the card, each with a link to exactly it', async () => {
    serve(body);
    show();
    expect(within(await card('Patches')).getByRole('link', { name: 'Customer One' })).toHaveAttribute('href', '/organizations/org-1');
    expect(await within(await card('Warranty')).findByRole('link', { name: 'Headquarters' })).toHaveAttribute('href', '/sites/site-1');
    const group = await within(await card('Breeze Assist')).findByRole('link', { name: 'Front desk' });
    expect(groupOf(group)).toBe('grp-1');
    expect(group.getAttribute('href')).toContain('orgId=org-1');
  });

  it('names them in the precedence table too, and asks for each once', async () => {
    serve(body);
    show();
    const table = within(await screen.findByRole('table'));
    expect(await table.findByRole('link', { name: 'Headquarters' })).toHaveAttribute('href', '/sites/site-1');
    expect(groupOf(await table.findByRole('link', { name: 'Front desk' }))).toBe('grp-1');
    expect(table.getByRole('link', { name: 'Customer One' })).toHaveAttribute('href', '/organizations/org-1');
    // All organizations is no record of its own: the row links its policy and the one that replaced it.
    const everyone = within(table.getByText('For everyone').closest('tr')!);
    expect(everyone.getAllByRole('link').map((a) => a.textContent)).toEqual(['For everyone', 'Standard']);
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls.filter((url) => url === '/orgs/sites/site-1')).toHaveLength(1);
    expect(urls.filter((url) => url === '/device-groups/grp-1')).toHaveLength(1);
  });

  it('does not ask for a site without the permission to read sites, and a person of the organization gets no link to its record', async () => {
    signIn('organization', [{ resource: 'devices', action: 'read' }]);
    serve(body);
    show();
    expect(await within(await screen.findByRole('table')).findByRole('link', { name: 'Front desk' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/orgs/sites/site-1');
    expect(screen.queryByRole('link', { name: 'Customer One' })).toBeNull();
    expect(within(await card('Warranty')).getByTestId('effective-config-winner-level')).toHaveTextContent('via Site');
  });

  it('links a group for all organizations only while the list would show all of it', async () => {
    const everywhere = { '/device-groups/grp-1': json({ data: { ...GROUP, orgId: null } }) };
    serve(body, everywhere);
    const first = show();
    expect(groupOf(await within(await card('Breeze Assist')).findByRole('link', { name: 'Front desk' }))).toBe('grp-1');
    first.unmount();

    useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false });
    show();
    const assist = await card('Breeze Assist');
    await waitFor(() => expect(assist).toHaveTextContent('via Device group (Front desk)'));
    expect(screen.queryByRole('link', { name: 'Front desk' })).toBeNull();
  });

  it('asks again for a name that could not be read when the page is refreshed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    serve(body, { '/orgs/sites/site-1': json({}, 500) });
    show();
    await screen.findByRole('table');
    await waitFor(() => expect(logged).toHaveBeenCalled());
    serve(body);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await within(await card('Warranty')).findByRole('link', { name: 'Headquarters' })).toBeInTheDocument();
    logged.mockRestore();
  });

  it('leads to the policies of the organization of the device, whatever the header stands on', async () => {
    const org = '00000000-0000-4000-8000-000000000901';
    serve({});
    render(<RecordOrgProvider value={org}><DeviceEffectiveConfigTab deviceId="dev-1" /></RecordOrgProvider>);
    expect(await screen.findByRole('link', { name: /go to config policies/i })).toHaveAttribute('href', `/configuration-policies#org=${org}`);
  });

  it('keeps the level alone when a name cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    serve(body, { '/orgs/sites/site-1': json({}, 403), '/device-groups/grp-1': json({}, 404) });
    show();
    const warranty = await card('Warranty');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/orgs/sites/site-1', expect.anything()));
    expect(within(warranty).getByTestId('effective-config-winner-level')).toHaveTextContent('via Site');
    expect(warranty).not.toHaveTextContent('site-1');
    logged.mockRestore();
  });
});

describe('DeviceEffectiveConfigTab, other policies and groups in its sentences', () => {
  it('opens the policy that replaced a row', async () => {
    serve({
      features: { patch: feature('patch', { sourceLevel: 'site', sourceTargetId: 'site-1', sourcePolicyId: 'pol-s', sourcePolicyName: 'Site policy' }) },
      inheritanceChain: [row('site', 'site-1', 'pol-s', 'Site policy', ['patch']), row('organization', 'org-1', 'pol-org', 'Standard', ['patch'])],
    });
    show();
    const reason = await tableScreen.findByTestId('chain-row-lost-reason');
    expect(reason).toHaveTextContent('Replaced for Patches by Site policy: it is set at a more specific level.');
    expect(within(reason).getByRole('link', { name: 'Site policy' })).toHaveAttribute('href', '/configuration-policies/pol-s');
  });

  const restricted = {
    restrictions: {
      peripheral_control: {
        featureType: 'peripheral_control', sourcePolicyId: 'pol-k', sourcePolicyName: 'Lock-down', sourceLevel: 'device_group',
        sourceTargetId: 'grp-1', sourceTargetName: 'Front desk', appliedSettings: {},
        peripheralClasses: [{ deviceClass: 'storage', policyId: 'pp-1', policyName: 'No sticks', action: 'block', fromRestriction: true }],
      },
    },
  };

  it('shows the peripheral policy as text to a person of the organization', async () => {
    signIn('organization');
    serve(restricted);
    show();
    expect(await screen.findByTestId('effective-config-restriction-peripheral_control-storage')).toHaveTextContent('Storage: Block, from No sticks');
    expect(screen.queryByRole('link', { name: 'No sticks' })).toBeNull();
  });

  it('opens the group that a restriction comes through, and the peripheral policy of a device class', async () => {
    serve(restricted);
    show();
    const notice = within(await screen.findByTestId('effective-config-restriction-peripheral_control'));
    expect(groupOf(await notice.findByRole('link', { name: 'Front desk' }))).toBe('grp-1');
    expect(notice.getByTestId('effective-config-restriction-peripheral_control-storage')).toHaveTextContent('Storage: Block, from No sticks');
    expect(notice.getByRole('link', { name: 'No sticks' })).toHaveAttribute('href', '/peripherals#policies&policy=pp-1');
  });
});
