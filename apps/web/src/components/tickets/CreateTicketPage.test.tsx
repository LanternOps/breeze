import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CreateTicketPage from './CreateTicketPage';
import { fetchAndApplyPreferences, fetchWithAuth } from '../../stores/auth';
import { i18n, loadLocale } from '../../lib/i18n';
import { confirmLeave } from '../../lib/unsavedWork';
import type { OrgScopeState } from '../../hooks/useOrgScope';

const auth = vi.hoisted(() => ({ permissions: undefined as Array<{ resource: string; action: string }> | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // Without end, until a test lets it end.
  fetchAndApplyPreferences: vi.fn(() => new Promise<void>(() => {})),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u-1', permissions: auth.permissions } }),
}));

const mockUseOrgScope = vi.fn<() => OrgScopeState>();
vi.mock('../../hooks/useOrgScope', () => ({
  useOrgScope: () => mockUseOrgScope()
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const applyOrgSwitch = vi.fn();
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: (...args: unknown[]) => applyOrgSwitch(...args) }));

// Mock authScope so each test can control getJwtClaims behaviour.
import type { JwtClaims } from '../../lib/authScope';
const mockGetJwtClaims = vi.fn((): JwtClaims => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => mockGetJwtClaims(),
  loginPathWithNext: () => '/login?next=%2Ftickets%2Fnew'
}));

const fetchMock = vi.mocked(fetchWithAuth);
const DEVICE_READER = [{ resource: 'devices', action: 'read' }];

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const emptyDeviceOptionsResponse = () => makeJsonResponse({
  data: [],
  page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
});

