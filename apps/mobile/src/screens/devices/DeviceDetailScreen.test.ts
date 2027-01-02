import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No React Native renderer here: React's hooks are replaced and the element
// tree the screen returns is read, as in TimesheetScreen.test.ts.
const h = vi.hoisted(() => ({
  ask: vi.fn(),
  send: vi.fn(),
  wake: vi.fn(),
  record: { id: 'd1', record: null as unknown, reading: false, failure: null as unknown, refresh: vi.fn(), amend: vi.fn() },
}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View',
  Alert: { alert: h.ask },
}));
vi.mock('../../services/api', () => ({
  getDevice: vi.fn(), getDeviceMetrics: vi.fn(), getDeviceOpenCounts: vi.fn(),
  sendDeviceAction: h.send, sendWakeAction: h.wake,
}));
vi.mock('../systems/useFreshRecord', () => ({ useFreshRecord: () => h.record }));
vi.mock('../../theme', async original => ({
  ...await original<typeof import('../../theme')>(),
  useApprovalTheme: () => ({}),
}));
vi.mock('../../components/Spinner', () => ({ Spinner: 'Spinner' }));
vi.mock('../../lib/errorReporting', () => ({ reportInternalError: vi.fn() }));
vi.mock('./StartChatSheet', () => ({ StartChatSheet: () => null }));

import type { Device } from '../../services/api';
import { DeviceDetailScreen } from './DeviceDetailScreen';

type Element = ReactElement<Record<string, any>>;
function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as Element;
  return [node, ...nodes(node.props.children)];
}
const device = (over: Partial<Device> = {}): Device => ({
  id: 'd1', name: 'Front desk', hostname: 'PC-1', status: 'online', createdAt: '', updatedAt: '', ...over,
});
const draw = (shown: Device) => nodes(DeviceDetailScreen({ route: { params: { device: shown } } }));
const button = (tree: Element[], label: RegExp) => tree.find(n => label.test(String(n.props.label)) && n.props.onPress)!;
const values = (tree: Element[]) =>
  Object.fromEntries(tree.filter(n => typeof n.props.value === 'string').map(n => [n.props.label, n.props.value]));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h.record, { record: null, reading: false, failure: null });
  h.send.mockResolvedValue({ id: 'c1', delivery: 'delivered' });
  h.wake.mockResolvedValue({ broadcast: '192.0.2.255', relay: { hostname: 'PC-2' } });
});

