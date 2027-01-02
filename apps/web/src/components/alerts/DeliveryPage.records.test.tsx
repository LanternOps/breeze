// The Delivery page with its real sections: what stays on screen while the lists are read again,
// what a rule says, and the records that the address names.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1' };
  return { useOrgStore: Object.assign((select?: (s: typeof state) => unknown) => (select ? select(state) : state), { getState: () => state }) };
});
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
vi.mock('./AlertsTabStrip', () => ({ default: () => null }));
import { fetchWithAuth } from '../../stores/auth';
import DeliveryPage from './DeliveryPage';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const channel = (id: string, name: string, type = 'email', extra = {}) =>
  ({ id, orgId: 'org-1', name, type, enabled: true, config: { recipients: ['a@example.com'] }, createdAt: '', updatedAt: '', ...extra });
const rule = {
  id: 'r-1', orgId: 'org-1', partnerId: null, name: 'Night shift', priority: 5, enabled: true, isDefault: false,
  conditions: { severities: ['critical', 'high'], siteIds: ['s-1', 's-gone'] }, channelIds: ['ch-1', 'ch-shared'], escalationPolicyId: 'ep-1',
};
const policy = { id: 'ep-1', orgId: 'org-1', partnerId: null, name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'], userIds: [] }] };
const shared = { id: 'ch-shared', name: 'Partner NOC', type: 'slack', enabled: true, inherited: true };

let rails: Record<string, () => Response | Promise<Response>>;
let sites: () => Response;
const setHash = (hash: string) => window.history.replaceState(null, '', `/alerts/delivery${hash}`);
beforeEach(() => {
  vi.clearAllMocks();
  setHash('');
  sites = () => json({ data: [{ id: 's-1', name: 'Head office' }] });
  rails = {
    channels: () => json({ data: [channel('ch-1', 'Ops mail'), channel('ch-2', 'Ops chat', 'slack')], inherited: [shared] }),
    routing: () => json({ data: [rule] }),
    escalation: () => json({ data: [policy] }),
    users: () => json({ data: [] }),
  };
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    const rail = /rail=(\w+)/.exec(path)?.[1];
    if (rail) return rails[rail]!();
    if (path.startsWith('/orgs/sites')) return sites();
    if (path.includes('/delivery/resolve')) return json({ source: 'none', channelIds: [], skippedChannelIds: [{ id: 'ch-2', reason: 'disabled' }, { id: 'ch-x', reason: 'unavailable' }], escalationPolicyId: null, description: { channels: [], escalationPolicy: null, owner: null } });
    return json({ success: true });
  });
});
const search = () => screen.getByRole('searchbox') as HTMLInputElement;

describe('a test of a channel reads the lists again', () => {
  it('and the search, the type and the lists stay', async () => {
    render(<DeliveryPage />);
    await screen.findByTestId('routing-row-r-1');
    fireEvent.change(search(), { target: { value: 'chat' } });
    let answer!: (res: Response) => void;
    rails.channels = () => new Promise<Response>((resolve) => { answer = resolve; });
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /^Test: / }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before + 3));
    expect(screen.queryByText('Loading delivery settings…')).toBeNull();
    expect(search().value).toBe('chat');
    await act(async () => answer(json({ data: [channel('ch-2', 'Ops chat 2', 'slack')], inherited: [] })));
    expect(await screen.findByText('Ops chat 2')).toBeInTheDocument();
    expect(search().value).toBe('chat');
  });

  it('and says so when that read fails, above the lists it still shows', async () => {
    render(<DeliveryPage />);
    await screen.findByTestId('routing-row-r-1');
    rails.routing = () => json({}, 500);
    fireEvent.click(screen.getAllByRole('button', { name: /^Test: / })[0]!);
    expect(await screen.findByTestId('delivery-refresh-failed')).toHaveTextContent('may be out of date');
    expect(screen.getByTestId('routing-row-r-1')).toBeInTheDocument();
    rails.routing = () => json({ data: [{ ...rule, name: 'Day shift' }] });
    fireEvent.click(screen.getByTestId('delivery-refresh-retry'));
    expect(await screen.findByText('Day shift')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-refresh-failed')).toBeNull();
  });
});

