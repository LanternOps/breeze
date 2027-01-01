import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No React Native renderer here: React's hooks are replaced and the element
// tree the screen returns is read, as in TimesheetScreen.test.ts.
const h = vi.hoisted(() => ({
  say: vi.fn(),
  navigate: vi.fn(),
  dispatch: vi.fn(),
  useFreshRecord: vi.fn(),
  setters: [] as Array<(value: unknown) => void>,
  // A state of the screen by its order, where an effect would have set it.
  preset: {} as Record<number, unknown>,
  send: vi.fn(), queued: vi.fn(), needed: vi.fn(),
  permission: { record: true as boolean | null, reading: false, failure: null as unknown, refresh: vi.fn() },
  record: { id: 'a1', record: null as unknown, reading: false, failure: null as unknown, refresh: vi.fn(), amend: vi.fn() },
}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const set = vi.fn();
    const value = h.preset[h.setters.length] ?? initial;
    h.setters.push(set);
    return [value, set];
  },
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View', Alert: { alert: h.say },
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: h.navigate }) }));
vi.mock('../../store', () => ({
  useAppDispatch: () => h.dispatch,
  useAppSelector: (pick: (s: unknown) => unknown) => pick({ auth: { user: { id: 'u1' } } }),
}));
vi.mock('../../store/alertsSlice', () => ({
  acknowledgeAlertAsync: (id: string) => ({ act: 'acknowledge', id }),
  resolveAlertAsync: (arg: unknown) => ({ act: 'resolve', arg }),
}));
vi.mock('../../services/api', () => ({
  getAlert: vi.fn(), deviceNeedsRestart: h.needed, hasQueuedReboot: h.queued, sendDeviceAction: h.send,
}));
vi.mock('../systems/useFreshRecord', () => ({ useFreshRecord: (...args: unknown[]) => { h.useFreshRecord(...args); return args[2] === 'alert-permission' ? h.permission : h.record; } }));
vi.mock('../../theme', async original => ({
  ...await original<typeof import('../../theme')>(),
  useApprovalTheme: () => ({}),
}));
vi.mock('../../services/alertWritePermission', () => ({ getAlertWritePermission: vi.fn() }));
vi.mock('./ResolveAlertSheet', () => ({ ResolveAlertSheet: 'ResolveAlertSheet' }));

import { getAlert, type Alert } from '../../services/api';
import { AlertDetailScreen } from './AlertDetailScreen';

type Element = ReactElement<Record<string, any>>;
function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as Element;
  if (typeof node.type === 'function') {
    return [node, ...nodes((node.type as (p: unknown) => unknown)(node.props))];
  }
  return [node, ...nodes(node.props.children)];
}
const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', title: 'Disk full', message: 'm', severity: 'high', type: 'alert', source: 'rule', status: 'active',
  deviceId: 'd1', deviceName: 'Front desk', acknowledged: false,
  createdAt: '2026-08-18T00:00:00Z', updatedAt: '2026-08-18T00:00:00Z', ...over,
});
const draw = (shown: Alert) => nodes(AlertDetailScreen({ route: { params: { alert: shown } } }));
const words = (tree: Element[]): string => tree
  .filter(n => n.type === ('Text' as unknown))
  .map(n => [n.props.children].flat().filter(c => typeof c === 'string').join(''))
  .join('\n');
const button = (tree: Element[], label: string) =>
  tree.find(n => n.type === ('Pressable' as unknown) && words(nodes(n.props.children)) === label);
const answering = (answer: Promise<unknown>) => h.dispatch.mockReturnValue({ unwrap: () => answer });

beforeEach(() => {
  vi.clearAllMocks();
  h.setters.length = 0;
  h.preset = {};
  Object.assign(h.permission, { record: true, reading: false, failure: null });
  Object.assign(h.record, { record: null, reading: false, failure: null });
  h.record.refresh.mockResolvedValue(null);
});

