import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SLAConfigDialog from './SLAConfigDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const ok = (payload: unknown): Response => ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('SLAConfigDialog device options', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => Promise.resolve(url.startsWith('/devices/options?')
      ? ok({ data: [{ id: 'd-99', hostname: 'zzz-sla-device', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' } })
      : ok({ data: [] })));
  });

  it('loads interactive choices from the authorized options endpoint', async () => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    expect(await screen.findByText('zzz-sla-device')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });
});

describe('SLAConfigDialog device groups (F48)', () => {
  const groupConfig = { id: 'c-1', name: 'Gold', rpoTargetMinutes: 1, rtoTargetMinutes: 1, isActive: true, targetGroups: ['g-1'] };

  it('says that the groups could not be loaded, not that there are none, and Retry reads them again', async () => {
    let fail = true;
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === '/device-groups'
      ? fail
        ? ({ ok: false, status: 500, json: vi.fn().mockResolvedValue({}) } as unknown as Response)
        : ok({ data: [{ id: 'g-1', name: 'Servers' }] })
      : ok({ data: [] })));
    render(<SLAConfigDialog config={groupConfig} onClose={vi.fn()} />);
    const error = await screen.findByTestId('sla-groups-error');
    expect(screen.queryByText('No device groups available.')).toBeNull();
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Servers')).toBeChecked();
  });

  it('does not say that there are no groups while they are still loading', () => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<SLAConfigDialog config={groupConfig} onClose={vi.fn()} />);
    expect(screen.queryByText('No device groups available.')).toBeNull();
    expect(screen.getByText('Loading device groups...')).toBeTruthy();
  });
});

