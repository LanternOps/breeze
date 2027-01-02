import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatDate } from '@/lib/dateTimeFormat';
import { encodeListFilter } from '../shared/list';
import PeripheralPage from './PeripheralPage';
import PeripheralPolicyForm from './PeripheralPolicyForm';

const DEVICE = '44444444-4444-4444-8444-444444444444';
const POLICY = '11111111-1111-4111-8111-111111111111';
const POLICY_URL = `/peripherals/policies/${POLICY}`;
const policy = {
  id: POLICY, orgId: 'org-1', name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true,
  exceptions: [], targetType: 'site', targetIds: { siteIds: ['s1'] }, createdAt: '2026-03-01T12:00:00.000Z',
};
const event = {
  id: 'evt-1', orgId: 'org-1', eventType: 'blocked', peripheralType: 'usb', vendor: 'Acme', product: 'Stick', serialNumber: 'SN-7',
  deviceId: DEVICE, deviceName: 'WS-1', policyId: POLICY, policyName: 'Block sticks', occurredAt: '2026-03-01T12:00:00.000Z',
};

const EFFECTIVE_URL = `/peripherals/devices/${DEVICE}/effective`;
const inForce = (id: string, name: string, more: object = {}) => ({ id, name, source: 'organization', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 100, ...more });

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let routes: Record<string, (url: URL, init?: RequestInit) => Response>;
const sent = (method: string) => fetchWithAuth.mock.calls
  .filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([url, init]) => ({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined }));
const activityReads = () => sent('GET').filter(({ url }) => url.startsWith('/peripherals/activity')).map(({ url }) => new URL(url, 'http://x').searchParams);

const signIn = (permissions: Array<[string, string]>, canManagePartnerWide = false) =>
  useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide, permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);
/** A row's link or button stands in the table and in the card of a phone. */
const first = async (role: 'link' | 'button', name: string) => (await screen.findAllByRole(role, { name }))[0]!;
const STORAGE_ONLY = `#policies&policies.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'deviceClass', operator: 'equals', value: 'storage' }] })}`;
/** The address without the page size and order that the list writes into it. */
const address = () => window.location.hash.replace(/&(policies\.)?(size|sort)=[^&]*/g, '');
const openAt = (hash: string) => {
  window.location.hash = hash;
  return render(<PeripheralPage />);
};

beforeEach(() => {
  signIn([['organizations', 'write'], ['devices', 'read']]);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Northwind' }] } as never);
  routes = {
    '/peripherals/policies': () => reply({ data: [policy], pagination: { total: 1 } }),
    [POLICY_URL]: () => reply({ data: policy }),
    [EFFECTIVE_URL]: () => reply({ data: [inForce(POLICY, 'Block sticks')] }),
    '/peripherals/activity': () => reply({ data: [event], pagination: { total: 1 } }),
    '/devices/options': () => reply({ data: [{ id: DEVICE, hostname: 'WS-1', status: 'offline' }] }),
  };
  fetchWithAuth.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://x');
    return routes[url.pathname]?.(url, init) ?? reply({ data: [] });
  });
  showToast.mockReset();
});
afterEach(() => { window.location.hash = ''; });

