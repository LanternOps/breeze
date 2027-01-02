// What the two lists of the peripherals page ask for, offer and show, and the addresses that lead to them.
// Written against the page's own tables, and unchanged by the move to the shared list.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth }));
vi.mock('../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import PeripheralPage from './PeripheralPage';
import { policyHash } from './peripheralView';

const DEVICE = '44444444-4444-4444-8444-444444444444';
const POLICY = '11111111-1111-4111-8111-111111111111';
const WIDE = '22222222-2222-4222-8222-222222222222';
const at = '2026-03-01T12:00:00.000Z';
const policy = {
  id: POLICY, orgId: 'org-1', name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true,
  exceptions: [{ vendor: 'Acme', allow: true }], targetType: 'site', targetIds: { siteIds: ['s1'] }, createdAt: at,
};
const wide = { ...policy, id: WIDE, orgId: null, name: 'Everywhere', targetType: 'organization', targetIds: {} };
const event = {
  id: 'evt-1', orgId: 'org-1', eventType: 'blocked', peripheralType: 'usb', vendor: 'Acme', product: 'Stick', serialNumber: 'SN-7',
  deviceId: DEVICE, deviceName: 'WS-1', policyId: POLICY, policyName: 'Block sticks', occurredAt: at,
};
const reply = (body: unknown) => new Response(JSON.stringify(body));
const requests = (path: string) => fetchWithAuth.mock.calls
  .filter(([url, init]) => (String(url) === path || String(url).startsWith(`${path}?`)) && !init?.method).map(([url]) => String(url));
const signIn = (permissions: string[], canManagePartnerWide = false) => useAuthStore.setState({
  user: { id: 'u1', canManagePartnerWide, permissions: permissions.map((entry) => ({ resource: entry.split(':')[0], action: entry.split(':')[1] })) } as never,
  preferencesUnread: false,
});
const openAt = (address: string) => {
  window.history.replaceState(null, '', address);
  return render(<PeripheralPage />);
};
/** What a header shows: without the text for screen readers on why it cannot be sorted. */
const headers = () => screen.getAllByRole('columnheader').map((th) => {
  const shown = th.cloneNode(true) as HTMLElement;
  shown.querySelectorAll('.sr-only').forEach((hint) => hint.remove());
  return shown.textContent?.trim() ?? '';
});
const switches = () => [...new Set(screen.queryAllByRole('button', { name: /^Switch o/ }).map((button) => button.getAttribute('aria-label')))];

beforeEach(() => {
  window.localStorage.clear();
  signIn(['organizations:write', 'devices:read']);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Northwind' }], organizationsLoaded: true, error: null } as never);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    const { pathname } = new URL(url, 'http://x');
    if (pathname === '/peripherals/policies') return reply({ data: [policy, wide], pagination: { total: 2 } });
    if (pathname.startsWith('/peripherals/policies/')) return reply({ data: pathname.endsWith(WIDE) ? wide : policy });
    if (pathname === '/peripherals/activity') return reply({ data: [event], pagination: { total: 1 } });
    return reply({ data: [] });
  });
});

describe('the list of peripheral policies', () => {
  it('shows these columns in this order', async () => {
    openAt('/peripherals');
    await screen.findAllByText('Block sticks');
    expect(headers().slice(0, 8).map((text) => text.toLowerCase())).toEqual(
      ['name', 'organization', 'applies to', 'device class', 'action', 'active', 'exceptions', 'created'],
    );
  });

  it('offers the switch to those who may change the policy: one for all organizations asks for more', async () => {
    const first = openAt('/peripherals');
    await screen.findAllByText('Everywhere');
    expect(switches()).toEqual(['Switch off Block sticks']);
    first.unmount();
    signIn(['organizations:write'], true);
    const second = openAt('/peripherals');
    await screen.findAllByText('Everywhere');
    expect(switches()).toEqual(['Switch off Block sticks', 'Switch off Everywhere']);
    second.unmount();
    signIn(['devices:read']);
    openAt('/peripherals');
    await screen.findAllByText('Everywhere');
    expect(switches()).toEqual([]);
  });
});