describe('SLAConfigDialog API contract', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST' || init?.method === 'PATCH') return Promise.resolve(ok({ data: {} }));
      return Promise.resolve(url.startsWith('/devices/options?')
        ? ok({ data: [{ id: '11111111-1111-4111-8111-111111111111', hostname: 'h1', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' } })
        : ok({ data: [] }));
    });
  });

  const lastWrite = () => {
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST' || init?.method === 'PATCH');
    return call ? { url: call[0], method: call[1]?.method, body: JSON.parse(String(call[1]?.body)) } : undefined;
  };

  it('creates with the API field names', async () => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    const grace = screen.getByTestId('sla-seed-grace');
    expect(grace).toHaveValue(30);
    expect(grace).not.toHaveAttribute('readonly');
    fireEvent.change(grace, { target: { value: '1' } });
    expect(grace).toHaveAttribute('min', '1');
    expect(grace).toHaveAttribute('max', '365');
    expect(grace).toHaveAccessibleDescription(/Missed targets still count/);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Gold' } });
    fireEvent.click(await screen.findByLabelText(/h1/));
    const create = screen.getByRole('button', { name: /^create$/i });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(lastWrite()).toBeDefined());
    const w = lastWrite()!;
    expect(w.method).toBe('POST');
    expect(w.body.seedOverdueGraceDays).toBe(1);
    expect(w.body.targetDevices).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(w.body).toMatchObject({ name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, alertOnBreach: true });
    expect(w.body).not.toHaveProperty('rpoMinutes');
    expect(w.body).not.toHaveProperty('rtoMinutes');
    expect(w.body).not.toHaveProperty('active');
    expect(w.body).not.toHaveProperty('targetDeviceIds');
  });

  it('pre-fills from the API shape and patches with API field names', async () => {
    const config = {
      id: 'c-1', name: 'Silver', rpoTargetMinutes: 30, rtoTargetMinutes: 90,
      isActive: false, alertOnBreach: false, seedOverdueGraceDays: 7,
      targetDevices: ['11111111-1111-4111-8111-111111111111'], targetGroups: [],
    };
    render(<SLAConfigDialog config={config} onClose={vi.fn()} />);
    expect(screen.getByDisplayValue('30')).toBeInTheDocument();
    expect(screen.getByLabelText('Seeding grace period (days)')).toHaveValue(7);
    fireEvent.change(screen.getByTestId('sla-seed-grace'), { target: { value: '365' } });
    expect(screen.getByDisplayValue('90')).toBeInTheDocument();
    const update = screen.getByRole('button', { name: /^update$/i });
    await waitFor(() => expect(update).toBeEnabled());
    fireEvent.click(update);
    await waitFor(() => expect(lastWrite()).toBeDefined());
    const w = lastWrite()!;
    expect(w.method).toBe('PATCH');
    expect(w.body.seedOverdueGraceDays).toBe(365);
    expect(w.url).toBe('/backup/sla/configs/c-1');
    expect(w.body).toMatchObject({
      rpoTargetMinutes: 30, rtoTargetMinutes: 90, isActive: false, alertOnBreach: false,
    });
    expect(w.body).not.toHaveProperty('targetDevices');
  });

  it.each([['RPO', 'rpoTargetMinutes', '60'], ['RTO', 'rtoTargetMinutes', '120']])('leaves an emptied %s target empty and says what is missing (F46)', async (label, field) => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Gold' } });
    fireEvent.click(await screen.findByLabelText(/h1/));
    const create = screen.getByRole('button', { name: /^create$/i });
    await waitFor(() => expect(create).toBeEnabled());
    const target = screen.getByLabelText(new RegExp(`${label} Target`));
    fireEvent.change(target, { target: { value: '' } });
    expect(target).toHaveValue(null);
    expect(target).toHaveAccessibleDescription('Enter a whole number of minutes, 1 or more.');
    fireEvent.submit(screen.getByTestId('sla-config-form'));
    expect(lastWrite()).toBeUndefined();
    fireEvent.change(target, { target: { value: '15' } });
    fireEvent.click(create);
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body[field]).toBe(15);
  });

  it('is a window with a name, and asks before Escape loses what was typed', async () => {
    const onClose = vi.fn();
    render(<SLAConfigDialog config={null} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'Add SLA configuration' });
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Gold' } });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => void]>([
    ['the devices', () => fireEvent.click(screen.getByLabelText(/h1/))],
    ['the groups', () => fireEvent.click(screen.getByLabelText('Servers'))],
    ['the RPO minutes', () => fireEvent.change(screen.getByLabelText(/RPO/), { target: { value: '45' } })],
    ['the RTO minutes', () => fireEvent.change(screen.getByLabelText(/RTO/), { target: { value: '45' } })],
    ['the days of grace', () => fireEvent.change(screen.getByTestId('sla-seed-grace'), { target: { value: '7' } })],
    ['the switch of the alert', () => fireEvent.click(screen.getByRole('switch', { name: 'Alert on breach' }))],
    ['the switch of the rule', () => fireEvent.click(screen.getByRole('switch', { name: 'Active' }))],
  ])('asks before closing when only a change of %s would be lost', async (_name, change) => {
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (url === '/device-groups'
      ? Promise.resolve(ok({ data: [{ id: 'g-1', name: 'Servers' }] })) : served(url, init)));
    const onClose = vi.fn();
    render(<SLAConfigDialog config={null} onClose={onClose} />);
    await screen.findByLabelText(/h1/);
    change();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes at once when nothing was typed', () => {
    const onClose = vi.fn();
    render(<SLAConfigDialog config={null} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('names its two switches and says whether they are on', () => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    const alert = screen.getByRole('switch', { name: 'Alert on breach' });
    expect(alert).toBeChecked();
    fireEvent.click(alert);
    expect(alert).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Active' })).toBeChecked();
  });

  it.each(['', '0', '1.5', '366'])('blocks invalid grace "%s" until corrected', async (value) => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Gold' } });
    fireEvent.click(await screen.findByLabelText(/h1/));
    const create = screen.getByRole('button', { name: /^create$/i });
    await waitFor(() => expect(create).toBeEnabled());
    const grace = screen.getByTestId('sla-seed-grace');
    fireEvent.change(grace, { target: { value } });
    expect(grace).toHaveAccessibleDescription(/whole number.*1.*365/);
    expect(screen.getByTestId('sla-seed-grace-error')).toHaveAttribute('role', 'alert');
    expect(create).toBeDisabled();
    fireEvent.click(create);
    // Submitting the form directly bypasses the disabled button and native validation.
    fireEvent.submit(screen.getByTestId('sla-config-form'));
    expect(lastWrite()).toBeUndefined();
    fireEvent.change(grace, { target: { value: '30' } });
    expect(create).toBeEnabled();
    expect(screen.queryByTestId('sla-seed-grace-error')).toBeNull();
  });

  it('keeps the dialog open for a failed save even with HTTP 200', async () => {
    const onClose = vi.fn();
    render(<SLAConfigDialog config={null} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Gold' } });
    fireEvent.click(await screen.findByLabelText(/h1/));
    const create = screen.getByRole('button', { name: /^create$/i });
    await waitFor(() => expect(create).toBeEnabled());
    fetchMock.mockResolvedValueOnce(ok({ success: false, error: 'Save refused' }));
    fireEvent.click(create);
    expect(await screen.findByText('Save refused')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refuses to create with no device or group selected, without calling the API (#12335)', async () => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Empty' } });
    await screen.findByLabelText(/h1/);
    const create = screen.getByRole('button', { name: /^create$/i });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    expect(await screen.findByText('Choose at least one device or device group.')).toBeInTheDocument();
    expect(lastWrite()).toBeUndefined();
  });

  it('keeps devices and groups of a mixed scope when only another field changes', async () => {
    const device = '11111111-1111-4111-8111-111111111111';
    const config = {
      id: 'c-2', name: 'Mixed', rpoTargetMinutes: 30, rtoTargetMinutes: 90, isActive: true, alertOnBreach: true,
      targetDevices: [device], targetGroups: ['g-1'],
    };
    render(<SLAConfigDialog config={config} onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('sla-seed-grace'), { target: { value: '14' } });
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body.seedOverdueGraceDays).toBe(14);
    // Absent means "unchanged" to the API; an empty list would drop the device.
    expect(lastWrite()!.body).not.toHaveProperty('targetDevices');
    expect(lastWrite()!.body).not.toHaveProperty('targetGroups');
  });

  const D = (n: number) => `${n}1111111-1111-4111-8111-111111111111`;
  const serveBoth = (devices: 'read' | 'refused' = 'read') => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' || init?.method === 'POST') return Promise.resolve(ok({ data: {} }));
      if (url === '/device-groups') return Promise.resolve(ok({ data: [{ id: 'g-1', name: 'Servers' }, { id: 'g-2', name: 'Laptops' }] }));
      if (devices === 'refused') return Promise.resolve({ ok: false, status: 500, json: vi.fn().mockResolvedValue({}) } as unknown as Response);
      return Promise.resolve(ok({
        data: [1, 2].map((n) => ({ id: D(n), hostname: `h${n}`, displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null })),
        page: { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '' },
      }));
    });
  };
  const mixed = {
    id: 'c-2', name: 'Mixed', rpoTargetMinutes: 30, rtoTargetMinutes: 90, isActive: true, alertOnBreach: true,
    targetDevices: [D(1), D(2)], targetGroups: ['g-1'],
  };

  it('shows the devices and the groups of a scope that has both, each with its number (SB10)', async () => {
    serveBoth();
    render(<SLAConfigDialog config={mixed} onClose={vi.fn()} />);
    const devices = screen.getByRole('group', { name: 'Devices' });
    const groups = screen.getByRole('group', { name: 'Device Groups' });
    expect(await within(devices).findByLabelText(/h1/)).toBeChecked();
    expect(await within(groups).findByLabelText('Servers')).toBeChecked();
    expect(devices).toHaveTextContent('2 devices selected');
    expect(groups).toHaveTextContent('1 group selected');
    fireEvent.click(within(groups).getByLabelText('Laptops'));
    expect(groups).toHaveTextContent('2 groups selected');
  });

  it('keeps the devices when the groups change, and the groups when the devices change (SB10)', async () => {
    serveBoth();
    const { unmount } = render(<SLAConfigDialog config={mixed} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText('Laptops'));
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    // Absent means "unchanged" to the API.
    expect(lastWrite()!.body).toMatchObject({ targetGroups: ['g-1', 'g-2'] });
    expect(lastWrite()!.body).not.toHaveProperty('targetDevices');
    unmount();

    fetchMock.mockClear();
    render(<SLAConfigDialog config={mixed} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText(/h2/));
    await waitFor(() => expect(screen.getByRole('button', { name: /^update$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body).toMatchObject({ targetDevices: [D(1)] });
    expect(lastWrite()!.body).not.toHaveProperty('targetGroups');
  });

  it('creates with devices and groups at once (SB10)', async () => {
    serveBoth();
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'Both' } });
    fireEvent.click(await screen.findByLabelText(/h1/));
    fireEvent.click(await screen.findByLabelText('Servers'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^create$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body).toMatchObject({ targetDevices: [D(1)], targetGroups: ['g-1'] });
  });

  it('saves a change of the groups while the devices cannot be read (SB10)', async () => {
    serveBoth('refused');
    render(<SLAConfigDialog config={mixed} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText('Laptops'));
    expect(screen.getByRole('group', { name: 'Devices' })).toHaveTextContent('2 devices selected');
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body).not.toHaveProperty('targetDevices');
  });

  it('saves groups alone after the devices were cleared, though the devices cannot be read (SB10)', async () => {
    serveBoth('refused');
    render(<SLAConfigDialog config={mixed} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText('Laptops'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection: Devices' }));
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()?.body).toMatchObject({ targetDevices: [] }));
  });

  it('clears devices and groups that are no longer listed, so that others can be chosen (SB10)', async () => {
    const config = {
      id: 'c-1', name: 'Gold', rpoTargetMinutes: 1, rtoTargetMinutes: 1, isActive: true,
      targetDevices: ['22222222-2222-4222-8222-222222222222'], targetGroups: ['gone'],
    };
    render(<SLAConfigDialog config={config} onClose={vi.fn()} />);
    const devices = within(screen.getByRole('group', { name: 'Devices' }));
    await devices.findByRole('alert');
    fireEvent.click(devices.getByRole('button', { name: 'Clear selection: Devices' }));
    // The button goes; the keyboard stays at this part of the form.
    expect(screen.getByRole('group', { name: 'Devices' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection: Device Groups' }));
    await waitFor(() => expect(devices.getByLabelText(/h1/)).toBeEnabled());
    fireEvent.click(devices.getByLabelText(/h1/));
    const update = screen.getByRole('button', { name: /^update$/i });
    await waitFor(() => expect(update).toBeEnabled());
    fireEvent.click(update);
    await waitFor(() => expect(lastWrite()?.body).toMatchObject({
      targetDevices: ['11111111-1111-4111-8111-111111111111'], targetGroups: [],
    }));
  });

  it('sends the scope once it changes', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => Promise.resolve(ok(
      init?.method === 'PATCH' ? { data: {} } : { data: [{ id: 'g-1', name: 'Servers' }, { id: 'g-2', name: 'Laptops' }] })));
    const config = {
      id: 'c-3', name: 'Groups', rpoTargetMinutes: 30, rtoTargetMinutes: 90, isActive: true, alertOnBreach: true,
      targetDevices: [], targetGroups: ['g-1'],
    };
    render(<SLAConfigDialog config={config} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText(/Laptops/));
    fireEvent.click(screen.getByRole('button', { name: /^update$/i }));
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body).toMatchObject({ targetGroups: ['g-1', 'g-2'] });
  });

  it('lets a legacy empty-scope row be retuned without sending targets, but refuses clearing a real scope', async () => {
    const legacy = { id: 'c-9', name: 'Old', rpoTargetMinutes: 30, rtoTargetMinutes: 90, isActive: true, alertOnBreach: true, targetDevices: [], targetGroups: [] };
    const { unmount } = render(<SLAConfigDialog config={legacy} onClose={vi.fn()} />);
    expect(screen.getByTestId('sla-seed-grace')).toHaveValue(30);
    fireEvent.change(screen.getByLabelText(/RPO Target/), { target: { value: '45' } });
    const update = screen.getByRole('button', { name: /^update$/i });
    await waitFor(() => expect(update).toBeEnabled());
    fireEvent.click(update);
    await waitFor(() => expect(lastWrite()).toBeDefined());
    expect(lastWrite()!.body).toMatchObject({ rpoTargetMinutes: 45, seedOverdueGraceDays: 30 });
    expect(lastWrite()!.body).not.toHaveProperty('targetDevices');
    expect(lastWrite()!.body).not.toHaveProperty('targetGroups');
    unmount();
  });
});