describe('Peripheral policies', () => {
  it('says how many policies there are when the list does not hold them all', async () => {
    routes['/peripherals/policies'] = () => reply({ data: [policy], pagination: { total: 640 } });
    openAt('#policies');
    expect(await screen.findByText(/first 1 of 640 policies/)).toBeInTheDocument();
  });

  it('opens a policy through a link, and writes the creation date like every other date', async () => {
    openAt('#policies');
    const link = await first('link', 'Block sticks');
    expect(link).toHaveAttribute('href', expect.stringMatching(new RegExp(`^#policies&.*policy=${POLICY}$`)));
    expect(screen.getAllByText(formatDate(policy.createdAt)).length).toBeGreaterThan(0);
    expect(await first('link', 'Northwind')).toBeInTheDocument();
    window.location.hash = `#policies&policy=${POLICY}`;
    fireEvent(window, new HashChangeEvent('hashchange'));
    const form = await screen.findByRole('dialog', { name: 'Edit Peripheral Policy' });
    expect(within(form).getByLabelText('Name')).toHaveValue('Block sticks');
    fireEvent.click(within(form).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(address()).toBe('#policies'));
  });

  it('asks before it switches a policy off, and says that it is off', async () => {
    routes[`${POLICY_URL}/disable`] = () => reply({ data: { ...policy, isActive: false } });
    openAt('#policies');
    fireEvent.click(await first('button', 'Switch off Block sticks'));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Block sticks');
    expect(question).toHaveTextContent(/no longer/);
    expect(sent('POST')).toEqual([]);
    fireEvent.click(screen.getByTestId('peripheral-policy-switch-confirm'));
    await waitFor(() => expect(sent('POST').map(({ url }) => url)).toEqual([`${POLICY_URL}/disable`]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('switches a policy on again with what is stored, and leaves its targets alone', async () => {
    routes['/peripherals/policies'] = (_url, init) => reply({ data: init?.method === 'POST' ? policy : [{ ...policy, isActive: false }], pagination: { total: 1 } });
    routes[POLICY_URL] = () => reply({ data: { ...policy, isActive: false } });
    openAt('#policies');
    fireEvent.click(await first('button', 'Switch on Block sticks'));
    fireEvent.click(await screen.findByTestId('peripheral-policy-switch-confirm'));
    await waitFor(() => expect(sent('POST')).toEqual([{
      url: '/peripherals/policies',
      body: { id: POLICY, name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true },
    }]));
  });

  it('offers no change of a partner-wide policy to someone who may not manage those, and says who can', async () => {
    routes['/peripherals/policies'] = () => reply({ data: [{ ...policy, orgId: null }], pagination: { total: 1 } });
    routes[POLICY_URL] = () => reply({ data: { ...policy, orgId: null } });
    openAt(`#policies&policy=${POLICY}`);
    await waitFor(() => expect(document.querySelector('a[aria-current="true"]')).toHaveTextContent('Block sticks'));
    await waitFor(() => expect(sent('GET').map(({ url }) => url)).toContain(POLICY_URL));
    expect(await screen.findByText(/“Block sticks” applies to all organizations\. Only someone who manages/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Switch off/ })).toBeNull();
    expect(within(screen.getByRole('dialog')).queryByRole('textbox')).toBeNull();
  });

  it('shows a reader the policy of the address with its exceptions, and no field to change', async () => {
    signIn([['devices', 'read']]);
    routes[POLICY_URL] = () => reply({ data: { ...policy, exceptions: [{ vendor: 'Acme', serialNumber: 'SN-7', allow: false, reason: 'Lab' }] } });
    openAt(`#policies&policy=${POLICY}`);
    const view = await screen.findByRole('dialog', { name: 'Block sticks' });
    for (const text of ['Storage', 'Block', 'Specific sites (1)', 'Vendor: Acme', 'Serial Number: SN-7', 'Reason: Lab']) {
      expect(within(view).getByText(text)).toBeInTheDocument();
    }
    expect(view).toHaveTextContent('View only.');
    expect(view.querySelector('input, select, textarea, [role="switch"]')).toBeNull();
    fireEvent.click(within(view).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(address()).toBe('#policies'));
    // From the list, the name opens it too.
    expect(await first('link', 'Block sticks')).toHaveAttribute('href', expect.stringContaining(`policy=${POLICY}`));
  });

  it('asks for as many policies as one answer holds', async () => {
    openAt('#policies');
    await first('link', 'Block sticks');
    expect(sent('GET').map(({ url }) => url)).toContain('/peripherals/policies?limit=500');
  });

  it('drops what the server would refuse: unknown filters, and an id that is none', async () => {
    openAt('#policies&class=floppy&action=explode&active=maybe&policy=pol-1');
    await first('link', 'Block sticks');
    expect(sent('GET').map(({ url }) => url)).toEqual(['/peripherals/policies?limit=500']);
    expect(window.location.hash).not.toContain('filters');
    expect(screen.queryByTestId('peripheral-policy-open-error')).toBeNull();
  });

  it('closing a policy that was opened from the list steps back to the list: the next Back leaves it', async () => {
    window.history.pushState(null, '', '#activity');
    window.history.pushState(null, '', '#policies&class=storage');
    render(<PeripheralPage />);
    fireEvent.click(await first('link', 'Block sticks'));
    fireEvent.click(within(await screen.findByTestId('peripheral-policy-form')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
    await new Promise((done) => setTimeout(done, 50));
    expect(address()).toBe(STORAGE_ONLY);
    window.history.back();
    await waitFor(() => expect(address()).toBe('#activity'));
  });

  it('closing a policy that was opened from an event does not step back', async () => {
    window.history.pushState(null, '', '#activity');
    render(<PeripheralPage />);
    fireEvent.click(await first('link', 'Block sticks'));
    fireEvent.click(within(await screen.findByTestId('peripheral-policy-form')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
    await new Promise((done) => setTimeout(done, 50));
    expect(address()).toBe('#policies');
  });

  it('an older address keeps its filters, and another one is added to them', async () => {
    openAt('#policies&action=block');
    await first('link', 'Block sticks');
    const bar = within(screen.getByTestId('peripheral-policies-filter'));
    expect(bar.getByRole('button', { name: /^Remove .*Block/ })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('peripheral-policies-filter-add'));
    fireEvent.click(within(await screen.findByTestId('peripheral-policies-filter-fields')).getByRole('button', { name: 'Device class' }));
    await waitFor(() => expect(sent('GET').map(({ url }) => url)).toContain('/peripherals/policies?deviceClass=storage&action=block&limit=500'));
  });
});

describe('Peripheral policies, as they are now', () => {
  it('opens and switches on the stored policy, not the older row of the list', async () => {
    const stored = { ...policy, isActive: false, action: 'read_only', exceptions: [{ vendor: 'Acme', allow: true }] };
    routes['/peripherals/policies'] = (_url, init) => reply({ data: init?.method === 'POST' ? stored : [{ ...policy, isActive: false }], pagination: { total: 1 } });
    routes[POLICY_URL] = () => reply({ data: stored });
    const page = openAt(`#policies&policy=${POLICY}`);
    expect(await screen.findByLabelText('Vendor')).toHaveValue('Acme');
    page.unmount();
    openAt('#policies');
    fireEvent.click(await first('button', 'Switch on Block sticks'));
    // The question names the rule that is sent, not the one of the older row.
    expect(await screen.findByText(/Read Only” applies again/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('peripheral-policy-switch-confirm'));
    await waitFor(() => expect(sent('POST').map(({ body }) => body.action)).toEqual(['read_only']));
  });

  it('asks nothing when the policy was switched on in the meantime, and reads the list again', async () => {
    let active = false;
    routes['/peripherals/policies'] = () => reply({ data: [{ ...policy, isActive: active }], pagination: { total: 1 } });
    openAt('#policies');
    const on = await first('button', 'Switch on Block sticks');
    active = true;
    fireEvent.click(on);
    expect(await first('button', 'Switch off Block sticks')).toBeInTheDocument();
    expect(screen.queryByTestId('peripheral-policy-switch-confirm')).toBeNull();
  });

  it('says that a policy to switch on could not be read', async () => {
    routes['/peripherals/policies'] = () => reply({ data: [{ ...policy, isActive: false }], pagination: { total: 1 } });
    routes[POLICY_URL] = () => reply({ error: 'No' }, 500);
    openAt('#policies');
    fireEvent.click(await first('button', 'Switch on Block sticks'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('peripheral-policy-switch-confirm')).toBeNull();
  });

  it('opens a policy again as it was just saved, and keeps the filters on the way', async () => {
    let stored = policy;
    routes['/peripherals/policies'] = (_url, init) => {
      if (init?.method === 'POST') stored = { ...stored, ...JSON.parse(String(init.body)) };
      return reply({ data: init?.method === 'POST' ? stored : [stored], pagination: { total: 1 } });
    };
    routes[POLICY_URL] = () => reply({ data: stored });
    openAt('#policies&class=storage');
    fireEvent.click(await first('link', 'Block sticks'));
    fireEvent.change(await screen.findByTestId('peripheral-policy-action'), { target: { value: 'read_only' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Policy/ }));
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
    expect(address()).toBe(STORAGE_ONLY);
    fireEvent.click(await first('link', 'Block sticks'));
    expect(await screen.findByTestId('peripheral-policy-action')).toHaveValue('read_only');
  });

  it('asks before Back drops what was typed into an open policy', async () => {
    openAt('#policies');
    fireEvent.click(await first('link', 'Block sticks'));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Block all sticks' } });
    // Back, as the browser does it: the address changes first, then the event names the one that was left.
    const oldURL = window.location.href;
    window.history.replaceState(null, '', '#policies');
    fireEvent(window, new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
    expect(await screen.findByTestId('settings-discard-confirm')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Block all sticks');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
  });

  it('says that a policy could not be opened', async () => {
    routes[POLICY_URL] = () => reply({ error: 'No' }, 500);
    openAt(`#policies&policy=${POLICY}`);
    expect(await screen.findByTestId('peripheral-policy-open-error')).toBeInTheDocument();
  });
});

describe('Peripheral policy form', () => {
  it('passes on that the devices were not told of the change', async () => {
    routes['/peripherals/policies'] = () => reply({ data: policy, warning: 'Not distributed yet' });
    render(<PeripheralPolicyForm policy={policy} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Update Policy/ }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'Not distributed yet' }));
  });

  it('sends the exceptions only when they were changed here, so that a change made meanwhile stays', async () => {
    const stored = { ...policy, exceptions: [{ vendor: 'Acme', allow: true }] };
    routes['/peripherals/policies'] = () => reply({ data: stored });
    render(<PeripheralPolicyForm policy={stored} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Block all sticks' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Policy/ }));
    await waitFor(() => expect(sent('POST')).toHaveLength(1));
    expect(sent('POST')[0]!.body).toMatchObject({ name: 'Block all sticks' });
    expect(sent('POST')[0]!.body).not.toHaveProperty('exceptions');
    fireEvent.change(await screen.findByLabelText('Vendor'), { target: { value: 'Other' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /Update Policy/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Update Policy/ }));
    await waitFor(() => expect(sent('POST')).toHaveLength(2));
    expect(sent('POST')[1]!.body.exceptions).toEqual([{ vendor: 'Other', allow: true }]);
  });

  it('names the exception that says nothing to match, and saves nothing', async () => {
    render(<PeripheralPolicyForm policy={policy} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Add Exception/ }));
    fireEvent.change(screen.getByTestId('peripheral-policy-exception-reason-0'), { target: { value: 'Backup stick' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Policy/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Exception 1 needs a vendor, a product or a serial number');
    expect(sent('POST')).toEqual([]);
    expect(screen.getByTestId('peripheral-policy-exception-reason-0')).toHaveValue('Backup stick');
  });

  it('asks before it throws away what was typed', async () => {
    const onClose = vi.fn();
    render(<PeripheralPolicyForm policy={policy} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Block all sticks' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    // Escape answers the question only: the form and the text stay.
    fireEvent.keyDown(await screen.findByTestId('settings-discard-confirm'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('settings-discard-confirm')).toBeNull());
    expect(screen.getByLabelText('Name')).toHaveValue('Block all sticks');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('Peripheral activity', () => {
  it('an older address keeps its filters, and the bar names each', async () => {
    openAt('#activity&type=usb&vendor=Acme&from=2026-03-01&to=2026-03-02');
    const bar = within(await screen.findByTestId('peripheral-activity-filter'));
    expect(bar.getByPlaceholderText('Vendor (whole name)')).toHaveValue('Acme');
    await first('link', 'Block sticks');
    const chips = bar.getAllByRole('button', { name: /^Remove / }).map((chip) => chip.getAttribute('aria-label'));
    expect(chips).toEqual([expect.stringMatching(/Peripheral type.*USB/), expect.stringMatching(/Occurred at/), expect.stringMatching(/Occurred at/)]);
    const [asked] = activityReads();
    expect(asked!.get('start')).toBe(new Date('2026-03-01T00:00:00').toISOString());
    expect(asked!.get('end')).toBe(new Date('2026-03-02T23:59:59.999').toISOString());
  });

  it('drops what the server would refuse from the address', async () => {
    openAt(`#activity&event=exploded&type=${'x'.repeat(41)}&vendor=${'v'.repeat(256)}&from=yesterday&to=2026-99-01&page=99999999999999999999`);
    await first('link', 'Block sticks');
    expect(activityReads().map(String)).toEqual(['limit=50&offset=0']);
    expect(screen.getByText(/last 24 hours/)).toBeInTheDocument();
  });

  it('says that it shows the last 24 hours when no dates are chosen', async () => {
    openAt('#activity');
    expect(await screen.findByText(/last 24 hours/)).toBeInTheDocument();
  });

  it('says that a period is too long instead of asking for it', async () => {
    openAt('#activity&from=2026-01-01&to=2026-06-01');
    expect(await screen.findByRole('alert')).toHaveTextContent('90 days');
    expect(activityReads()).toEqual([]);
  });

  it('leads from an event to its policy and its device, with the state and the menu of the device', async () => {
    openAt('#activity');
    expect(await first('link', 'Block sticks')).toHaveAttribute('href', `#policies&policy=${POLICY}`);
    expect(await first('link', 'WS-1')).toHaveAttribute('href', `/devices/${DEVICE}`);
    expect((await screen.findAllByText('Offline')).length).toBeGreaterThan(0);
  });

  it('offers no link to a policy that this person cannot read', async () => {
    routes['/peripherals/activity'] = () => reply({ data: [{ ...event, policyName: null }], pagination: { total: 1 } });
    openAt('#activity');
    for (const id of await screen.findAllByText(`${POLICY.slice(0, 8)}...`)) expect(id.closest('a')).toBeNull();
  });

  it('reads an end without a start as that one day, says so, and does not fill in the start', async () => {
    openAt('#activity&to=2026-03-05');
    expect(await screen.findByText(/only that day/)).toBeInTheDocument();
    expect(within(screen.getByTestId('peripheral-activity-filter')).getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
    await waitFor(() => expect(activityReads().at(-1)!.get('start')).toBe(new Date('2026-03-05T00:00:00').toISOString()));
  });

  it('keeps the space of a vendor that is still being typed', async () => {
    openAt('#activity');
    const vendor = await screen.findByRole('textbox', { name: /Vendor/ });
    fireEvent.change(vendor, { target: { value: 'Acme ' } });
    await waitFor(() => expect(activityReads().at(-1)!.get('vendor')).toBe('Acme'));
    expect(vendor).toHaveValue('Acme ');
  });

});

describe('Allowing a blocked peripheral from its event', () => {
  const allow = () => first('button', 'Allow Stick');

  it('opens the stored policy with the numbers filled in, and saves only when the person does', async () => {
    const stored = { ...policy, exceptions: [{ vendor: 'Other', allow: true }] };
    routes[POLICY_URL] = () => reply({ data: stored });
    routes['/peripherals/policies'] = () => reply({ data: stored });
    openAt('#activity&event=blocked');
    fireEvent.click(await allow());
    const form = await screen.findByTestId('peripheral-policy-form');
    expect(within(form).getByTestId('peripheral-policy-exception-vendor-1')).toHaveValue('Acme');
    expect(within(form).getByTestId('peripheral-policy-exception-product-1')).toHaveValue('Stick');
    expect(within(form).getByTestId('peripheral-policy-exception-serialNumber-1')).toHaveValue('SN-7');
    expect(within(form).getByText(/Exception 2 was filled in from the event/)).toHaveTextContent('allows this peripheral on every device');
    expect(within(form).queryByText(/Other policies/)).toBeNull();
    expect(sent('POST')).toEqual([]);
    fireEvent.click(within(form).getByRole('button', { name: /Update Policy/ }));
    await waitFor(() => expect(sent('POST')).toHaveLength(1));
    expect(sent('POST')[0]!.body).toMatchObject({ id: POLICY, exceptions: [{ vendor: 'Other', allow: true }, { vendor: 'Acme', product: 'Stick', serialNumber: 'SN-7', allow: true }] });
    expect(sent('POST')[0]!.body).not.toHaveProperty('targetIds');
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
    // Still on the events, with their filter.
    expect(address()).toBe(`#activity&filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'eventType', operator: 'equals', value: 'blocked' }] })}`);
  });

  it('asks before what was filled in is lost', async () => {
    openAt('#activity');
    fireEvent.click(await allow());
    const form = await screen.findByTestId('peripheral-policy-form');
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('settings-discard-confirm')).toBeInTheDocument();
    expect(screen.getByTestId('peripheral-policy-form')).toBeInTheDocument();
  });

  it('asks before another tab takes the form away', async () => {
    openAt('#activity');
    fireEvent.click(await allow());
    await screen.findByTestId('peripheral-policy-form');
    window.location.hash = '#policies';
    expect(await screen.findByTestId('settings-discard-confirm')).toBeInTheDocument();
    expect(screen.getByTestId('peripheral-policy-form')).toBeInTheDocument();
  });

  it('says that an exception without a serial number allows more than this one', async () => {
    routes['/peripherals/activity'] = () => reply({ data: [{ ...event, serialNumber: null }], pagination: { total: 1 } });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/Without a serial number it allows every “Stick” from “Acme”/)).toBeInTheDocument();
  });

  it('adds nothing when the policy allows it already, and says so', async () => {
    routes[POLICY_URL] = () => reply({ data: { ...policy, exceptions: [{ serialNumber: 'sn-7', allow: true }] } });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/Exception 1 allows it already/)).toBeInTheDocument();
    expect(screen.queryByTestId('peripheral-policy-exception-vendor-1')).toBeNull();
    // Changed by hand, it is no longer the one that was there already.
    fireEvent.change(screen.getByTestId('peripheral-policy-exception-vendor-0'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByTestId('peripheral-policy-exception-serialNumber-0'), { target: { value: '' } });
    expect(screen.queryByText(/allows it already/)).toBeNull();
    expect(screen.getByText(/Exception 1 allows the peripheral from the event/)).toHaveTextContent('allows everything from “Acme”');
  });

  it.each([
    ['an exception that has expired', { serialNumber: 'SN-7', allow: true, expiresAt: '2026-01-01T00:00:00.000Z' }],
    ['an exception that does not allow', { serialNumber: 'SN-7', allow: false }],
    ['an exception that does not say whether it allows', { serialNumber: 'SN-7' }],
  ])('does not count %s as allowing it', async (_name, exception) => {
    routes[POLICY_URL] = () => reply({ data: { ...policy, exceptions: [exception] } });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByTestId('peripheral-policy-exception-serialNumber-1')).toHaveValue('SN-7');
  });

  describe('what the exception allows', () => {
    const field = (name: string) => screen.findByTestId(`peripheral-policy-exception-${name}-0`);
    const type = async (name: string, value: string) => fireEvent.change(await field(name), { target: { value } });
    beforeEach(async () => {
      openAt('#activity');
      fireEvent.click(await allow());
      expect(await screen.findByText(/allows this peripheral on every device/)).toBeInTheDocument();
    });

    it('follows the serial number when it is cleared', async () => {
      await type('serialNumber', '');
      expect(screen.getByText(/allows every “Stick” from “Acme”/)).toBeInTheDocument();
      expect(screen.queryByText(/allows this peripheral on every device/)).toBeNull();
      await type('product', '');
      expect(screen.getByText(/allows everything from “Acme”/)).toBeInTheDocument();
    });

    it('says when it no longer allows the peripheral of the event', async () => {
      await type('serialNumber', 'SN-8');
      expect(screen.getByText(/no exception allows the peripheral from the event/)).toBeInTheDocument();
      expect(screen.queryByText(/allows this peripheral on every device/)).toBeNull();
      await type('serialNumber', 'SN-7');
      expect(screen.queryByText(/no exception allows/)).toBeNull();
      fireEvent.click(await field('allow'));
      expect(screen.getByText(/no exception allows the peripheral from the event/)).toBeInTheDocument();
    });

    it('is said of another exception that takes its place', async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove exception 1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add Exception' }));
      await type('vendor', 'Acme');
      expect(screen.getByText(/Exception 1 allows the peripheral from the event/)).toHaveTextContent('allows everything from “Acme”');
      expect(screen.queryByText(/was filled in/)).toBeNull();
    });

    it('is not said of an exception that was removed', async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove exception 1' }));
      expect(screen.queryByText(/was filled in from the event/)).toBeNull();
      expect(screen.getByText(/no exception allows the peripheral from the event/)).toBeInTheDocument();
    });
  });

  it('names the other policies that can block the peripheral on that device', async () => {
    routes[EFFECTIVE_URL] = () => reply({ data: [
      inForce(POLICY, 'Block sticks'), inForce('p-2', 'Block all USB', { deviceClass: 'all_usb' }),
      inForce('p-3', 'No headsets', { deviceClass: 'bluetooth' }), inForce('p-4', 'Watch', { deviceClass: 'all_usb', action: 'alert' }),
    ] });
    openAt('#activity');
    fireEvent.click(await allow());
    // The event does not say which of the two decides for this peripheral: the person chooses.
    expect(await screen.findByText(/More than one policy can block it on WS-1 today/)).toBeInTheDocument();
    expect(screen.queryByTestId('peripheral-policy-form')).toBeNull();
    expect(screen.getByRole('button', { name: 'Allow in “Block all USB”' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /headsets|Watch/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow in “Block sticks”' }));
    const note = await screen.findByText(/Other policies can still block it on WS-1/);
    expect(note).toHaveTextContent('Block all USB');
    expect(note).not.toHaveTextContent(/Block sticks|headsets|Watch/);
  });

  it('does not open a policy that no longer blocks the peripheral, but offers the one that does', async () => {
    const NEWER = '22222222-2222-4222-8222-222222222222';
    routes[EFFECTIVE_URL] = () => reply({ data: [inForce(NEWER, 'Block everything')] });
    routes[`/peripherals/policies/${NEWER}`] = () => reply({ data: { ...policy, id: NEWER, name: 'Block everything' } });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/“Block sticks” does not block it on WS-1 today/)).toBeInTheDocument();
    expect(screen.queryByTestId('peripheral-policy-form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow in “Block everything”' }));
    const form = await screen.findByTestId('peripheral-policy-form');
    expect(within(form).getByLabelText('Name')).toHaveValue('Block everything');
    expect(within(form).getByTestId('peripheral-policy-exception-serialNumber-0')).toHaveValue('SN-7');
  });

  it('names a policy for all organizations without offering it to someone who cannot change it', async () => {
    routes[EFFECTIVE_URL] = () => reply({ data: [inForce('p-9', 'Everywhere', { source: 'partner' })] });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/“Everywhere” applies to all organizations/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Allow in/ })).toBeNull();
  });

  it('says that nothing blocks it today, and closes', async () => {
    routes[EFFECTIVE_URL] = () => reply({ data: [] });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/No policy blocks it there today/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(/No policy blocks it there today/)).toBeNull();
  });

  it('opens the policy of the event when it cannot tell what applies today, and says so', async () => {
    routes[EFFECTIVE_URL] = () => reply({ error: 'boom' }, 500);
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByTestId('peripheral-policy-form')).toBeInTheDocument();
    expect(screen.getByText(/could not be checked/)).toBeInTheDocument();
  });

  it('is offered only for a blocked peripheral that can be told apart, to someone who may change policies', async () => {
    const rows = [
      { ...event, id: 'e2', eventType: 'connected' },
      { ...event, id: 'e3', vendor: null, product: null, serialNumber: null },
      { ...event, id: 'e4', policyName: null },
    ];
    routes['/peripherals/activity'] = () => reply({ data: rows, pagination: { total: 3 } });
    const page = openAt('#activity');
    await screen.findAllByRole('link', { name: 'WS-1' });
    expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull();
    page.unmount();
    signIn([['devices', 'read']]);
    routes['/peripherals/activity'] = () => reply({ data: [event], pagination: { total: 1 } });
    openAt('#activity');
    await screen.findAllByRole('link', { name: 'WS-1' });
    expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull();
    expect(screen.getByText(/do not have permission to change peripheral policies/)).toBeInTheDocument();
  });

  it('says who can change a policy for all organizations', async () => {
    routes[POLICY_URL] = () => reply({ data: { ...policy, orgId: null } });
    openAt('#activity');
    fireEvent.click(await allow());
    expect(await screen.findByText(/Only someone who manages/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(/Only someone who manages/)).toBeNull();
  });
});