describe('the alert page follows the server', () => {
  it('reads every alert on focus, also one that came complete from the list', () => {
    draw(alert());
    expect(h.useFreshRecord).toHaveBeenCalledWith('a1', getAlert, expect.any(String));
  });

  it('draws status, buttons and who handled it from the fresh alert, not from the row', () => {
    h.record.record = alert({
      status: 'resolved', resolvedAt: '2026-08-18T01:00:00Z', resolvedBy: 'u2', resolvedByName: 'Tech Two', resolutionNote: 'Cleaned up',
    });
    const tree = draw(alert());
    const text = words(tree);
    expect(text).toContain('RESOLVED');
    expect(text).toContain('Tech Two');
    expect(text).toContain('Cleaned up');
    expect(text).not.toContain('ACKNOWLEDGED');
    expect(button(tree, 'Acknowledge')).toBeUndefined();
    expect(button(tree, 'Resolve')).toBeUndefined();
  });

  it('says who dismissed it', () => {
    h.record.record = alert({ status: 'dismissed', dismissedAt: '2026-08-18T01:00:00Z', dismissedByName: 'Tech Two' });
    expect(words(draw(alert()))).toMatch(/DISMISSED\n[\s\S]*Tech Two/);
  });

  it('offers Resolve on an acknowledged alert, and nothing while the status is not known', () => {
    const acknowledged = draw(alert({ status: 'acknowledged', acknowledged: true }));
    expect(button(acknowledged, 'Acknowledge')).toBeUndefined();
    expect(button(acknowledged, 'Resolve')).toBeDefined();
    const unknown = draw(alert({ status: undefined }));
    expect(button(unknown, 'Acknowledge')).toBeUndefined();
    expect(button(unknown, 'Resolve')).toBeUndefined();
  });

  it('names severity and organization, also for a screen reader', () => {
    h.record.record = alert({ severity: 'critical', organizationName: 'Example Org' });
    const tree = draw(alert());
    expect(tree.some(n => n.props.accessibilityLabel === 'Severity: Critical')).toBe(true);
    expect(words(tree)).toContain('Example Org');
  });

  it('opens the device of the alert', () => {
    h.record.record = alert({ deviceId: 'd9', deviceName: 'Server' });
    draw(alert()).find(n => n.props.accessibilityRole === 'link')!.props.onPress();
    expect(h.navigate).toHaveBeenCalledWith('SystemsDeviceDetail', { device: expect.objectContaining({ id: 'd9', name: 'Server' }) });
  });

  it('says that it could not refresh and offers another try', () => {
    h.record.failure = new Error('down');
    const tree = draw(alert());
    expect(words(tree)).toContain('Could not refresh this alert');
    button(tree, 'Try again')!.props.onPress();
    expect(h.record.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('Acknowledge and Resolve', () => {
  it('a second tap sends no second request', () => {
    answering(new Promise(() => {}));
    const tree = draw(alert());
    button(tree, 'Acknowledge')!.props.onPress();
    button(tree, 'Acknowledge')!.props.onPress();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('shows the answer at once and reads the alert again', async () => {
    answering(Promise.resolve(alert({ status: 'acknowledged', acknowledged: true, deviceName: undefined })));
    button(draw(alert()), 'Acknowledge')!.props.onPress();
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith('Acknowledged', expect.any(String)));
    const [id, change] = h.record.amend.mock.calls[0];
    expect(id).toBe('a1');
    expect(change(null)).toMatchObject({ status: 'acknowledged', deviceName: 'Front desk' });
    expect(h.record.refresh).toHaveBeenCalled();
  });

  it('a colleague was faster: the refusal becomes their name', async () => {
    answering(Promise.reject('Alert is already acknowledged'));
    h.record.refresh.mockResolvedValue(alert({ status: 'acknowledged', acknowledgedBy: 'u2', acknowledgedByName: 'Tech Two' }));
    button(draw(alert()), 'Acknowledge')!.props.onPress();
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith('Already acknowledged', 'Tech Two has acknowledged this alert.'));
  });

  it('a read of another alert explains nothing about this one', async () => {
    answering(Promise.reject('Server error'));
    h.record.refresh.mockResolvedValue(alert({ id: 'a2', status: 'resolved' }));
    button(draw(alert()), 'Acknowledge')!.props.onPress();
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith('Failed', 'Server error'));
  });

  it('Resolve opens the sheet, and only the sheet sends, with the note', async () => {
    answering(Promise.resolve(alert({ status: 'resolved' })));
    const tree = draw(alert());
    button(tree, 'Resolve')!.props.onPress();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.setters.some(set => vi.mocked(set).mock.calls.some(([v]) => v === 'a1'))).toBe(true);
    const sheet = tree.find(n => n.type === ('ResolveAlertSheet' as unknown))!;
    sheet.props.onSubmit('done');
    sheet.props.onSubmit('done');
    expect(h.dispatch.mock.calls).toEqual([[{ act: 'resolve', arg: { alertId: 'a1', note: 'done' } }]]);
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledWith('Resolved', expect.any(String)));
  });
});

describe('Resolve needs the permission', () => {
  const sheet = (tree: Element[]) => tree.find(n => n.type === ('ResolveAlertSheet' as unknown));

  it('is not there without it, and Acknowledge stays', () => {
    h.permission.record = false;
    const tree = draw(alert());
    expect(button(tree, 'Resolve')).toBeUndefined();
    expect(button(tree, 'Acknowledge')).toBeDefined();
  });

  it('waits while it is not known', () => {
    Object.assign(h.permission, { record: null, reading: true });
    expect(button(draw(alert()), 'Resolve')!.props.disabled).toBe(true);
  });

  it('can be asked for again when the question failed', () => {
    Object.assign(h.permission, { record: null, failure: new Error('down') });
    const tree = draw(alert());
    expect(button(tree, 'Resolve')!.props.disabled).toBe(true);
    expect(words(tree)).toContain('Could not check whether you may resolve alerts.');
    button(tree, 'Try again')!.props.onPress();
    expect(h.permission.refresh).toHaveBeenCalledTimes(1);
  });

  it('opens no note for somebody who may not resolve', () => {
    h.permission.record = false;
    h.preset[1] = 'a1';
    expect(sheet(draw(alert()))!.props.visible).toBe(false);
  });
});

describe('Reboot now tells what became of the restart', () => {
  const pending = alert({ source: 'maintenance-reboot-sweep', metadata: { status: 'active' } });
  const restart = async () => {
    h.record.record = pending;
    h.preset[4] = pending;
    vi.mocked(getAlert).mockResolvedValue(pending);
    h.needed.mockResolvedValue(true);
    h.queued.mockResolvedValue(false);
    button(draw(pending), 'Reboot now')!.props.onPress();
    h.say.mock.calls[0][2][1].onPress();
    await vi.waitFor(() => expect(h.say).toHaveBeenCalledTimes(2));
    return h.say.mock.calls[1].slice(0, 2).join(': ');
  };

  it.each([
    ['delivered', /sent: Reboot command sent to Front desk/],
    ['queued_offline', /waits: The reboot has not reached Front desk yet/],
    ['indeterminate', /whether the reboot reached Front desk/],
    ['cancelled', /cancelled: The reboot was not sent to Front desk/],
  ])('%s', async (delivery, words) => {
    h.send.mockResolvedValue({ id: 'c1', delivery });
    expect(await restart()).toMatch(words);
  });

  it('a send without an answer is not called failed', async () => {
    h.send.mockRejectedValue(new TypeError('Network request failed'));
    expect(await restart()).toContain('Look at the device before you send it again');
  });
});
