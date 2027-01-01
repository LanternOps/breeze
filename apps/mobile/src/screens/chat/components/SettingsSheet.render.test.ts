import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No React Native test runtime here (see vitest.config.ts): `draw` walks the
// real components. Effects do not run unless a test asks for them.
const h = vi.hoisted(() => ({
  runEffects: false,
  cleanups: [] as (() => void)[],
  ref: null as { current: unknown } | null,
  connected: true,
  state: {} as Record<string, any>,
  dispatched: [] as unknown[],
  announce: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect: (fn: () => void | (() => void)) => {
    const cleanup = h.runEffects ? fn() : undefined;
    if (cleanup) h.cleanups.push(cleanup);
  },
  useRef: (current: unknown) => h.ref ?? { current },
  useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()],
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibilityWithOptions: h.announce },
  Alert: { alert: vi.fn() }, Dimensions: { get: () => ({ width: 400 }) }, Linking: {},
  KeyboardAvoidingView: 'KeyboardAvoidingView', Modal: 'Modal', Platform: { OS: 'ios' }, Pressable: 'Pressable',
  ScrollView: 'ScrollView', Switch: 'Switch', Text: 'Text', TextInput: 'TextInput', View: 'View',
  useColorScheme: () => 'dark',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' }, runOnJS: (fn: unknown) => fn, useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }), withTiming: (v: unknown) => v,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle', Path: 'Path' }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.0' } } }));
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock('expo-local-authentication', () => ({}));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('../../../lib/motion', () => ({ duration: {}, ease: undefined, haptic: { tap: vi.fn() } }));
vi.mock('../../../lib/analytics', () => ({ track: vi.fn() }));
vi.mock('../../../lib/useNetworkConnected', () => ({ useNetworkConnected: () => h.connected }));
vi.mock('../../../components/toast/ToastHost', () => ({ ToastOutlet: () => null, useToast: () => ({ show: vi.fn() }) }));
vi.mock('../../../services/api', () => ({ FALLBACK_API_BASE_URL: '', changePassword: vi.fn(), coreRequest: vi.fn() }));
vi.mock('../../../services/mobileDevices', () => ({ listMobileDevices: vi.fn(async () => []), blockMobileDevice: vi.fn() }));
vi.mock('../../../services/connectedApps', () => ({ listConnectedApps: vi.fn(async () => []), revokeConnectedApp: vi.fn() }));
vi.mock('../../../services/serverConfig', () => ({ getAccountDeletionUrl: vi.fn() }));
vi.mock('../../../store/authSlice', () => ({ logoutAsync: vi.fn() }));
vi.mock('./AiApprovalModeRow', () => ({ AiApprovalModeRow: () => null }));
vi.mock('../../settings/LocationSuggestionsRow', () => ({ LocationSuggestionsRow: () => null }));
vi.mock('../../tickets/ticketCopy', () => ({
  replyPushCopy: { label: 'A person replies', description: 'Push when a person replies to a ticket', offline: 'Reconnect' },
}));
vi.mock('../../../store', async () => ({
  ...(await vi.importActual<object>('../../../store/notificationPrefsSlice')),
  ...(await vi.importActual<object>('../../../store/wispPrefsSlice')),
  clearNotificationPrefsError: () => ({ type: 'clear' }),
  useAppDispatch: () => (action: unknown) => { h.dispatched.push(action); },
  useAppSelector: (select: (s: unknown) => unknown) => select(h.state),
}));

import lifecycle from '../../../store/lifecycleSlice';
import prefs from '../../../store/notificationPrefsSlice';
import wisp from '../../../store/wispPrefsSlice';
import { Toast } from '../../../components/Toast';
import { ChangePasswordSheet } from './ChangePasswordSheet';
import { SettingsList } from './SettingsReadStates';
import { SettingsSheet } from './SettingsSheet';

type Props = Record<string, any>;
function draw(root: unknown): { nodes: ReactElement<Props>[]; text: string } {
  const nodes: ReactElement<Props>[] = [];
  const texts: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return; }
    if (!node || typeof node !== 'object' || !('props' in node)) return;
    const el = node as ReactElement<Props>;
    nodes.push(el);
    if (typeof el.type === 'function') return walk((el.type as (p: Props) => unknown)(el.props));
    walk(el.props.children);
  };
  walk(root);
  return { nodes, text: texts.join('\n') };
}
const sheet = () => draw(SettingsSheet({ visible: true, onCancel: vi.fn() }));
const ofType = (nodes: ReactElement<Props>[], type: string) => nodes.filter((n) => (n.type as unknown) === type);

