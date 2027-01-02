import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  auth: {} as { isLoading: boolean; error: string | null; mfaChallenge: unknown },
  announce: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('../tickets/miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: h.announce },
  Keyboard: { dismiss: vi.fn() },
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../../store', () => ({
  store: { getState: () => ({ auth: h.auth }) },
  useAppDispatch: () => vi.fn(),
  useAppSelector: (select: (state: unknown) => unknown) => select({ auth: h.auth }),
}));
vi.mock('../../store/authSlice', () => ({
  clearMfaChallenge: vi.fn(), isMfaSessionExpired: () => false, mfaSessionExpired: vi.fn(), verifyMfaAsync: vi.fn(),
}));
vi.mock('../../services/api', () => ({ sendMfaSms: vi.fn() }));
vi.mock('../../theme', () => ({
  useApprovalTheme: () => ({}), palette: { deny: {}, brand: {}, dark: {} }, radii: {}, spacing: {}, type: {},
}));
vi.mock('../../components/Spinner', () => ({ Spinner: 'Spinner' }));
vi.mock('../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));

import { all, draw, mount, tap, unmount } from '../tickets/miniReact.testkit';
import { MfaChallengeScreen } from './MfaChallengeScreen';

const challenge = {
  tempToken: 't', mfaMethod: 'totp', methods: ['totp', 'recovery'], recoveryAvailable: true, phoneLast4: null,
};
const answer = (error: string | null, isLoading = false) => {
  h.auth = { ...h.auth, isLoading, error };
  draw();
};

beforeEach(() => {
  vi.useFakeTimers();
  h.announce.mockClear();
  h.auth = { isLoading: false, error: null, mfaChallenge: challenge };
  mount(MfaChallengeScreen);
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe('what VoiceOver and TalkBack say on the code page', () => {
  it('names the field for the code it asks for', async () => {
    const name = () => all().find((n) => n.type === 'TextInput')!.props.accessibilityLabel;
    expect(name()).toBe('Verification code');
    await tap('Recovery code');
    expect(name()).toBe('Recovery code');
  });

  it('announces a wrong code once, and again only for the next try', () => {
    answer('Invalid code');
    expect(h.announce.mock.calls).toEqual([['Invalid code']]);
    // Typing draws the page again.
    all().find((n) => n.type === 'TextInput')!.props.onChangeText('12');
    draw();
    expect(h.announce).toHaveBeenCalledTimes(1);

    answer(null, true);
    answer('Invalid code');
    expect(h.announce).toHaveBeenCalledTimes(2);
  });
});