function mockOptionsApi() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/orgs/organizations?page=1&limit=100') {
      return makeJsonResponse({ data: [{ id: 'org-a', name: 'Org A' }, { id: 'org-b', name: 'Org B' }] });
    }
    if (url === '/ticket-categories') {
      return makeJsonResponse({ data: [{ id: 'cat-1', name: 'Hardware', isActive: true }] });
    }
    if (url.startsWith('/devices/options?')) {
      return makeJsonResponse({
        data: [{ id: 'dev-1', hostname: 'PC-1', displayName: 'PC-1', osType: 'windows', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
    }
    if (url.startsWith('/tickets/requesters?orgId=')) {
      return makeJsonResponse({ data: [{ id: 'pu-1', name: 'Jane Doe', email: 'jane@example.com' }] });
    }
    if (/^\/orgs\/organizations\/[^/]+\/contacts\?/.test(url)) {
      return makeJsonResponse({ data: [{ id: 'contact-1', name: 'Customer Contact', email: 'contact@example.com' }], pagination: { total: 1 } });
    }
    if (url.startsWith('/ticket-forms/available')) {
      return makeJsonResponse({
        data: [{
          id: 'form-1', name: 'New user onboarding', description: 'HR intake', categoryId: 'cat-1',
          fields: [
            { key: 'affected_user', label: 'Affected user', type: 'text', required: true },
            { key: 'needs_vpn', label: 'Needs VPN', type: 'checkbox', required: false }
          ],
          defaultPriority: 'high', defaultTags: ['onboarding'], titleTemplate: 'Onboard {{affected_user}}'
        }]
      });
    }
    if (url === '/tickets' && init?.method === 'POST') {
      return makeJsonResponse({ data: { id: 'tk-9', internalNumber: 'T-2026-0009' } });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

const readDevices = () => fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?'));
/** The device the ticket will carry, '' for none. */
const chosenDevice = () => screen.queryByTestId('create-ticket-device-name')?.getAttribute('data-device-id') ?? '';
const pickDevice = async (name: string) => {
  fireEvent.click(screen.getByTestId('create-ticket-device-open'));
  fireEvent.click(await screen.findByRole('radio', { name: new RegExp(name) }));
};
const chooseOrg = (id: string) => fireEvent.change(screen.getByTestId('create-ticket-org-input'), { target: { value: id } });
/** The box is on screen before its list is read: an organization that is not in the list yet cannot be picked. */
const pickOrg = async (id: string) => {
  await waitFor(() => expect(screen.getByTestId('create-ticket-org-input').querySelector(`option[value="${id}"]`)).not.toBeNull());
  chooseOrg(id);
};
const confirmOrgChange = () => fireEvent.click(screen.getByTestId('create-ticket-org-change-confirm'));

describe('CreateTicketPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.permissions = DEVICE_READER;
    // Default to partner scope so existing tests behave as before.
    mockGetJwtClaims.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'p-1' });
    mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null });
  });

  afterEach(() => {
    window.history.replaceState(null, '', window.location.pathname);
  });

  it('offers organization contacts alongside portal users and submits the contact identity', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org A' });
    await pickOrg('org-a');
    await screen.findByRole('option', { name: 'Customer Contact (contact@example.com)' });
    expect(screen.getByRole('option', { name: 'Jane Doe (jane@example.com)' })).toBeTruthy();
    fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: 'contact:contact-1' } });
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Contact request' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([url, init]) => url === '/tickets' && init?.method === 'POST');
    const body = JSON.parse(String(post?.[1]?.body));
    expect(body.requesterContactId).toBe('contact-1');
    expect(body).not.toHaveProperty('submittedBy');
    expect(body).not.toHaveProperty('saveRequesterContact');
  });

  it.each([
    { email: 'new@example.com', optIn: false },
    { email: 'new@example.com', optIn: true },
    { email: '', optIn: false },
  ])('saves a manual requester as a contact only after explicit opt-in: %o', async ({ email, optIn }) => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org A' });
    await pickOrg('org-a');
    await screen.findByRole('option', { name: 'Customer Contact (contact@example.com)' });
    fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: '__manual__' } });
    fireEvent.change(screen.getByTestId('create-ticket-requester-name-input'), { target: { value: 'New Person' } });
    fireEvent.change(screen.getByTestId('create-ticket-requester-email-input'), { target: { value: email } });
    const checkbox = screen.getByTestId('create-ticket-save-requester-contact');
    expect(checkbox).not.toBeChecked();
    if (optIn) fireEvent.click(checkbox);
    if (!email) expect(checkbox).toBeDisabled();
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Manual request' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([url, init]) => url === '/tickets' && init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body)).saveRequesterContact).toBe(optIn ? true : undefined);
  });

  it('resets contact opt-in when the organization, requester choice or email changes', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org A' });
    await pickOrg('org-a');
    const manual = () => fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: '__manual__' } });
    const email = (value: string) => fireEvent.change(screen.getByTestId('create-ticket-requester-email-input'), { target: { value } });
    const checkbox = () => screen.getByTestId('create-ticket-save-requester-contact');
    manual();
    email('new@example.com');
    fireEvent.click(checkbox());
    email('other@example.com');
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: '' } });
    manual();
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(checkbox());
    chooseOrg('org-b');
    confirmOrgChange();
    manual();
    expect(checkbox()).not.toBeChecked();
    expect(checkbox()).toBeDisabled();
  });

  it('pre-fills the organization from a #orgId= deep link (the org record\'s Tickets tab)', async () => {
    // `replaceState`, not `location.hash =` — see the org-scope-fixes test
    // below for why (a jsdom-only async hashchange dispatch this avoids).
    window.history.replaceState(null, '', '#orgId=org-b');
    mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-a', org: null, error: null });
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');
    await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b'));
    // A convenience default, not a lock — the select stays enabled and editable.
    expect(screen.getByTestId('create-ticket-org-input')).not.toBeDisabled();
  });

  it('the whole request: organization, device, contact, category and what was typed; the source is left to the server', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org A' });
    await pickOrg('org-a');
    await screen.findByRole('option', { name: 'Customer Contact (contact@example.com)' });
    await screen.findByRole('option', { name: 'Hardware' });
    await waitFor(() => expect(readDevices()).toBe(true));
    await pickDevice('PC-1');
    const fill = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
    fill('create-ticket-requester-input', 'contact:contact-1');
    fill('create-ticket-category-input', 'cat-1');
    fill('create-ticket-priority-input', 'high');
    fill('create-ticket-subject-input', '  Printer down ');
    fill('create-ticket-description-input', ' No toner. ');
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [url, JSON.parse(String(init!.body))]);
    expect(posts).toEqual([['/tickets', {
      orgId: 'org-a', subject: 'Printer down', description: 'No toner.', categoryId: 'cat-1', priority: 'high',
      deviceId: 'dev-1', ticketType: 'incident', requesterContactId: 'contact-1',
    }]]);
  });

  describe('device prefill from #deviceId=', () => {
    const DEVICE = '00000000-0000-4000-8000-00000000000d';

    /** The device belongs to org-b; the server never returns it for another organization. */
    function mockDeviceInOrgB() {
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (!url.startsWith('/devices/options?')) return base(input, init);
        const params = new URLSearchParams(url.split('?')[1]);
        const included = params.get('orgId') === 'org-b' && params.get('includeIds')?.split(',').includes(DEVICE);
        return makeJsonResponse({
          data: [
            { id: 'dev-1', hostname: 'PC-1', displayName: 'PC-1', osType: 'windows', status: 'online', siteId: null, siteName: null },
            ...(included ? [{ id: DEVICE, hostname: 'DESK-9', displayName: null, osType: 'windows', status: 'offline', siteId: null, siteName: null }] : []),
          ],
          page: { nextCursor: 'next', returned: 1, total: 80, hasMore: true, observedAt: '2026-08-24T00:00:00.000Z' },
        });
      });
    }

    async function submittedBody() {
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
      const post = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
      return JSON.parse(String(post?.[1]?.body)) as Record<string, unknown>;
    }

    it('selects the device, shows its name and submits it, even when it is not on the first page', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b'));
      expect(screen.getByTestId('create-ticket-device-name')).toHaveTextContent('DESK-9');
      expect(await submittedBody()).toMatchObject({ orgId: 'org-b', deviceId: DEVICE });
    });

    it('checks a device without an organization against the header organization', async () => {
      window.history.replaceState(null, '', `#deviceId=${DEVICE}`);
      mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-b', org: null, error: null });
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
    });

    it('ignores a device of another organization and leaves the form usable', async () => {
      window.history.replaceState(null, '', `#orgId=org-a&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      // The device was asked for, within the selected organization only.
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
        String(url).includes('orgId=org-a') && String(url).includes(`includeIds=${DEVICE}`))).toBe(true));
      const body = await submittedBody();
      expect(chosenDevice()).toBe('');
      expect(body.orgId).toBe('org-a');
      expect(body).not.toHaveProperty('deviceId');
    });

    it('never asks for a malformed device id (the options route refuses it and would block the form)', async () => {
      window.history.replaceState(null, '', '#orgId=org-b&deviceId=not-a-device');
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(readDevices()).toBe(true));
      const body = await submittedBody();
      expect(body).not.toHaveProperty('deviceId');
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('includeIds'))).toBe(false);
    });

    it('drops the prefilled device when the organization changes, and does not bring it back', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      await pickOrg('org-a');
      confirmOrgChange();
      await waitFor(() => expect(chosenDevice()).toBe(''));
      const body = await submittedBody();
      expect(body.orgId).toBe('org-a');
      expect(body).not.toHaveProperty('deviceId');
    });

    it('a later link to a device the organization does not have clears the earlier selection', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      const other = '00000000-0000-4000-8000-0000000000ff';
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${other}`);
      act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(other))).toBe(true));
      await waitFor(() => expect(chosenDevice()).toBe(''));
      expect(await submittedBody()).not.toHaveProperty('deviceId');
    });

    it('keeps the device field locked while the linked device is being checked', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      const base = fetchMock.getMockImplementation()!;
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input).includes(`includeIds=${DEVICE}`)) await held;
        return base(input, init);
      });
      render(<CreateTicketPage />);
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(`includeIds=${DEVICE}`))).toBe(true));
      expect(screen.getByTestId('create-ticket-device-open')).toBeDisabled();
      release();
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      expect(screen.getByTestId('create-ticket-device-open')).not.toBeDisabled();
    });

    it('gives up the linked device when the device options fail, so the form is not left locked', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).includes('includeIds=')
        ? makeJsonResponse({ error: 'unavailable' }, false, 503)
        : base(input, init)));
      render(<CreateTicketPage />);
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(`includeIds=${DEVICE}`))).toBe(true));
      await waitFor(() => expect(screen.getByTestId('create-ticket-device-open')).not.toBeDisabled());
      await waitFor(() => expect(readDevices()).toBe(true));
      expect(chosenDevice()).toBe('');
      expect(screen.getByRole('alert')).toHaveTextContent('The linked device could not be loaded for this organization. The ticket has no device until you link one.');
      expect(await submittedBody()).not.toHaveProperty('deviceId');
    });

    it('accepts an upper-case device id', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE.toUpperCase()}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      expect(await submittedBody()).toMatchObject({ deviceId: DEVICE });
    });

    it.each([
      ['org-b', DEVICE],
      ['org-a', undefined],
    ])('keeps a device-only link until an organization is chosen (%s)', async (org, expected) => {
      window.history.replaceState(null, '', `#deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org B' });
      await pickOrg(org);
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
        String(url).includes(`orgId=${org}`) && String(url).includes(`includeIds=${DEVICE}`))).toBe(true));
      await waitFor(() => expect(screen.getByTestId('create-ticket-device-open')).not.toBeDisabled());
      expect(chosenDevice()).toBe(expected ?? '');
      expect((await submittedBody()).deviceId).toBe(expected);
    });

    it('does not take the previous organization\'s options as proof when a link changes the organization', async () => {
      // The device is in org-a's list and not in org-b. Open on org-a, then a link names org-b with that device.
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      let releaseOrgB: () => void = () => {};
      const orgBHeld = new Promise<void>((resolve) => { releaseOrgB = resolve; });
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (!url.startsWith('/devices/options?')) return base(input, init);
        const orgB = url.includes('orgId=org-b');
        if (orgB) await orgBHeld;
        return makeJsonResponse({
          data: orgB ? [] : [{ id: DEVICE, hostname: 'A-PC', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
          page: { nextCursor: null, returned: orgB ? 0 : 1, total: orgB ? 0 : 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        });
      });
      window.history.replaceState(null, '', '#orgId=org-a');
      render(<CreateTicketPage />);
      await waitFor(() => expect(readDevices()).toBe(true));
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('orgId=org-b'))).toBe(true));
      // While org-b's options are still on the way, org-a's device must not be selected.
      expect(chosenDevice()).toBe('');
      releaseOrgB();
      expect((await submittedBody()).deviceId).toBeUndefined();
      expect(chosenDevice()).toBe('');
    });

    it('keeps the device while the permissions are still read, and takes it once they allow it', async () => {
      auth.permissions = undefined;
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      const { rerender } = render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org B' });
      await screen.findByRole('option', { name: 'New user onboarding' });
      expect(readDevices()).toBe(false);
      expect(screen.queryByTestId('create-ticket-device-link-failed')).toBeNull();
      auth.permissions = DEVICE_READER;
      rerender(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      expect(await submittedBody()).toMatchObject({ orgId: 'org-b', deviceId: DEVICE });
    });

    it('says that the ticket has no device to a person who may not read devices, without asking for them', async () => {
      auth.permissions = undefined;
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      const { rerender } = render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'New user onboarding' });
      auth.permissions = [{ resource: 'tickets', action: 'write' }];
      rerender(<CreateTicketPage />);
      expect(await screen.findByTestId('create-ticket-device-link-failed')).toBeInTheDocument();
      expect(await submittedBody()).not.toHaveProperty('deviceId');
      expect(readDevices()).toBe(false);
    });

    it('gives the device up when the read of the permissions ended without them, and the ticket can be created', async () => {
      auth.permissions = undefined;
      let ended!: () => void;
      vi.mocked(fetchAndApplyPreferences).mockReturnValueOnce(new Promise((resolve) => { ended = resolve; }));
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'New user onboarding' });
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer' } });
      expect(screen.getByTestId('create-ticket-submit')).toBeDisabled();
      expect(screen.queryByTestId('create-ticket-device-link-failed')).toBeNull();
      await act(async () => { ended(); });
      expect(await screen.findByTestId('create-ticket-device-link-failed')).toBeInTheDocument();
      expect(screen.getByTestId('create-ticket-submit')).toBeEnabled();
      expect(await submittedBody()).not.toHaveProperty('deviceId');
    });

    it('lets the user clear the prefilled device', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(chosenDevice()).toBe(DEVICE));
      fireEvent.click(screen.getByTestId('create-ticket-device-clear'));
      expect(await submittedBody()).not.toHaveProperty('deviceId');
    });

    it('an organization session checks the device against its own organization, not the one in the hash', async () => {
      window.history.replaceState(null, '', `#orgId=org-b&deviceId=${DEVICE}`);
      mockGetJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'org-a', partnerId: null });
      mockDeviceInOrgB();
      render(<CreateTicketPage />);
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
        String(url).includes('orgId=org-a') && String(url).includes(`includeIds=${DEVICE}`))).toBe(true));
      const body = await submittedBody();
      expect(body.orgId).toBe('org-a');
      expect(body).not.toHaveProperty('deviceId');
      expect(chosenDevice()).toBe('');
    });
  });

  it.each([false, true])('defaults to the header organization (scope initially loading: %s)', async (loading) => {
    mockUseOrgScope.mockReturnValue(loading
      ? { ready: false, status: 'loading', scope: null, orgId: null, org: null, error: null }
      : { ready: true, status: 'resolved', scope: 'org', orgId: 'org-b', org: null, error: null });
    mockOptionsApi();
    const { rerender } = render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org B' });

    if (loading) {
      expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('');
      mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-b', org: null, error: null });
      rerender(<CreateTicketPage />);
    }

    await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b'));
    expect(screen.getByTestId('create-ticket-org-input')).not.toBeDisabled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tickets/requesters?orgId=org-b'));
    expect(fetchMock).toHaveBeenCalledWith('/ticket-forms/available?orgId=org-b');
  });

  describe('with more than ten organizations', () => {
    const MANY = Array.from({ length: 12 }, (_, i) => ({ id: `org-${i}`, name: `Customer ${i}` }));
    const field = () => screen.getByLabelText('Organization');
    const serveMany = (list: Promise<Response> | Response = makeJsonResponse({ data: MANY })) => {
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/orgs/organizations?') ? list : base(input, init)));
    };

    it('says that the list is read while the header already chose, and then the name', async () => {
      let arrive!: (r: Response) => void;
      serveMany(new Promise<Response>((resolve) => { arrive = resolve; }));
      mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-3', org: null, error: null });
      render(<CreateTicketPage />);
      await waitFor(() => expect(field()).toHaveTextContent('Loading…'));
      expect(field()).not.toHaveTextContent('org-3');
      expect(field()).toHaveAttribute('aria-busy', 'true');
      await act(async () => arrive(makeJsonResponse({ data: MANY })));
      await waitFor(() => expect(field()).toHaveTextContent('Customer 3'));
      expect(field().tagName).toBe('BUTTON');
    });

    it('sends no ticket for an organization that the list has not named', async () => {
      let arrive!: (r: Response) => void;
      serveMany(new Promise<Response>((resolve) => { arrive = resolve; }));
      window.history.replaceState(null, '', '#orgId=org-3');
      render(<CreateTicketPage />);
      await waitFor(() => expect(field()).toHaveTextContent('Loading…'));
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      expect(screen.getByTestId('create-ticket-submit')).toBeDisabled();
      await act(async () => arrive(makeJsonResponse({ data: MANY })));
      await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).toBeEnabled());
    });

    it.each([['an empty list', []], ['a list without it', MANY]])('says that %s does not know the one of the link', async (_, data) => {
      serveMany(makeJsonResponse({ data }));
      window.history.replaceState(null, '', '#orgId=org-gone');
      render(<CreateTicketPage />);
      await waitFor(() => expect(field()).toHaveTextContent('Unknown organization'));
      expect(field()).not.toHaveAttribute('aria-busy');
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      expect(screen.getByTestId('create-ticket-submit')).toBeDisabled();
    });

    it('finds one by its name, and the same one again asks and clears nothing', async () => {
      serveMany();
      render(<CreateTicketPage />);
      await waitFor(() => expect(field().tagName).toBe('BUTTON'));
      fireEvent.click(field());
      fireEvent.change(screen.getByTestId('create-ticket-org-input-search'), { target: { value: 'customer 7' } });
      fireEvent.keyDown(screen.getByTestId('create-ticket-org-input-search'), { key: 'Enter' });
      expect(field()).toHaveTextContent('Customer 7');
      await pickDevice('PC-1');
      fireEvent.click(field());
      fireEvent.click(screen.getByTestId('create-ticket-org-input-option-org-7'));
      expect(screen.queryByTestId('create-ticket-org-change')).toBeNull();
      expect(chosenDevice()).toBe('dev-1');
    });
  });

  it('leaves the organization unselected in All Organizations scope', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org B' });

    expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('');
    expect(screen.getByTestId('create-ticket-device-open')).toBeDisabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/tickets/requesters?'))).toBe(false);
  });

  it('submits a manual organization override and uses the header default again on a new visit', async () => {
    mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-a', org: null, error: null });
    mockOptionsApi();
    const { unmount } = render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org B' });
    await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-a'));

    await pickOrg('org-b');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' })));
    const post = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ orgId: 'org-b', subject: 'Printer down' });

    unmount();
    render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org A' });
    await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-a'));
  });

  // #13748: the queue lists the header's organization, so a ticket of another one could not open there.
  it.each([
    ['another organization than the header shows', 'org-a', 'org-b', true],
    ['the organization of the header', 'org-a', 'org-a', false],
    ['any organization while the header shows all', null, 'org-b', false],
  ])('a ticket for %s opens in the queue', async (_name, header, chosen, switches) => {
    mockUseOrgScope.mockReturnValue(header
      ? { ready: true, status: 'resolved', scope: 'org', orgId: header, org: null, error: null }
      : { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null });
    mockOptionsApi();
    render(<CreateTicketPage />);
    await pickOrg(chosen);
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    fireEvent.click(screen.getByTestId('create-ticket-submit'));

    await waitFor(() => expect(applyOrgSwitch.mock.calls.length + navigateTo.mock.calls.length).toBe(1));
    if (switches) expect(applyOrgSwitch).toHaveBeenCalledWith('org-b', 'Switched to Org B', '/tickets#T-2026-0009');
    else expect(navigateTo).toHaveBeenCalledWith('/tickets#T-2026-0009');
  });

  it.each(['org-b', ''])('preserves a manual organization choice of "%s" when header scope loads later', async (choice) => {
    mockUseOrgScope.mockReturnValue({ ready: false, status: 'loading', scope: null, orgId: null, org: null, error: null });
    mockOptionsApi();
    const { rerender } = render(<CreateTicketPage />);
    await screen.findByRole('option', { name: 'Org B' });
    await pickOrg('org-b');
    await waitFor(() => expect(readDevices()).toBe(true));
    await screen.findByTestId('create-ticket-form-picker');
    if (!choice) fireEvent.change(screen.getByTestId('create-ticket-org-input'), { target: { value: '' } });

    mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-a', org: null, error: null });
    rerender(<CreateTicketPage />);

    expect(screen.getByTestId('create-ticket-org-input')).toHaveValue(choice);
  });

  it('omits deviceId, categoryId and description from the payload when left empty', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');

    await pickOrg('org-a');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
    });

    const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
    const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
    // #7900: the type is always sent explicitly; the form defaults to Incident.
    expect(body).toEqual({ orgId: 'org-a', subject: 'Printer down', ticketType: 'incident' });
    expect(body).not.toHaveProperty('priority');
    expect(body).not.toHaveProperty('deviceId');
    expect(body).not.toHaveProperty('categoryId');
    expect(body).not.toHaveProperty('description');
  });

  it('defaults the type select to Incident and sends the chosen ticketType (#7900)', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');

    const typeSelect = screen.getByTestId('create-ticket-type-input') as HTMLSelectElement;
    expect(typeSelect.value).toBe('incident');
    expect(Array.from(typeSelect.options).map((o) => o.value)).toEqual(['incident', 'service_request', 'problem', 'change']);

    await pickOrg('org-a');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Root cause: DNS' } });
    fireEvent.change(typeSelect, { target: { value: 'problem' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
    });
    const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
    const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
    expect(body.ticketType).toBe('problem');
  });

  it('sends priority only after the user changes it, and categoryId only when picked', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');
    await screen.findByRole('option', { name: 'Hardware' });

    await pickOrg('org-a');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    // The visible default stays Normal even though it is not sent.
    expect(screen.getByTestId('create-ticket-priority-input')).toHaveValue('normal');
    fireEvent.change(screen.getByTestId('create-ticket-priority-input'), { target: { value: 'urgent' } });
    fireEvent.change(screen.getByTestId('create-ticket-category-input'), { target: { value: 'cat-1' } });
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/tickets' && init?.method === 'POST')).toBe(true);
    });
    const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
    const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
    expect(body.priority).toBe('urgent');
    expect(body.categoryId).toBe('cat-1');
    expect(body).not.toHaveProperty('assigneeId');
  });

  it('loads the device list for the selected organization', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');

    expect(screen.getByTestId('create-ticket-device-open')).toBeDisabled();

    await pickOrg('org-a');

    await waitFor(() => expect(readDevices()).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?') && String(url).includes('orgId=org-a'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
    expect(screen.getByTestId('create-ticket-device-open')).not.toBeDisabled();

    await pickDevice('PC-1');
    expect(chosenDevice()).toBe('dev-1');
  });

  it('resets the selected device when switching organizations (no cross-org deviceId in the payload)', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await screen.findByTestId('create-ticket-form');

    await pickOrg('org-a');
    await waitFor(() => expect(readDevices()).toBe(true));
    await pickDevice('PC-1');
    expect(chosenDevice()).toBe('dev-1');

    chooseOrg('org-b');
    confirmOrgChange();
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?') && String(url).includes('orgId=org-b'))).toBe(true);
    });
    expect(chosenDevice()).toBe('');

    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Subj' } });
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
    });
    const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
    const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('deviceId');
    expect(body.orgId).toBe('org-b');
  });

  it('shows the load-error retry state when the org fetch fails, and recovers on retry', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/orgs/organizations?page=1&limit=100') return makeJsonResponse({ error: 'boom' }, false, 500);
      if (url === '/ticket-categories') return makeJsonResponse({ data: [] });
      return makeJsonResponse({ error: 'unexpected' }, false, 404);
    });
    render(<CreateTicketPage />);

    await screen.findByTestId('create-ticket-load-error');
    expect(screen.queryByTestId('create-ticket-form')).toBeNull();

    mockOptionsApi();
    fireEvent.click(screen.getByTestId('create-ticket-load-retry'));

    await screen.findByTestId('create-ticket-form');
    expect(screen.queryByTestId('create-ticket-load-error')).toBeNull();
    expect(await screen.findByText('Org A')).toBeInTheDocument();
  });

  describe('requester picker', () => {
    it('submits submittedBy when a portal user is picked', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      await pickOrg('org-a');
      // Requester options load for the org.
      await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' });
      fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: 'pu-1' } });
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Crash' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
      });
      const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
      const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
      expect(body.submittedBy).toBe('pu-1');
      expect(body).not.toHaveProperty('submitterName');
    });

    it('submits free-text name/email for "Someone else"', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      await pickOrg('org-a');
      await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' });
      fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: '__manual__' } });
      fireEvent.change(screen.getByTestId('create-ticket-requester-name-input'), { target: { value: 'Walk-in User' } });
      fireEvent.change(screen.getByTestId('create-ticket-requester-email-input'), { target: { value: 'walkin@example.com' } });
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Crash' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
      });
      const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
      const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
      expect(body.submitterName).toBe('Walk-in User');
      expect(body.submitterEmail).toBe('walkin@example.com');
      expect(body).not.toHaveProperty('submittedBy');
    });

    it('resets the requester when switching organizations', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      await pickOrg('org-a');
      await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' });
      fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: 'pu-1' } });
      expect(screen.getByTestId('create-ticket-requester-input')).toHaveValue('pu-1');

      chooseOrg('org-b');
      confirmOrgChange();
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/tickets/requesters?orgId=org-b');
      });
      expect(screen.getByTestId('create-ticket-requester-input')).toHaveValue('');
    });
  });

  it('sends nothing more once the ticket was created, while the way to it still loads', async () => {
    mockOptionsApi();
    render(<CreateTicketPage />);
    await pickOrg('org-a');
    await screen.findByTestId('create-ticket-form-picker');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    const posts = () => fetchMock.mock.calls.filter(([u, i]) => String(u) === '/tickets' && (i as RequestInit)?.method === 'POST');
    // Two presses of Enter before the page could show that it sends.
    act(() => {
      fireEvent.submit(screen.getByTestId('create-ticket-form'));
      fireEvent.submit(screen.getByTestId('create-ticket-form'));
    });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-2026-0009'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByTestId('create-ticket-submit')).toBeDisabled();
    await act(async () => { fireEvent.submit(screen.getByTestId('create-ticket-form')); });
    expect(posts()).toHaveLength(1);
  });

  it('can be sent again after the ticket was refused', async () => {
    mockOptionsApi();
    const base = fetchMock.getMockImplementation()!;
    let refuse = true;
    fetchMock.mockImplementation(async (input, init) => (refuse && init?.method === 'POST' ? makeJsonResponse({ error: 'no' }, false, 400) : base(input, init)));
    render(<CreateTicketPage />);
    await pickOrg('org-a');
    fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    refuse = false;
    await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-2026-0009'));
  });

  describe('start from a form', () => {
    const category = () => screen.getByTestId('create-ticket-category-input');
    const priority = () => screen.getByTestId('create-ticket-priority-input');
    const pickForm = async () => fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
    const sentAfterOrgChange = async () => {
      chooseOrg('org-b');
      confirmOrgChange();
      await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b'));
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
      const post = fetchMock.mock.calls.find(([u, i]) => String(u) === '/tickets' && (i as RequestInit)?.method === 'POST');
      return JSON.parse(String((post![1] as RequestInit).body));
    };

    it('takes back the category and the priority of the form when another organization clears it', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      await pickForm();
      expect([category(), priority()].map((el) => (el as HTMLSelectElement).value)).toEqual(['cat-1', 'high']);
      const body = await sentAfterOrgChange();
      expect([category(), priority()].map((el) => (el as HTMLSelectElement).value)).toEqual(['', 'normal']);
      expect(body).not.toHaveProperty('categoryId');
      expect(body).not.toHaveProperty('priority');
    });

    it('keeps the category and the priority that the person chose, before or after the form', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      await screen.findByRole('option', { name: 'Hardware' });
      fireEvent.change(category(), { target: { value: 'cat-1' } });
      await pickForm();
      fireEvent.change(priority(), { target: { value: 'urgent' } });
      expect(await sentAfterOrgChange()).toMatchObject({ categoryId: 'cat-1', priority: 'urgent' });
    });

    it('selecting a form renders its fields and prefills category + priority', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      const picker = await screen.findByTestId('create-ticket-form-picker');
      fireEvent.change(picker, { target: { value: 'form-1' } });
      expect(await screen.findByTestId('ticket-form-field-affected_user')).toBeTruthy();
      expect((screen.getByTestId('create-ticket-category-input') as HTMLSelectElement).value).toBe('cat-1');
      expect((screen.getByTestId('create-ticket-priority-input') as HTMLSelectElement).value).toBe('high');
    });

    it('does not adopt a form category that is not in the loaded options', async () => {
      // Form points at cat-missing (inactive/unloaded) — the category select must
      // stay on "None" rather than invisibly attaching an unseen category.
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/orgs/organizations?page=1&limit=100') return makeJsonResponse({ data: [{ id: 'org-a', name: 'Org A' }] });
        if (url === '/ticket-categories') return makeJsonResponse({ data: [{ id: 'cat-1', name: 'Hardware', isActive: true }] });
        if (url.startsWith('/devices/options?')) return emptyDeviceOptionsResponse();
        if (url.startsWith('/tickets/requesters?orgId=')) return makeJsonResponse({ data: [] });
        if (url.startsWith('/ticket-forms/available')) {
          return makeJsonResponse({
            data: [{
              id: 'form-1', name: 'Onboarding', description: null, categoryId: 'cat-missing',
              fields: [{ key: 'affected_user', label: 'Affected user', type: 'text', required: true }],
              defaultPriority: null, titleTemplate: null
            }]
          });
        }
        if (url === '/tickets' && init?.method === 'POST') return makeJsonResponse({ data: { id: 'tk-1', internalNumber: 'T-1' } });
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      await screen.findByTestId('ticket-form-field-affected_user');
      expect((screen.getByTestId('create-ticket-category-input') as HTMLSelectElement).value).toBe('');
    });

    it('blocks submit with inline error when a required form field is empty', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      expect(await screen.findByTestId('ticket-form-field-error-affected_user')).toBeTruthy();
      expect(fetchMock.mock.calls.find(([u, i]) => String(u) === '/tickets' && (i as RequestInit)?.method === 'POST')).toBeFalsy();
    });

    it('submits formId + coerced formResponses and allows an empty subject', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await pickOrg('org-a');
      fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      fireEvent.change(screen.getByTestId('ticket-form-field-affected_user'), { target: { value: 'jdoe@client.example' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => {
        const post = fetchMock.mock.calls.find(([u, i]) => String(u) === '/tickets' && (i as RequestInit)?.method === 'POST');
        expect(post).toBeTruthy();
        const body = JSON.parse(String((post![1] as RequestInit).body));
        expect(body.formId).toBe('form-1');
        expect(body.formResponses).toEqual({ affected_user: 'jdoe@client.example' });
        expect(body.subject).toBeUndefined();
      });
    });
  });

  describe('org-scope fixes', () => {
    it('org-scoped session: no /orgs/organizations fetch, no org input, devices fetched for the session org, submit sends correct orgId', async () => {
      mockGetJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/orgs/organizations?page=1&limit=100') return makeJsonResponse({ data: [] });
        if (url === '/ticket-categories') return makeJsonResponse({ data: [{ id: 'cat-1', name: 'Hardware', isActive: true }] });
        if (url.startsWith('/devices/options?')) return makeJsonResponse({
          data: [{ id: 'dev-1', hostname: 'PC-1', displayName: 'PC-1', osType: 'windows', status: 'online', siteId: null, siteName: null }],
          page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        });
        if (url === '/tickets' && init?.method === 'POST') return makeJsonResponse({ data: { id: 'tk-1', internalNumber: 'T-1' } });
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      // Org input hidden (orgLocked = true)
      expect(screen.queryByTestId('create-ticket-org-input')).toBeNull();

      // Device list fetched for org-1 automatically
      await waitFor(() => expect(readDevices()).toBe(true));
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?') && String(url).includes('orgId=org-1'))).toBe(true);

      // No /orgs/organizations call
      const allUrls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(allUrls.every((u) => !u.startsWith('/orgs/organizations?'))).toBe(true);

      // Fill subject and submit
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' }));
      });
      const postCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/tickets' && init?.method === 'POST');
      const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
      expect(body.orgId).toBe('org-1');
    });

    it('an org-scoped session ignores a crafted #orgId= hash — the session org always wins', async () => {
      // A tech's own org-scoped session is org-1; a stale/crafted deep link
      // names a different org. The lock must win — never submit to org-2.
      //
      // `history.replaceState` (not `location.hash =`) to seed it: jsdom's
      // `SessionHistory` schedules an async `hashchange` dispatch off a plain
      // hash assignment, which would re-apply the SAME hash later in this test
      // and falsely look like the org lock had been un-done — a jsdom-only
      // artifact, since a real browser never fires `hashchange` for a fragment
      // already present at initial navigation (only for a LATER change).
      // `replaceState` sets the fragment without that dispatch, matching how
      // the fragment is actually seen at initial page load.
      window.history.replaceState(null, '', '#orgId=org-2');
      mockUseOrgScope.mockReturnValue({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-2', org: null, error: null });
      mockGetJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-categories') return makeJsonResponse({ data: [] });
        if (url.startsWith('/devices/options?')) return emptyDeviceOptionsResponse();
        if (url === '/tickets' && init?.method === 'POST') return makeJsonResponse({ data: { id: 'tk-1', internalNumber: 'T-1' } });
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');
      expect(screen.queryByTestId('create-ticket-org-input')).toBeNull();

      // The hash-derived 'org-2' and the session lock's 'org-1' both trigger a
      // device fetch; whichever settles LAST decides what canSubmit reflects at
      // any instant. Wait for the org-1 fetch specifically — proof the lock has
      // actually landed — rather than for the submit button's not-disabled
      // state alone, which can go true on the earlier (org-2) fetch first.
      await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('orgId=org-1'))).toBe(true));

      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).not.toBeDisabled());
      fireEvent.click(screen.getByTestId('create-ticket-submit'));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tickets', expect.objectContaining({ method: 'POST' })));
      const postCall = fetchMock.mock.calls.find(([url, i]) => String(url) === '/tickets' && i?.method === 'POST');
      const body = JSON.parse(String(postCall?.[1]?.body)) as Record<string, unknown>;
      expect(body.orgId).toBe('org-1');
    });

    it('orgs fetch 403 + late org-scoped getJwtClaims: no load error, form becomes usable', async () => {
      // First call to getJwtClaims (during loadOptions) returns all-null;
      // second call (late-claims fallback in the 403 branch) returns org claims.
      mockGetJwtClaims
        .mockReturnValueOnce({ scope: null, orgId: null, partnerId: null })
        .mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });

      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/orgs/organizations?page=1&limit=100') return makeJsonResponse({ error: 'Forbidden' }, false, 403);
        if (url === '/ticket-categories') return makeJsonResponse({ data: [{ id: 'cat-1', name: 'Hardware', isActive: true }] });
        if (url.startsWith('/devices/options?')) return emptyDeviceOptionsResponse();
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      // No load-error shown — late claims resolved the 403.
      expect(screen.queryByTestId('create-ticket-load-error')).toBeNull();
      // Org input hidden because orgLocked was set via the fallback.
      expect(screen.queryByTestId('create-ticket-org-input')).toBeNull();
    });

    it('categories with parent/child: child option text shows "Parent / Child"', async () => {
      mockOptionsApi();
      // Override categories to include a parent+child pair.
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/orgs/organizations?page=1&limit=100') return makeJsonResponse({ data: [{ id: 'org-a', name: 'Org A' }, { id: 'org-b', name: 'Org B' }] });
        if (url === '/ticket-categories') {
          return makeJsonResponse({
            data: [
              { id: 'p', name: 'Hardware', parentId: null, isActive: true },
              { id: 'c', name: 'Printers', parentId: 'p', isActive: true }
            ]
          });
        }
        if (url.startsWith('/devices/options?')) return emptyDeviceOptionsResponse();
        if (url === '/tickets' && init?.method === 'POST') return makeJsonResponse({ data: { id: 'tk-1', internalNumber: 'T-1' } });
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<CreateTicketPage />);
      await screen.findByTestId('create-ticket-form');

      // Wait for categories to load
      await screen.findByRole('option', { name: 'Hardware / Printers' });
      // The parent category itself still shows with just its name
      expect(screen.getByRole('option', { name: 'Hardware' })).toBeInTheDocument();
    });
  });

  describe('when a list of choices cannot be read', () => {
    type Answer = () => Response;
    const failures: Array<[string, Answer]> = [
      ['a 500', () => makeJsonResponse({ error: 'boom' }, false, 500)],
      ['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ];
    const refused: Answer = () => makeJsonResponse({ error: 'Forbidden' }, false, 403);

    /** The reads whose URL matches `path` fail until `up()`. */
    function failing(path: RegExp, answer: Answer) {
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      let down = true;
      fetchMock.mockImplementation(async (input, init) => (down && path.test(String(input)) ? answer() : base(input, init)));
      return { up: () => { down = false; fetchMock.mockClear(); } };
    }
    const readPaths = () => fetchMock.mock.calls.map(([url]) => String(url));
    async function openForOrgA() {
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      await pickOrg('org-a');
    }
    async function submitStillWorks() {
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer' } });
      await waitFor(() => expect(screen.getByTestId('create-ticket-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    }

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it.each(failures)('categories: said at the field, the ticket can be saved, Retry reads only them (%s)', async (_name, answer) => {
      const server = failing(/^\/ticket-categories$/, answer);
      await openForOrgA();
      expect(await screen.findByText(/Categories could not be loaded/)).toBeInTheDocument();
      expect(screen.queryByTestId('create-ticket-load-error')).toBeNull();
      await screen.findByRole('option', { name: 'New user onboarding' });
      server.up();
      const retry = screen.getByRole('button', { name: 'Retry' });
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(await screen.findByRole('option', { name: 'Hardware' })).toBeInTheDocument();
      expect(screen.queryByText(/Categories could not be loaded/)).toBeNull();
      expect(readPaths()).toEqual(['/ticket-categories']);
    });

    it('categories: the ticket can be saved without them', async () => {
      failing(/^\/ticket-categories$/, failures[0]![1]);
      await openForOrgA();
      expect(await screen.findByText(/Categories could not be loaded/)).toBeInTheDocument();
      await submitStillWorks();
    });

    it('a form picked before the categories arrived still brings its category', async () => {
      const server = failing(/^\/ticket-categories$/, failures[0]![1]);
      await openForOrgA();
      fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      server.up();
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('create-ticket-category-input')).toHaveValue('cat-1'));
    });

    it.each(failures)('intake forms: said where the picker would be, Retry shows it (%s)', async (_name, answer) => {
      const server = failing(/^\/ticket-forms\/available/, answer);
      await openForOrgA();
      expect(await screen.findByText(/Intake forms could not be loaded/)).toBeInTheDocument();
      server.up();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByTestId('create-ticket-form-picker')).toBeInTheDocument();
      expect(screen.queryByText(/Intake forms could not be loaded/)).toBeNull();
      expect(readPaths()).toEqual(['/ticket-forms/available?orgId=org-a']);
    });

    it.each(failures)('requesters: the missing list is named, the other stays, Retry reads only the missing one (%s)', async (_name, answer) => {
      const server = failing(/^\/tickets\/requesters/, answer);
      await openForOrgA();
      expect(await screen.findByText(/Portal users could not be loaded/)).toBeInTheDocument();
      expect(await screen.findByRole('option', { name: 'Customer Contact (contact@example.com)' })).toBeInTheDocument();
      server.up();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' })).toBeInTheDocument();
      expect(screen.queryByText(/Portal users could not be loaded/)).toBeNull();
      expect(readPaths()).toEqual(['/tickets/requesters?orgId=org-a']);
    });

    it('forms of the organization chosen before never land under the one chosen now', async () => {
      const waiting = new Map<string, (res: Response) => void>();
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => (String(input).startsWith('/ticket-forms/available')
        ? new Promise((resolve) => { waiting.set(String(input).split('orgId=')[1]!, resolve); })
        : base(input, init)));
      const formOf = (name: string) => makeJsonResponse({ data: [{ id: name, name, description: null, categoryId: null, fields: [], defaultPriority: null, defaultTags: [], titleTemplate: null }] });
      await openForOrgA();
      await waitFor(() => expect(waiting.has('org-a')).toBe(true));
      await pickOrg('org-b');
      await waitFor(() => expect(waiting.has('org-b')).toBe(true));
      await act(async () => waiting.get('org-b')!(formOf('Form of B')));
      await act(async () => waiting.get('org-a')!(formOf('Form of A')));
      expect(screen.getByRole('option', { name: 'Form of B' })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Form of A' })).toBeNull();
    });

    it('a refusal names the missing access without Retry, and the ticket can be saved', async () => {
      failing(/\/contacts\?|^\/ticket-categories$|^\/ticket-forms/, refused);
      await openForOrgA();
      expect(await screen.findByText(/Organization contacts could not be loaded\. You don't have permission/)).toBeInTheDocument();
      expect(await screen.findByText(/Categories could not be loaded\. You don't have permission/)).toBeInTheDocument();
      expect(await screen.findByText(/Intake forms could not be loaded\. You don't have permission/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      await submitStillWorks();
    });
  });

  describe('changing the organization', () => {
    async function openForOrgA() {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org B' });
      chooseOrg('org-a');
      await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' });
      await screen.findByTestId('create-ticket-form-picker');
    }

    it('says what it clears and keeps everything until it is confirmed', async () => {
      await openForOrgA();
      await pickDevice('PC-1');
      fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: 'pu-1' } });
      fireEvent.change(screen.getByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      fireEvent.change(screen.getByTestId('ticket-form-field-affected_user'), { target: { value: 'jdoe' } });
      chooseOrg('org-b');
      const question = screen.getByTestId('create-ticket-org-change');
      expect(question).toHaveTextContent('Change the organization to Org B?');
      expect(question).toHaveTextContent('device PC-1');
      expect(question).toHaveTextContent('requester Jane Doe');
      expect(question).toHaveTextContent('form New user onboarding');

      fireEvent.click(screen.getByRole('button', { name: 'Keep organization' }));
      expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-a');
      expect(chosenDevice()).toBe('dev-1');
      expect(screen.getByTestId('create-ticket-requester-input')).toHaveValue('pu-1');
      expect(screen.getByTestId('ticket-form-field-affected_user')).toHaveValue('jdoe');

      chooseOrg('org-b');
      confirmOrgChange();
      expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b');
      expect(chosenDevice()).toBe('');
      expect(screen.getByTestId('create-ticket-requester-input')).toHaveValue('');
      expect(screen.queryByTestId('ticket-form-field-affected_user')).toBeNull();
    });

    it('names a requester that was typed by hand', async () => {
      await openForOrgA();
      fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value: '__manual__' } });
      fireEvent.change(screen.getByTestId('create-ticket-requester-name-input'), { target: { value: 'Walk-in User' } });
      chooseOrg('org-b');
      expect(screen.getByTestId('create-ticket-org-change')).toHaveTextContent('requester Walk-in User');
      expect(screen.getByTestId('create-ticket-requester-name-input')).toHaveValue('Walk-in User');
    });

    it('does not ask when nothing would be cleared', async () => {
      await openForOrgA();
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      chooseOrg('org-b');
      expect(screen.queryByTestId('create-ticket-org-change')).toBeNull();
      expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-b');
      expect(screen.getByTestId('create-ticket-subject-input')).toHaveValue('Printer down');
    });
  });

  describe('choosing a device', () => {
    const openDevices = async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      fireEvent.click(screen.getByTestId('create-ticket-device-open'));
      return screen.findByRole('radio', { name: /PC-1/ });
    };

    it('Enter in the device search does not create the ticket', async () => {
      await openDevices();
      // `false`: the browser does not go on to submit the form.
      expect(fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search devices' }), { key: 'Enter' })).toBe(false);
      expect(screen.getByRole('searchbox', { name: 'Search devices' })).toBeInTheDocument();
    });

    it('an arrow key chooses without closing the list; Enter closes it and gives the focus back', async () => {
      const radio = await openDevices();
      fireEvent.keyDown(radio, { key: 'ArrowDown' });
      fireEvent.click(radio);
      expect(screen.getByTestId('create-ticket-device-name')).toHaveTextContent('PC-1');
      const still = screen.getByRole('radio', { name: /PC-1/ });
      fireEvent.keyDown(still, { key: 'Enter' });
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.getByTestId('create-ticket-device-open')).toHaveFocus();
    });

    it('is not offered to a person who may not read devices', async () => {
      auth.permissions = [{ resource: 'tickets', action: 'write' }];
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      await screen.findByRole('option', { name: 'New user onboarding' });
      expect(screen.queryByTestId('create-ticket-device-open')).toBeNull();
      expect(readDevices()).toBe(false);
    });
  });

  describe('leaving with a ticket that is not created yet', () => {
    const question = 'You have unsaved changes. Leave this page and discard them?';
    let confirm: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { confirm = vi.spyOn(window, 'confirm').mockReturnValue(false) as never; });
    afterEach(() => confirm.mockRestore());

    it('asks when Cancel would lose typed text, and stays', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      fireEvent.change(screen.getByTestId('create-ticket-description-input'), { target: { value: 'It smokes' } });
      expect(fireEvent.click(screen.getByTestId('create-ticket-cancel'))).toBe(false);
      expect(confirm).toHaveBeenCalledWith(question);
      expect(screen.getByTestId('create-ticket-description-input')).toHaveValue('It smokes');
    });

    it('does not ask on a form that only holds what its link filled in', async () => {
      window.history.replaceState(null, '', '#orgId=org-a');
      mockOptionsApi();
      render(<CreateTicketPage />);
      await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-a'));
      screen.getByTestId('create-ticket-cancel').addEventListener('click', (e) => e.preventDefault());
      fireEvent.click(screen.getByTestId('create-ticket-cancel'));
      expect(confirm).not.toHaveBeenCalled();
    });

    it('opens the created ticket without asking', async () => {
      mockOptionsApi();
      const allowed: boolean[] = [];
      navigateTo.mockImplementation(() => { allowed.push(confirmLeave()); });
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer down' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-2026-0009'));
      expect(allowed).toEqual([true]);
      expect(confirm).not.toHaveBeenCalled();
      navigateTo.mockReset();
    });
  });

  describe('why the ticket cannot be created yet', () => {
    const reason = () => {
      const id = screen.getByTestId('create-ticket-submit').getAttribute('aria-describedby');
      return id ? document.getElementById(id)?.textContent ?? '' : '';
    };

    it('names the fields that are missing, then nothing', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      expect(reason()).toBe('Still needed: Organization and Subject');
      chooseOrg('org-a');
      expect(reason()).toBe('Still needed: Subject');
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer' } });
      expect(screen.getByTestId('create-ticket-submit')).toBeEnabled();
      expect(reason()).toBe('');
    });

    it('a device list that cannot be read does not hold a ticket without a device', async () => {
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/devices/options?')
        ? makeJsonResponse({ error: 'unavailable' }, false, 503) : base(input, init)));
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    });

    it('says that the linked device is still being checked', async () => {
      const device = '00000000-0000-4000-8000-00000000000d';
      window.history.replaceState(null, '', `#orgId=org-a&deviceId=${device}`);
      mockOptionsApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => (String(input).includes('includeIds=') ? new Promise(() => {}) : base(input, init)));
      render(<CreateTicketPage />);
      await waitFor(() => expect(screen.getByTestId('create-ticket-org-input')).toHaveValue('org-a'));
      fireEvent.change(screen.getByTestId('create-ticket-subject-input'), { target: { value: 'Printer' } });
      expect(screen.getByTestId('create-ticket-submit')).toBeDisabled();
      expect(reason()).toBe('The device is still being checked.');
    });
  });

  describe('in another language', () => {
    beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
    afterEach(async () => { await i18n.changeLanguage('en'); });

    it('says what is wrong with an answer in the language of the page', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      fireEvent.change(await screen.findByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      expect(await screen.findByTestId('ticket-form-field-error-affected_user')).toHaveTextContent('Dieses Feld ist erforderlich.');
      fireEvent.change(screen.getByTestId('ticket-form-field-affected_user'), { target: { value: 'x'.repeat(1001) } });
      fireEvent.click(screen.getByTestId('create-ticket-submit'));
      expect(screen.getByTestId('ticket-form-field-error-affected_user')).toHaveTextContent('Höchstens 1.000 Zeichen.');
    });

    it('offers the devices in the language of the page', async () => {
      mockOptionsApi();
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Org A' });
      chooseOrg('org-a');
      fireEvent.click(screen.getByTestId('create-ticket-device-open'));
      expect(await screen.findByRole('searchbox', { name: 'Geräte suchen' })).toBeInTheDocument();
    });
  });
});