const device = {
  id: 'd', deviceId: 'd', platform: 'ios', model: 'Old phone', osVersion: null, appVersion: null, lastActiveAt: null,
  status: 'active', blockedAt: null, blockedReason: null, createdAt: '', isCurrent: false,
};
const init = { type: '@@init' };
beforeEach(() => {
  h.ref = null;
  h.cleanups = [];
  h.runEffects = false;
  h.connected = true;
  h.dispatched = [];
  h.announce.mockClear();
  h.state = {
    auth: { user: { name: 'A', email: '' }, pushRegistration: 'ok', pushRegistrationReason: null },
    lifecycle: { ...lifecycle(undefined, init), devicesLoaded: true, appsLoaded: true },
    notificationPrefs: { ...prefs(undefined, init), known: true, status: 'ready' },
    wispPrefs: { ...wisp(undefined, init), available: true, status: 'ready' },
  };
});

describe('Settings: paired devices and connected apps', () => {
  it('says "none" only after an answer', () => {
    expect(sheet().text).toContain('No paired devices yet.');
    expect(sheet().text).toContain('No apps connected.');
    h.state.lifecycle = lifecycle(undefined, init);
    const reading = sheet().text;
    expect(reading).not.toMatch(/No paired devices|No apps connected/);
    expect(reading).toContain('Loading paired devices…');
    expect(reading).toContain('Loading connected apps…');
  });

  it('says that reading failed, and each "Try again" reads its own list', () => {
    h.state.lifecycle = { ...lifecycle(undefined, init), devicesError: 'x', appsError: 'x' };
    const { nodes, text } = sheet();
    expect(text).not.toMatch(/No paired devices|No apps connected/);
    expect(text).toContain('Could not load paired devices.');
    expect(text).toContain('Could not load connected apps.');
    const retries = ofType(nodes, 'Pressable').filter((n) => /^Try again/.test(n.props.accessibilityLabel ?? ''));
    expect(retries.map((n) => n.props.accessibilityLabel)).toEqual([
      'Try again: paired devices', 'Try again: connected apps',
    ]);
    retries.forEach((n) => n.props.onPress());
    expect(h.dispatched).toHaveLength(2);
  });

  it('keeps a list whose refresh failed, says so, and still offers Revoke by name', () => {
    h.state.lifecycle = { ...h.state.lifecycle, devices: [device], devicesError: 'x' };
    const { nodes, text } = sheet();
    expect(text).toContain('Old phone');
    expect(text).toContain('Could not refresh paired devices. This list may be out of date.');
    expect(nodes.some((n) => n.props.accessibilityLabel === 'Revoke Old phone')).toBe(true);
  });
});

describe('Settings: switches', () => {
  const switches = () => ofType(sheet().nodes, 'Switch').map((n) => n.props);

  it('has no "Biometric" switch, and every switch has a name', () => {
    expect(sheet().text).not.toMatch(/Biometric|Face ID/);
    expect(switches().map((s) => s.accessibilityLabel)).toEqual([
      'Assigned to me', 'A person replies', 'In-app nudges', 'Push nudges',
    ]);
  });

  it('names a segment by its setting', () => {
    const labels = ofType(sheet().nodes, 'Pressable').map((n) => n.props.accessibilityLabel);
    expect(labels).toContain('SLA breaches: My tickets');
  });

  it('ticket settings that could not be read show no value, are off limits and say why', () => {
    h.state.notificationPrefs = { ...prefs(undefined, init), status: 'error' };
    const { nodes, text } = sheet();
    // No switch at all: one in the Off position would claim a value.
    expect(switches().map((s) => s.accessibilityLabel)).toEqual(['In-app nudges', 'Push nudges']);
    expect(text.match(/Not loaded/g)).toHaveLength(2);
    expect(text.match(/Could not load this setting, so it cannot be changed\./g)).toHaveLength(3);
    const sla = ofType(nodes, 'Pressable').filter((n) => /^SLA breaches/.test(n.props.accessibilityLabel ?? ''));
    expect(sla).toHaveLength(3);
    expect(sla.every((n) => n.props.disabled && !n.props.accessibilityState.selected)).toBe(true);
    expect(text).toContain('Could not load ticket notification settings.');
    nodes.find((n) => n.props.accessibilityLabel === 'Try again: ticket notification settings'
      && (n.type as unknown) === 'Pressable')!.props.onPress();
    expect(h.dispatched).toHaveLength(1);
  });

  it('ticket settings that are being read say so', () => {
    h.state.notificationPrefs = { ...prefs(undefined, init), status: 'loading' };
    expect(switches()).toHaveLength(2);
    expect(sheet().text.match(/^Loading…$/gm)).toHaveLength(3);
  });

  it('a refresh of Wisp settings that failed puts them off limits too', () => {
    h.state.wispPrefs = { ...h.state.wispPrefs, status: 'error' };
    expect(switches().map((s) => s.accessibilityLabel)).toEqual(['Assigned to me', 'A person replies']);
    expect(sheet().text).toContain('Could not load Wisp settings.');
  });

  it('values that were read stay as they were', () => {
    expect(switches()[0]).toMatchObject({ disabled: false, value: true });
    h.connected = false;
    expect(switches()[0]).toMatchObject({ disabled: true, value: true });
  });
});

