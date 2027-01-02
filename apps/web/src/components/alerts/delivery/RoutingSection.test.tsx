import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
import RoutingSection from './RoutingSection';
import { showToast } from '../../shared/Toast';
import type { RoutingRule, EditableRoutingRule, EscalationPolicy } from './deliveryActions';
import type { NotificationChannel } from '../NotificationChannelList';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const channels = [
  { id: 'ch-org', name: 'Org email', type: 'email', enabled: true, config: {} },
  { id: 'ch-partner', name: 'Partner NOC', type: 'slack', enabled: true, config: {} },
] as unknown as NotificationChannel[];
const policies: EscalationPolicy[] = [{ id: 'ep-1', name: 'On-call', stepCount: 1, inherited: true }];
const rule = (o: Partial<EditableRoutingRule>): EditableRoutingRule => ({ id: 'r', orgId: 'org-1', partnerId: null, name: 'r', priority: 10, conditions: {}, channelIds: ['ch-org'], escalationPolicyId: null, enabled: true, isDefault: false, ...o });

function renderSection(rules: RoutingRule[], opts: { currentOrgId?: string | null; isPartnerScope?: boolean } = {}) {
  const onChanged = vi.fn(async () => {});
  const view = render(
    <RoutingSection
      rules={rules} channels={channels} policies={policies}
      currentOrgId={opts.currentOrgId === undefined ? 'org-1' : opts.currentOrgId}
      isPartnerScope={opts.isPartnerScope ?? false}
      defaultOwnerScope="organization"
      onChanged={onChanged} onUnauthorized={() => {}}
    />
  );
  return { onChanged, ...view };
}

beforeEach(() => { vi.clearAllMocks(); fetchMock.mockImplementation(async () => json({ data: [] })); });