describe('a routing rule', () => {
  it('names its severities and its sites', async () => {
    render(<DeliveryPage />);
    const row = await screen.findByTestId('routing-row-r-1');
    expect(row).toHaveTextContent('Severities: Critical, High');
    expect(await within(row).findByRole('link', { name: 'Head office' })).toHaveAttribute('href', '/sites/s-1');
    expect(row).toHaveTextContent('unknown: 1');
  });

  it('says how many sites it has when their names could not be read', async () => {
    sites = () => json({}, 500);
    render(<DeliveryPage />);
    expect(await screen.findByText(/2 \(names could not be loaded\)/)).toBeInTheDocument();
  });

  it('opens its channel and its escalation policy; a channel of the partner is only named', async () => {
    render(<DeliveryPage />);
    const row = await screen.findByTestId('routing-row-r-1');
    expect(within(row).queryByRole('link', { name: 'Partner NOC' })).toBeNull();
    fireEvent.click(within(row).getByRole('link', { name: 'On-call' }));
    const drawer = await screen.findByTestId('escalation-policy-drawer');
    expect(within(drawer).getByDisplayValue('On-call')).toBeInTheDocument();
    expect(window.location.hash).toBe('#escalation=ep-1');
    fireEvent.click(screen.getByTestId('escalation-policy-drawer-cancel'));
    expect(window.location.hash).toBe('');
    fireEvent.click(within(row).getByRole('link', { name: 'Ops mail' }));
    expect(within(await screen.findByTestId('channel-drawer')).getByDisplayValue('Ops mail')).toBeInTheDocument();
  });
});

describe('the address', () => {
  it('opens the rule it names, and forgets it when the form is closed', async () => {
    setHash('#preview/critical/all/all&rule=r-1');
    render(<DeliveryPage />);
    expect(within(await screen.findByTestId('routing-rule-drawer')).getByDisplayValue('Night shift')).toBeInTheDocument();
    expect(screen.getByTestId('delivery-preview-severity')).toHaveValue('critical');
    fireEvent.click(screen.getByTestId('routing-rule-drawer-cancel'));
    expect(screen.queryByTestId('routing-rule-drawer')).toBeNull();
    expect(window.location.hash).toBe('#preview/critical/all/all');
  });

  it('keeps the search and the type of the channels beside the choice of the preview', async () => {
    setHash('#type=slack');
    render(<DeliveryPage />);
    await screen.findByTestId('routing-row-r-1');
    expect(screen.getByRole('heading', { name: 'Ops chat' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Ops mail' })).toBeNull();
    fireEvent.change(search(), { target: { value: 'ops' } });
    expect(window.location.hash).toBe('#type=slack&q=ops');
    fireEvent.change(screen.getByTestId('delivery-preview-severity'), { target: { value: 'low' } });
    expect(window.location.hash).toBe('#preview/low/all/all&type=slack&q=ops');
  });
});

it('the preview names a skipped channel, and never shows an id', async () => {
  render(<DeliveryPage />);
  const skipped = await screen.findByTestId('delivery-preview-skipped');
  expect(skipped).toHaveTextContent('Skipped Ops chat: disabled');
  expect(skipped).toHaveTextContent('Skipped a channel that is not in this list: unavailable');
  expect(skipped).not.toHaveTextContent('ch-');
});

it('a changed channel form is not thrown away by Escape without asking', async () => {
  setHash('#channel=ch-1');
  render(<DeliveryPage />);
  const drawer = await screen.findByTestId('channel-drawer');
  fireEvent.change(within(drawer).getByDisplayValue('Ops mail'), { target: { value: 'Ops mail 2' } });
  await waitFor(() => { fireEvent.keyDown(drawer, { key: 'Escape' }); expect(screen.getByTestId('channel-discard-dialog')).toBeInTheDocument(); });
  expect(screen.getByDisplayValue('Ops mail 2')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('channel-discard-confirm'));
  await waitFor(() => expect(screen.queryByTestId('channel-drawer')).toBeNull());
});

it('a channel opened from a rule adds no step to the history, so Back cannot throw its form away', async () => {
  render(<DeliveryPage />);
  const steps = window.history.length;
  fireEvent.click(within(await screen.findByTestId('routing-row-r-1')).getByRole('link', { name: 'Ops mail' }));
  expect(await screen.findByTestId('channel-drawer')).toBeInTheDocument();
  expect(window.location.hash).toContain('channel=ch-1');
  expect(window.history.length).toBe(steps);
});

it.each([
  ['sms', { phoneNumbers: ['+15555550100'] }],
  ['webhook', { url: 'https://example.com/hook' }],
  ['pagerduty', { integrationKey: 'x'.repeat(32) }],
  ['slack', { webhookUrl: 'https://example.com/slack' }],
])('a %s channel whose change was taken back closes without a question', async (type, config) => {
  rails.channels = () => json({ data: [channel('ch-9', 'Plain', type, { config })], inherited: [] });
  setHash('#channel=ch-9');
  render(<DeliveryPage />);
  const drawer = await screen.findByTestId('channel-drawer');
  const name = within(drawer).getByDisplayValue('Plain');
  fireEvent.change(name, { target: { value: 'Plain 2' } });
  fireEvent.change(name, { target: { value: 'Plain' } });
  await act(async () => {});
  fireEvent.click(within(drawer).getByTestId('channel-drawer-close'));
  await waitFor(() => expect(screen.queryByTestId('channel-drawer')).toBeNull());
});