describe('spoken names', () => {
  it('the area beside the sheet is a named button', () => {
    expect(sheet().nodes.some((n) => n.props.accessibilityLabel === 'Close settings')).toBe(true);
  });

  it('the password fields and their eye buttons are told apart', () => {
    const { nodes } = draw(ChangePasswordSheet({ visible: true, onCancel: vi.fn(), onSuccess: vi.fn() }));
    expect(ofType(nodes, 'TextInput').map((n) => n.props.accessibilityLabel)).toEqual([
      'Current password', 'New password', 'Confirm new password',
    ]);
    const labels = ofType(nodes, 'Pressable').map((n) => n.props.accessibilityLabel).filter(Boolean);
    expect(labels).toEqual(['Show current password', 'Show new password', 'Show new password confirmation']);
  });

  it('nothing around the password fields swallows them for a screen reader', () => {
    const { nodes } = draw(ChangePasswordSheet({ visible: true, onCancel: vi.fn(), onSuccess: vi.fn() }));
    const around = ofType(nodes, 'Pressable').filter((n) => ofType(draw(n.props.children).nodes, 'TextInput').length);
    expect(around).toHaveLength(2);
    expect(around.every((n) => n.props.accessible === false && n.props.focusable === false)).toBe(true);
  });

  describe('a message', () => {
    const show = (text: string) => Toast({ text, kind: 'error', onHidden: vi.fn() });
    const takeDown = () => h.cleanups.splice(0).forEach((cleanup) => cleanup());
    const spoken = () => h.announce.mock.calls.map((c) => c[0]);
    beforeEach(() => { vi.useFakeTimers(); h.runEffects = true; });
    afterEach(() => { vi.useRealTimers(); });

    it('that is taken down at once is silent', () => {
      show('Approved.');
      vi.advanceTimersByTime(100);
      takeDown();
      vi.advanceTimersByTime(5000);
      expect(spoken()).toEqual([]);
    });

    it('that stays is spoken once, after it has stood for a moment', () => {
      show('Could not revoke device.');
      expect(spoken()).toEqual([]);
      vi.advanceTimersByTime(5000);
      expect(h.announce.mock.calls).toEqual([['Could not revoke device.', { queue: true }]]);
    });

    it('that moves to another outlet is spoken once, whether early or late', () => {
      show('Moved early.');
      takeDown();
      show('Moved early.');
      vi.advanceTimersByTime(1000);
      expect(spoken()).toEqual(['Moved early.']);
      takeDown();
      show('Moved early.');
      vi.advanceTimersByTime(500);
      expect(spoken()).toEqual(['Moved early.']);
    });

    it('that comes again later is spoken again', () => {
      show('Device revoked.');
      vi.advanceTimersByTime(3000);
      takeDown();
      show('Device revoked.');
      vi.advanceTimersByTime(3000);
      expect(spoken()).toEqual(['Device revoked.', 'Device revoked.']);
    });
  });

  it('a "Try again" says once how it ended; opening Settings says nothing', () => {
    h.runEffects = true;
    h.ref = { current: false };
    const list = (loading: boolean, error: string | null) =>
      draw(SettingsList({
        name: 'paired devices', loaded: false, loading, error, count: 0, emptyText: 'none',
        onRetry: vi.fn(), theme: {} as never, children: null,
      })).nodes;
    const press = () => ofType(list(false, 'x'), 'Pressable')[0].props.onPress();
    list(false, 'x');
    expect(h.announce).not.toHaveBeenCalled();
    press();
    list(true, null);
    expect(h.announce).not.toHaveBeenCalled();
    list(false, 'x');
    list(false, 'x');
    expect(h.announce.mock.calls.map((c) => c[0])).toEqual(['Could not load paired devices.']);
    press();
    list(true, null);
    list(false, null);
    expect(h.announce.mock.calls.map((c) => c[0])).toEqual(['Could not load paired devices.', 'Loaded paired devices.']);
  });
});