describe('RoutingSection (W05b)', () => {
  it('renders non-default rows by priority with org before partner, then the Everything else row last, with no delete button on it', () => {
    renderSection([
      rule({ id: 'd-org', name: 'Everything else', isDefault: true, priority: 1000000, channelIds: [] }),
      rule({ id: 'p5', name: 'Partner 5', orgId: null, partnerId: 'p-1', priority: 5, channelIds: ['ch-partner'] }),
      rule({ id: 'o5', name: 'Org 5', priority: 5 }),
    ]);
    const rows = screen.getAllByTestId(/^routing-row-(o5|p5|default)$/);
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['routing-row-o5', 'routing-row-p5', 'routing-row-default']);
    const def = screen.getByTestId('routing-row-default');
    expect(within(def).getByText('Inbox only')).toBeInTheDocument();
    expect(within(def).queryByTestId('routing-row-delete')).toBeNull();
    expect(within(screen.getByTestId('routing-row-p5')).getByTestId('routing-rule-partner-wide-badge')).toBeInTheDocument();
  });

  it('org view with only a partner Everything else row: read-only row + Customize creates the org row prefilled from the partner channels', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/alerts/routing-rules/default' && init?.method === 'PUT') return json({ data: { id: 'new' } });
      return json({ data: [] });
    });
    const { onChanged } = renderSection([
      { id: 'd-partner', name: 'Everything else', inherited: true, isDefault: true, enabled: true, conditions: {}, priority: 1000000, channelIds: ['ch-partner'], escalationPolicyId: 'ep-1' },
    ]);
    const def = screen.getByTestId('routing-row-default');
    expect(within(def).getByTestId('routing-rule-partner-wide-badge')).toBeInTheDocument();
    fireEvent.click(within(def).getByTestId('routing-default-customize'));
    const drawer = await screen.findByTestId('routing-rule-drawer');
    expect(within(drawer).getByLabelText('Partner NOC')).toBeChecked();
    fireEvent.click(within(drawer).getByLabelText('Org email'));
    fireEvent.click(within(drawer).getByTestId('routing-rule-drawer-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const put = fetchMock.mock.calls.find(([u, i]) => u === '/alerts/routing-rules/default' && (i as RequestInit)?.method === 'PUT')!;
    expect(JSON.parse((put[1] as RequestInit).body as string)).toEqual({ channelIds: ['ch-partner', 'ch-org'], escalationPolicyId: 'ep-1' });
  });

  it('confirms restoring the partner default, deletes the org row through runAction and reloads', async () => {
    const { onChanged } = renderSection([rule({ id: 'd-org', isDefault: true }),
      rule({ id: 'd-partner', orgId: null, partnerId: 'p-1', isDefault: true, channelIds: ['ch-partner'], escalationPolicyId: 'ep-1' })]);
    fireEvent.click(screen.getByTestId('routing-default-use-partner'));
    const dialog = screen.getByTestId('routing-delete-dialog');
    expect(dialog).toHaveTextContent("This organization will return to the partner's Everything else row");
    expect(dialog).toHaveTextContent('Partner NOC');
    expect(dialog).toHaveTextContent('On-call');
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('routing-delete-confirm'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/alerts/routing-rules/d-org', { method: 'DELETE' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('renders the inherited partner row with Customize again after the refreshed org override is gone', async () => {
    const partner: RoutingRule = { id: 'd-partner', name: 'Everything else', inherited: true, isDefault: true,
      enabled: true, conditions: {}, priority: 1000000, channelIds: ['ch-partner'], escalationPolicyId: 'ep-1' };
    const { onChanged, rerender } = renderSection([rule({ id: 'd-org', isDefault: true }), partner]);
    fireEvent.click(screen.getByTestId('routing-default-use-partner'));
    fireEvent.click(screen.getByTestId('routing-delete-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    rerender(<RoutingSection rules={[partner]} channels={channels} policies={policies} currentOrgId="org-1"
      isPartnerScope={false} defaultOwnerScope="organization" onChanged={onChanged} onUnauthorized={() => {}} />);
    expect(screen.getByTestId('routing-default-customize')).toBeInTheDocument();
    expect(screen.queryByTestId('routing-default-use-partner')).toBeNull();
    expect(screen.queryByTestId('routing-default-edit')).toBeNull();
    expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Partner NOC');
  });

  it('explains inbox-only fallback and surfaces the server governance denial', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Organization-wide governance is required' }, false, 403));
    const { onChanged } = renderSection([rule({ id: 'd-org', isDefault: true })]);
    fireEvent.click(screen.getByTestId('routing-default-use-partner'));
    expect(screen.getByTestId('routing-delete-dialog')).toHaveTextContent('Alerts that match no row will be inbox-only');
    fireEvent.click(screen.getByTestId('routing-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Organization-wide governance is required' })));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each([
    { currentOrgId: null, isPartnerScope: true },
    { currentOrgId: 'org-1', isPartnerScope: false },
  ])('never offers removal on a partner row in scope %j', (opts) => {
    renderSection([rule({ id: 'd-partner', orgId: null, partnerId: 'p-1', isDefault: true })], opts);
    expect(screen.queryByTestId('routing-default-use-partner')).toBeNull();
  });

  it('explains that customizing stops following partner changes and can be removed later', () => {
    renderSection([rule({ id: 'd-partner', orgId: null, partnerId: 'p-1', isDefault: true })]);
    expect(screen.getByTestId('routing-default-customize-hint')).toHaveTextContent("stops following changes to the partner's default");
    expect(screen.getByTestId('routing-default-customize-hint')).toHaveTextContent('removed later');
  });

  it('no row anywhere: a synthesized Inbox only row whose Edit opens the default drawer', async () => {
    renderSection([]);
    const def = screen.getByTestId('routing-row-default');
    expect(within(def).getByText('Inbox only')).toBeInTheDocument();
    fireEvent.click(within(def).getByTestId('routing-default-edit'));
    expect(await screen.findByTestId('routing-rule-drawer')).toBeInTheDocument();
  });

  it('renders an exact inherited DTO without edit or delete controls', () => {
    renderSection([{ id: 'inherited', name: 'Partner routing', priority: 5, enabled: true, isDefault: false,
      conditions: { severities: ['high'], monitorKinds: ['cpu'], siteIds: [] }, channelIds: ['ch-partner'],
      escalationPolicyId: null, inherited: true }]);
    const row = screen.getByTestId('routing-row-inherited');
    expect(within(row).getByTestId('routing-rule-partner-wide-badge')).toBeInTheDocument();
    expect(within(row).queryByTestId('routing-row-edit')).toBeNull();
    expect(within(row).queryByTestId('routing-row-delete')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('labels a channel that no longer exists as a deleted channel instead of an id fragment (#12002)', () => {
    renderSection([rule({ id: 'mixed', channelIds: ['ch-org', 'ch-gone-1234567'], missingChannelIds: ['ch-gone-1234567'] })]);
    const row = screen.getByTestId('routing-row-mixed');
    expect(row).toHaveTextContent('Org email');
    expect(within(row).getByTestId('routing-deleted-channel')).toHaveTextContent('Deleted channel');
    expect(row).not.toHaveTextContent('ch-gone-');
    expect(within(row).queryByTestId('routing-no-live-channels')).toBeNull();
  });

  it('flags a rule whose channels are all deleted as having no live channels (#12002)', () => {
    renderSection([rule({ id: 'gone', channelIds: ['ch-gone'], missingChannelIds: ['ch-gone'] })]);
    expect(within(screen.getByTestId('routing-row-gone')).getByTestId('routing-no-live-channels')).toHaveTextContent('No live channels');
    expect(within(screen.getByTestId('routing-row-gone')).queryByTestId('routing-no-channels')).toBeNull();
  });

  it('shows a rule with no channels as such, and says it is skipped (#12002)', () => {
    renderSection([rule({ id: 'empty', channelIds: [] })]);
    const row = screen.getByTestId('routing-row-empty');
    expect(within(row).getByTestId('routing-no-channels')).toHaveTextContent('No channels');
    expect(within(row).getByTestId('routing-no-channels-hint')).toHaveTextContent('Skipped: matching alerts go to the next rule');
    expect(within(row).queryByTestId('routing-no-live-channels')).toBeNull();
    expect(row).not.toHaveTextContent('Send to');
  });

  it('flags the Everything else row when every channel it names is deleted, but not when it is inbox only (#12002)', () => {
    const { rerender } = renderSection([rule({ id: 'd-org', isDefault: true, channelIds: ['ch-gone'], missingChannelIds: ['ch-gone'] })]);
    const def = screen.getByTestId('routing-row-default');
    expect(within(def).getByTestId('routing-deleted-channel')).toHaveTextContent('Deleted channel');
    expect(within(def).getByTestId('routing-no-live-channels')).toBeInTheDocument();
    rerender(<RoutingSection rules={[rule({ id: 'd-org', isDefault: true, channelIds: [] })]} channels={channels} policies={policies}
      currentOrgId="org-1" isPartnerScope={false} defaultOwnerScope="organization" onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect(within(screen.getByTestId('routing-row-default')).getByText('Inbox only')).toBeInTheDocument();
    expect(screen.queryByTestId('routing-no-live-channels')).toBeNull();
  });

  it('new rule drawer posts monitorKinds, severities and escalationPolicyId', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/alerts/routing-rules' && init?.method === 'POST') return json({ data: { id: 'new' } });
      return json({ data: [] });
    });
    renderSection([]);
    fireEvent.click(screen.getByTestId('routing-add-rule'));
    const drawer = await screen.findByTestId('routing-rule-drawer');
    fireEvent.change(within(drawer).getByTestId('routing-rule-name'), { target: { value: 'Disk to NOC' } });
    fireEvent.click(within(drawer).getByTestId('routing-rule-severity-high'));
    fireEvent.click(within(drawer).getByTestId('routing-rule-kind-disk'));
    fireEvent.click(within(drawer).getByLabelText('Partner NOC'));
    fireEvent.change(within(drawer).getByTestId('routing-rule-escalation'), { target: { value: 'ep-1' } });
    fireEvent.click(within(drawer).getByTestId('routing-rule-drawer-save'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/alerts/routing-rules', expect.objectContaining({ method: 'POST' })));
    const post = fetchMock.mock.calls.find(([u, i]) => u === '/alerts/routing-rules' && (i as RequestInit)?.method === 'POST')!;
    expect(JSON.parse((post[1] as RequestInit).body as string)).toMatchObject({
      name: 'Disk to NOC', conditions: { severities: ['high'], monitorKinds: ['disk'] }, channelIds: ['ch-partner'], escalationPolicyId: 'ep-1', enabled: true,
    });
  });
});

it('each button of a rule says what it does and to which rule', () => {
  renderSection([rule({ id: 'r1', name: 'Servers' }), rule({ id: 'r2', name: 'Printers' }), rule({ id: 'd', name: 'Everything else', isDefault: true })]);
  for (const name of ['Servers', 'Printers']) {
    expect(screen.getByRole('button', { name: `Edit: ${name}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Delete: ${name}` })).toBeInTheDocument();
  }
  expect(within(screen.getByTestId('routing-row-default')).getByRole('button', { name: 'Edit: Everything else' })).toBeInTheDocument();
});

describe('RoutingSection: a channel that the list does not hold', () => {
  const unlisted = (answer: () => Response | Promise<Response>) =>
    fetchMock.mockImplementation(async (url: string) => (url.startsWith('/alerts/channels/') ? answer() : json({ data: [] })));
  const partnerRule = (o: Partial<EditableRoutingRule>) => rule({ orgId: null, partnerId: 'p-1', missingChannelIds: [], ...o });
  const all = { currentOrgId: null, isPartnerScope: true };

  it('names the live channel of one organization, which the view of all organizations does not list', async () => {
    unlisted(() => json({ id: 'ch-far', name: 'Northwind pager' }));
    renderSection([partnerRule({ id: 'wide', channelIds: ['ch-partner', 'ch-far'] })], all);
    const row = screen.getByTestId('routing-row-wide');
    expect(within(row).queryByTestId('routing-deleted-channel')).toBeNull();
    await waitFor(() => expect(row).toHaveTextContent('Send to: Partner NOC, Northwind pager'));
    expect(fetchMock.mock.calls).toEqual([['/alerts/channels/ch-far']]);
    // The page has no form to open for it.
    expect(within(row).queryByRole('link', { name: 'Northwind pager' })).toBeNull();
  });

  it.each([404, 403, 500])('says that a channel is not known when it cannot be read (%s), and not that it is deleted', async (status) => {
    // The names are drawn together, so the name of the other channel shows that this answer is in.
    fetchMock.mockImplementation(async (url: string) => (url === '/alerts/channels/ch-named' ? json({ id: 'ch-named', name: 'Northwind pager' }) : json({ error: 'x' }, false, status)));
    renderSection([partnerRule({ id: 'wide', channelIds: ['ch-far'] }), partnerRule({ id: 'second', channelIds: ['ch-named'] })], all);
    await waitFor(() => expect(screen.getByTestId('routing-row-second')).toHaveTextContent('Northwind pager'));
    const row = screen.getByTestId('routing-row-wide');
    expect(row).toHaveTextContent('Send to: Unknown');
    expect(row).not.toHaveTextContent('Deleted channel');
    expect(within(row).queryByTestId('routing-no-live-channels')).toBeNull();
  });

  it('calls nothing deleted when an older server does not say what is', async () => {
    fetchMock.mockImplementation(async (url: string) => (url === '/alerts/channels/ch-named' ? json({ id: 'ch-named', name: 'Northwind pager' }) : json({ error: 'x' }, false, 404)));
    renderSection([rule({ id: 'old', channelIds: ['ch-far'] }), rule({ id: 'named', channelIds: ['ch-named'] }), rule({ id: 'd-org', isDefault: true, channelIds: ['ch-far'] })]);
    await waitFor(() => expect(screen.getByTestId('routing-row-named')).toHaveTextContent('Northwind pager'));
    expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Send to: Unknown');
    expect(screen.queryByTestId('routing-deleted-channel')).toBeNull();
    expect(screen.queryByTestId('routing-no-live-channels')).toBeNull();
  });

  it('believes the answer about the rule over a list that still holds the channel, and asks for no deleted channel', () => {
    renderSection([rule({ id: 'just', channelIds: ['ch-org', 'ch-gone'], missingChannelIds: ['ch-org', 'ch-gone'] })]);
    const row = screen.getByTestId('routing-row-just');
    expect(within(row).getAllByTestId('routing-deleted-channel')).toHaveLength(2);
    expect(within(row).getByTestId('routing-no-live-channels')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the question before the partner\'s default is used names each of its channels the same way', async () => {
    fetchMock.mockImplementation(async (url: string) => (url === '/alerts/channels/ch-far' ? json({ id: 'ch-far', name: 'Northwind pager' }) : json({}, false, 404)));
    renderSection([rule({ id: 'd-org', isDefault: true, missingChannelIds: [] }),
      partnerRule({ id: 'd-partner', isDefault: true, channelIds: ['ch-partner', 'ch-far', 'ch-dark', 'ch-gone'], missingChannelIds: ['ch-gone'] })]);
    fireEvent.click(screen.getByTestId('routing-default-use-partner'));
    await waitFor(() => expect(screen.getByTestId('routing-delete-dialog')).toHaveTextContent('Send to: Partner NOC, Northwind pager, Unknown, Deleted channel'));
  });

  it('the search finds a rule by the name of such a channel', async () => {
    unlisted(() => json({ id: 'ch-far', name: 'Northwind pager' }));
    renderSection([partnerRule({ id: 'wide', name: 'Wide', channelIds: ['ch-far'] }), partnerRule({ id: 'near', name: 'Near', channelIds: ['ch-partner'] })], all);
    await screen.findByText(/Northwind pager/);
    fireEvent.change(screen.getByTestId('routing-search'), { target: { value: 'northwind' } });
    await waitFor(() => expect(screen.queryByTestId('routing-row-near')).toBeNull());
    expect(screen.getByTestId('routing-row-wide')).toBeInTheDocument();
  });
});

describe('the form of a rule names the channels that the list does not hold', () => {
  // The search of a test before stays in the address.
  beforeEach(() => { window.location.hash = ''; });
  const readsFar = async (url: string) => (url === '/alerts/channels/ch-far' ? json({ id: 'ch-far', name: 'Branch pager' })
    : url.startsWith('/alerts/channels/') ? json({ error: 'not found' }, false, 404) : json({ data: [] }));
  const names = () => screen.getAllByTestId('routing-rule-unlisted-channel').map((box) => box.closest('label')!.textContent);

  it('of a rule: deleted, by its name, or not known', async () => {
    fetchMock.mockImplementation(readsFar);
    renderSection([rule({ id: 'r-9', channelIds: ['ch-org', 'ch-gone', 'ch-far', 'ch-dark'], missingChannelIds: ['ch-gone'] })]);
    fireEvent.click(within(screen.getByTestId('routing-row-r-9')).getByTestId('routing-row-edit'));
    await screen.findByTestId('routing-rule-drawer');
    await waitFor(() => expect(names()).toEqual(['Deleted channel', 'Branch pager', expect.stringContaining('Unknown')]));
  });

  it('of the partner row that an organization starts its own from', async () => {
    fetchMock.mockImplementation(readsFar);
    renderSection([rule({ id: 'd-partner', orgId: null, partnerId: 'p-1', isDefault: true, channelIds: ['ch-partner', 'ch-gone', 'ch-far'], missingChannelIds: ['ch-gone'] })]);
    fireEvent.click(screen.getByTestId('routing-default-customize'));
    await screen.findByTestId('routing-rule-drawer');
    await waitFor(() => expect(names()).toEqual(['Deleted channel', 'Branch pager']));
  });
});