describe('the list of peripheral events', () => {
  it('shows these columns in this order', async () => {
    openAt('/peripherals#activity');
    await screen.findAllByText('Block sticks');
    expect(headers().slice(0, 9).map((text) => text.toLowerCase())).toEqual(
      ['occurred at', 'event type', 'peripheral type', 'vendor', 'product', 'serial number', 'organization', 'device', 'policy'],
    );
  });
});

describe('addresses that lead to the peripherals', () => {
  it('the command palette and the menu open the policies', async () => {
    openAt('/peripherals');
    await screen.findAllByText('Block sticks');
    expect(requests('/peripherals/policies')).toEqual(['/peripherals/policies?limit=500']);
  });

  it('the link of a device or of a configuration policy opens the peripheral policy', async () => {
    openAt(`/peripherals${policyHash(POLICY)}`);
    expect(await screen.findByLabelText('Name')).toHaveValue('Block sticks');
  });

  it.each([
    ['#policies&class=storage', { deviceClass: 'storage' }],
    ['#policies&action=read_only&active=false', { action: 'read_only', isActive: 'false' }],
    ['#policies&class=all_usb&action=block&active=true', { deviceClass: 'all_usb', action: 'block', isActive: 'true' }],
    ['#policies&class=floppy&action=explode&active=maybe', {}],
  ])('an older address %s asks for the same policies', async (hash, asked) => {
    openAt(`/peripherals${hash}`);
    await screen.findAllByText('Block sticks');
    expect(requests('/peripherals/policies')).toHaveLength(1);
    expect(Object.fromEntries(new URL(requests('/peripherals/policies')[0]!, 'http://x').searchParams)).toEqual({ ...asked, limit: '500' });
  });

  it.each([
    ['#activity', {}],
    ['#activity&event=blocked', { eventType: 'blocked' }],
    ['#activity&type=usb&vendor=Acme%20Inc', { peripheralType: 'usb', vendor: 'Acme Inc' }],
    ['#activity&type=smartcard', { peripheralType: 'smartcard' }],
    ['#activity&from=2026-03-01&to=2026-03-02', { start: new Date('2026-03-01T00:00:00').toISOString(), end: new Date('2026-03-02T23:59:59.999').toISOString() }],
    ['#activity&to=2026-03-05', { start: new Date('2026-03-05T00:00:00').toISOString(), end: new Date('2026-03-05T23:59:59.999').toISOString() }],
    [`#activity&event=exploded&type=${'x'.repeat(41)}&vendor=${'v'.repeat(256)}&from=yesterday&to=2026-99-01`, {}],
  ])('an older address %s asks for the same events', async (hash, asked) => {
    openAt(`/peripherals${hash}`);
    await screen.findAllByText('Block sticks');
    expect(requests('/peripherals/activity')).toHaveLength(1);
    expect(Object.fromEntries(new URL(requests('/peripherals/activity')[0]!, 'http://x').searchParams)).toEqual({ ...asked, limit: '50', offset: '0' });
  });

  it('an older address with a page opens that page', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (String(url).startsWith('/peripherals/activity')
      ? reply({ data: [event], pagination: { total: 120 } }) : reply({ data: [] })));
    openAt('/peripherals#activity&event=blocked&page=3');
    await screen.findAllByText('Block sticks');
    expect(requests('/peripherals/activity')).toEqual(['/peripherals/activity?eventType=blocked&limit=50&offset=100']);
  });

  it('the policy of an event opens on the other tab', async () => {
    openAt('/peripherals#activity');
    fireEvent.click((await screen.findAllByRole('link', { name: 'Block sticks' }))[0]!);
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Block sticks'));
    expect(screen.getByTestId('peripheral-tab-policies')).toHaveAttribute('aria-selected', 'true');
  });
});