describe('Reboot and Shut down', () => {
  beforeEach(() => { h.record.record = device(); });

  it.each([[/^reboot$/i, 'reboot'], [/^shut ?down$/i, 'shutdown']])('%s asks first and sends only on yes', async (label, action) => {
    button(draw(device()), label).props.onPress();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.ask).toHaveBeenCalledTimes(1);
    const [, message, buttons] = h.ask.mock.calls[0];
    expect(message).toContain('Front desk');
    expect(buttons.map((b: { style: string }) => b.style)).toEqual(['cancel', 'destructive']);

    buttons[1].onPress();
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
    expect(h.send).toHaveBeenCalledWith('d1', action);
    expect(h.ask.mock.calls[1][1]).toContain('Front desk');
  });

  it('a second tap asks no second question and sends no second command', () => {
    const tree = draw(device());
    button(tree, /^reboot$/i).props.onPress();
    button(tree, /^reboot$/i).props.onPress();
    expect(h.ask).toHaveBeenCalledTimes(1);
    const [, , buttons] = h.ask.mock.calls[0];
    buttons[1].onPress();
    buttons[1].onPress();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('can be asked again after Cancel, and after Android closed the question', () => {
    const tree = draw(device());
    button(tree, /^reboot$/i).props.onPress();
    h.ask.mock.calls[0][2][0].onPress();
    button(tree, /^reboot$/i).props.onPress();
    h.ask.mock.calls[1][3].onDismiss();
    button(tree, /^reboot$/i).props.onPress();
    expect(h.ask).toHaveBeenCalledTimes(3);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('Wake asks nothing and names the device', async () => {
    h.record.record = device({ status: 'offline' });
    button(draw(device({ status: 'offline' })), /^wake$/i).props.onPress();
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalled());
    expect(h.wake).toHaveBeenCalledWith('d1');
    expect(h.ask.mock.calls[0][1]).toContain('Front desk');
    expect(h.ask.mock.calls[0][0]).toBe('Wake sent');
  });

  it('does not say that Wake was sent when the server could not confirm it', async () => {
    h.record.record = device({ status: 'offline' });
    h.wake.mockResolvedValue({ broadcast: '192.0.2.255', relay: { hostname: 'PC-2' }, delivery: 'unconfirmed' });
    button(draw(device({ status: 'offline' })), /^wake$/i).props.onPress();
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalled());
    expect(h.ask.mock.calls[0].slice(0, 2)).toEqual([
      'Not clear',
      'The server took the command, but it is not clear whether the wake reached Front desk. Look at the device before you send it again.',
    ]);
  });
});

describe('a command that waits, gets lost or is cancelled', () => {
  const confirm = async () => {
    h.record.record = device();
    button(draw(device()), /^shut ?down$/i).props.onPress();
    h.ask.mock.calls[0][2][1].onPress();
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
    return h.ask.mock.calls[1].slice(0, 2).join(': ');
  };

  it('says that it waits when the device went offline meanwhile', async () => {
    h.send.mockResolvedValue({ id: 'c1', delivery: 'queued_offline' });
    expect(await confirm()).toMatch(/waits: The shutdown has not reached Front desk yet/);
  });

  it('does not call a request without an answer failed', async () => {
    h.send.mockRejectedValue(Object.assign(new Error('Request timed out after 15000ms'), { name: 'FetchTimeoutError' }));
    const told = await confirm();
    expect(told).toContain('Look at the device before you send it again');
    expect(told).not.toMatch(/fail/i);
  });
});

describe('before the device was read', () => {
  const checking = (tree: Element[]) => tree.filter(n => n.props.label === 'Checking' && n.props.onPress);

  it.each([
    ['while the first read runs', { record: null, reading: true }],
    ['when the read failed', { record: null, failure: new Error('down') }],
    ['while it is read again', { record: device(), reading: true }],
    ['when a later read failed', { record: device(), failure: new Error('down') }],
  ])('offers neither Reboot nor Shut down %s', (_, state) => {
    Object.assign(h.record, state);
    const tree = draw(device());
    expect(button(tree, /^(reboot|shut ?down)$/i)).toBeUndefined();
    const waiting = checking(tree);
    expect(waiting.map(n => n.props.disabled)).toEqual([true, true]);
    expect(waiting.map(n => n.props.spoken)).toEqual(['Reboot, checking the device', 'Shut down, checking the device']);
  });
});

describe('maintenance', () => {
  it('stands beside Online, with its end', () => {
    const maintenanceUntil = new Date(Date.now() + 3_600_000).toISOString();
    h.record.record = device({ maintenanceUntil });
    const tree = draw(device());
    expect(tree.some(n => n.props.accessibilityLabel === 'Status: Online')).toBe(true);
    expect(tree.some(n => n.props.children === `In maintenance until ${new Date(maintenanceUntil).toLocaleString()}.`)).toBe(true);
  });
});

describe('the device page follows the server', () => {
  it('draws status, buttons and values from the fresh record, not from the row', () => {
    h.record.record = device({ status: 'offline', lanIp: '192.0.2.5', lastUser: 'kim' });
    const tree = draw(device({ status: 'online' }));
    expect(tree.some(n => n.props.accessibilityLabel === 'Status: Offline')).toBe(true);
    expect(button(tree, /^reboot$/i).props.disabled).toBe(true);
    expect(values(tree)).toMatchObject({ 'IP ADDRESS': '192.0.2.5', 'LOGGED-IN USER': 'kim' });
  });

  it('shows the row at once, and does not call a missing value none before the read', () => {
    h.record.reading = true;
    const tree = draw(device({ status: 'updating' }));
    expect(tree.some(n => n.props.accessibilityLabel === 'Status: Updating')).toBe(true);
    expect(values(tree)).toMatchObject({ 'IP ADDRESS': 'Loading…', 'LOGGED-IN USER': 'Loading…' });
    h.record.reading = false;
    h.record.record = device();
    expect(values(draw(device()))['IP ADDRESS']).toBe('—');
  });

  it('keeps the count of the row it came from, and leaves out one it does not know', () => {
    h.record.record = device();
    const texts = draw(device({ openAlertCount: 3 })).map(n => n.props.text).filter(Boolean);
    expect(texts).toEqual(['Open alerts · 3']);
  });

  it('a fresh read without an address keeps the one the list gave', () => {
    h.record.record = device({ lanIp: undefined, publicIp: undefined });
    expect(values(draw(device({ lanIp: '192.0.2.5', publicIp: '203.0.113.9' })))['IP ADDRESS']).toBe('192.0.2.5\n203.0.113.9');
  });

  it('offers no action on a device that is gone', () => {
    h.record.failure = { statusCode: 404 };
    const tree = draw(device());
    expect(button(tree, /^reboot$/i).props.disabled).toBe(true);
    expect(tree.some(n => /no longer available/.test(String(n.props.text)))).toBe(true);
  });
});
