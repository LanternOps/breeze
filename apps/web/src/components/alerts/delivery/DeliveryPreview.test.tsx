import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
import DeliveryPreview from './DeliveryPreview';
import DeliveryRuleSetPreview from './DeliveryRuleSetPreview';
const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body }) as Response;
const answer = { skippedChannelIds: [], source: 'routing_rule', channelIds: ['ch'], escalationPolicyId: 'ep',
  routingRuleId: 'r', routingRuleName: 'Pages', display: 'API English display',
  description: { channels: [{ id: 'ch', name: 'PagerDuty', enabled: true }],
    escalationPolicy: { id: 'ep', name: 'On-call' }, owner: 'partner' } };
beforeEach(() => { vi.clearAllMocks(); window.location.hash = ''; fetchMock.mockResolvedValue(json(answer)); });
describe('DeliveryPreview', () => {
  it('shows channel names, partner provenance, and independently resolved escalation', async () => {
    render(<DeliveryPreview orgId="org-1" severity="critical" kind="cpu" />);
    expect(await screen.findByTestId('delivery-preview-result')).toHaveTextContent('Critical → PagerDuty');
    expect(screen.getByTestId('delivery-preview-result')).toHaveTextContent('Partner rule: Pages');
    expect(screen.getByTestId('delivery-preview-result')).toHaveTextContent('Escalates via On-call');
    expect(fetchMock.mock.calls[0]![0]).toContain('kind=cpu');
    expect(fetchMock.mock.calls[0]![0]).not.toContain('monitorId=');
  });
  it('shows skipped destinations and still shows independent escalation', async () => {
    fetchMock.mockResolvedValue(json({ ...answer, channelIds: [], skippedChannelIds: [
      { id: 'disabled-channel', reason: 'disabled' }, { id: 'foreign-channel', reason: 'unavailable' }, { id: 'gone-channel', reason: 'unavailable' },
    ] }));
    render(<DeliveryPreview orgId="org-1" severity="high" channels={[{ id: 'disabled-channel', name: 'Night mail' }]} />);
    const result = await screen.findByTestId('delivery-preview-result');
    expect(result).toHaveTextContent('Skipped Night mail: disabled');
    expect(screen.getAllByText('Skipped a channel that is not in this list: unavailable')).toHaveLength(2);
    expect(result).not.toHaveTextContent('foreign-channel');
    expect(result).toHaveTextContent('Escalates via On-call');
  });
  // #13382: with nothing matched the Everything else row still lands the alert in the inbox, as that row says.
  it('names the Everything else row and Inbox only when no row matched', async () => {
    fetchMock.mockResolvedValue(json({ ...answer, source: 'none', channelIds: [], escalationPolicyId: null,
      description: { channels: [], escalationPolicy: null, owner: null } }));
    render(<DeliveryPreview orgId="org-1" severity="low" />);
    const result = await screen.findByTestId('delivery-preview-result');
    expect(result).toHaveTextContent('Low → Inbox only');
    expect(result).toHaveTextContent('Everything else');
    expect(result).not.toHaveTextContent('Do not notify');
  });
  it('keeps Do not notify for a monitor set to no delivery', async () => {
    fetchMock.mockResolvedValue(json({ ...answer, source: 'monitor_none', channelIds: [], escalationPolicyId: null,
      description: { channels: [], escalationPolicy: null, owner: null } }));
    render(<DeliveryPreview orgId="org-1" severity="low" monitorId="m-1" />);
    expect(await screen.findByTestId('delivery-preview-result')).toHaveTextContent('Low → Do not notify');
  });
  it('shows the explicit draft escalation instead of the row escalation', async () => {
    render(<DeliveryPreview orgId="org-1" severity="critical" escalationOverride={{ id: 'draft', name: 'Weekend' }} />);
    expect(await screen.findByTestId('delivery-preview-result')).toHaveTextContent('Escalates via Weekend');
    expect(screen.getByTestId('delivery-preview-result')).not.toHaveTextContent('On-call');
  });
  it('asks for a concrete organization without guessing a partner-wide result', () => {
    render(<DeliveryPreview orgId={null} severity="high" />);
    expect(screen.getByText('Select an organization to preview delivery.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('shows errors and retries instead of inventing an inbox-only result', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Unavailable' }, 500));
    render(<DeliveryPreview orgId="org-1" severity="high" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not preview delivery.');
    expect(screen.queryByTestId('delivery-preview-result')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('delivery-preview-result')).toBeInTheDocument();
  });
  it('does not render an old response after changing organization', async () => {
    let finishOld!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }));
    const view = render(<DeliveryPreview orgId="old" severity="high" />);
    view.rerender(<DeliveryPreview orgId="new" severity="high" />);
    await screen.findByTestId('delivery-preview-result');
    await act(async () => finishOld(json({ ...answer, routingRuleName: 'Old org' })));
    expect(screen.getByTestId('delivery-preview-result')).not.toHaveTextContent('Old org');
  });
  it('re-resolves when refreshToken changes, e.g. after a routing rule is created/edited (G1-3)', async () => {
    const view = render(<DeliveryPreview orgId="org-1" severity="high" refreshToken={0} />);
    await screen.findByTestId('delivery-preview-result');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.rerender(<DeliveryPreview orgId="org-1" severity="high" refreshToken={1} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
  it('stores rule-set preview selection in the hash, not the page query', async () => {
    fetchMock.mockImplementation(async url => url.startsWith('/orgs/sites') ? json({ data: [] }) : json(answer));
    render(<DeliveryRuleSetPreview orgId="org-1" />);
    fireEvent.change(screen.getByTestId('delivery-preview-severity'), { target: { value: 'critical' } });
    await waitFor(() => expect(window.location.hash).toBe('#preview/critical/all/all'));
    expect(window.location.search).toBe('');
  });
});
describe('DeliveryRuleSetPreview for a person who is limited to some sites', () => {
  const resolves = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/alerts/delivery/resolve'));
  const withSites = (sites: () => Promise<Response>) => fetchMock.mockImplementation((url) => (String(url).startsWith('/orgs/sites') ? sites() : Promise.resolve(json(answer))));
  const options = () => [...screen.getByTestId<HTMLSelectElement>('delivery-preview-site').options].map((option) => option.textContent);

  it('starts with the first of their sites and never asks without one', async () => {
    withSites(async () => json({ data: [{ id: 's-1', name: 'Branch' }, { id: 's-2', name: 'Head office' }] }));
    render(<DeliveryRuleSetPreview siteLimited orgId="org-1" />);
    expect(await screen.findByTestId('delivery-preview-result')).toBeInTheDocument();
    expect(options()).toEqual(['Branch', 'Head office']);
    expect(screen.getByTestId('delivery-preview-site')).toHaveValue('s-1');
    expect(resolves()).toHaveLength(1);
    expect(resolves()[0]).toContain('siteId=s-1');
  });
  it('says that they have no site, and asks nothing', async () => {
    withSites(async () => json({ data: [] }));
    render(<DeliveryRuleSetPreview siteLimited orgId="org-1" />);
    expect(await screen.findByTestId('delivery-preview-no-site')).toHaveTextContent('You have no site in this organization, so there is no alert to test.');
    expect(screen.getByTestId('delivery-preview-site')).toBeDisabled();
    expect(resolves()).toEqual([]);
  });
  it('does not say that they have no site while the sites are read, nor when that failed', async () => {
    let fail: (reason: Error) => void = () => {};
    withSites(() => new Promise((_resolve, reject) => { fail = reject; }));
    render(<DeliveryRuleSetPreview siteLimited orgId="org-1" />);
    expect(screen.getByRole('status')).toHaveTextContent('Resolving delivery…');
    await act(async () => fail(new Error('offline')));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load sites.');
    expect(screen.queryByTestId('delivery-preview-no-site')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(resolves()).toEqual([]);
    withSites(async () => json({ data: [{ id: 's-1', name: 'Head office' }] }));
    fireEvent.click(screen.getByTestId('delivery-preview-sites-retry'));
    expect(await screen.findByTestId('delivery-preview-result')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  describe('while it is not known whether they are limited', () => {
    const twoSites = () => withSites(async () => json({ data: [{ id: 's-1', name: 'Branch' }, { id: SITE, name: 'Head office' }] }));
    const SITE = '00000000-0000-4000-8000-000000000002';
    afterEach(() => vi.useRealTimers());

    it('asks nothing, and then only for one of their sites', async () => {
      twoSites();
      const view = render(<DeliveryRuleSetPreview siteLimitUnknown orgId="org-1" />);
      await waitFor(() => expect(options()).toEqual(['No site', 'Branch', 'Head office']));
      expect(screen.getByRole('status')).toHaveTextContent('Resolving delivery…');
      expect(resolves()).toEqual([]);
      view.rerender(<DeliveryRuleSetPreview siteLimited orgId="org-1" />);
      expect(await screen.findByTestId('delivery-preview-result')).toBeInTheDocument();
      expect(resolves()).toHaveLength(1);
      expect(resolves()[0]).toContain('siteId=s-1');
    });
    it('asks at once for a site that the person chooses', async () => {
      twoSites();
      render(<DeliveryRuleSetPreview siteLimitUnknown orgId="org-1" />);
      await waitFor(() => expect(options()).toHaveLength(3));
      fireEvent.change(screen.getByTestId('delivery-preview-site'), { target: { value: SITE } });
      expect(await screen.findByTestId('delivery-preview-result')).toBeInTheDocument();
      expect(resolves()).toHaveLength(1);
      expect(resolves()[0]).toContain(`siteId=${SITE}`);
    });
    it('asks as for everybody when that stays unknown', async () => {
      vi.useFakeTimers();
      twoSites();
      render(<DeliveryRuleSetPreview siteLimitUnknown orgId="org-1" />);
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(resolves()).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(resolves()).toHaveLength(1);
      expect(screen.getByTestId('delivery-preview-result')).toBeInTheDocument();
    });
  });
  it('a person without the limit still starts without a site', async () => {
    withSites(async () => json({ data: [{ id: 's-1', name: 'Head office' }] }));
    render(<DeliveryRuleSetPreview orgId="org-1" />);
    await waitFor(() => expect(options()).toEqual(['No site', 'Head office']));
    expect(screen.getByTestId('delivery-preview-site')).toHaveValue('all');
    expect(resolves()[0]).not.toContain('siteId=');
  });
});
