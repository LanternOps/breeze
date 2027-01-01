import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('../screenHarness')).hooks,
}));
const h = vi.hoisted(() => ({ announce: vi.fn() }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: h.announce },
  Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
  useWindowDimensions: () => ({ height: 800 }),
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' }, FadeIn: { duration: () => undefined }, cancelAnimation: vi.fn(),
  useAnimatedStyle: () => ({}), useReducedMotion: () => true, useSharedValue: (value: number) => ({ value }),
  withRepeat: vi.fn(), withSequence: vi.fn(), withTiming: vi.fn(),
}));
vi.mock('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle', Path: 'Path', Rect: 'Rect' }));
vi.mock('../../../theme', () => ({
  useApprovalTheme: () => ({}), palette: { approve: {} }, radii: {}, spacing: {}, type: {},
}));
vi.mock('../../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));
vi.mock('../../../lib/useNetworkConnected', () => ({ useNetworkConnected: () => true }));
vi.mock('../../../lib/useVoiceInput', () => ({
  useVoiceInput: () => ({ state: { kind: 'idle' }, available: true, toggle: vi.fn(), openSettings: vi.fn() }),
}));
vi.mock('../../../lib/voiceState', () => ({ errorMessage: () => null, isListening: () => false }));
vi.mock('../../../lib/analytics', () => ({ track: vi.fn() }));
vi.mock('./Avatar', () => ({ Avatar: 'Avatar' }));
vi.mock('./StatusPill', () => ({ StatusPill: 'StatusPill' }));

import { mount, textOf } from '../screenHarness';
import { ChatHeader } from './ChatHeader';
import { Composer } from './Composer';
import { UnsentMessages } from './UserMessage';

describe('Composer', () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  beforeEach(() => vi.clearAllMocks());
  const open = (props: Partial<Parameters<typeof Composer>[0]> = {}) => {
    const screen = mount(() => Composer({ onSend, ...props }));
    const names = () => screen.find((n) => n.type === 'Pressable').map((n) => n.props.accessibilityLabel);
    const button = (name: string) => screen.find((n) => n.props.accessibilityLabel === name)[0]?.props;
    const write = async (text: string) => { screen.props('TextInput').onChangeText(text); await screen.settle(); };
    return { screen, names, button, write };
  };

  it('names Send, and sends what was written', async () => {
    const c = open();
    await c.write(' help ');
    c.button('Send message').onPress();
    expect(onSend).toHaveBeenCalledWith('help');
    await c.screen.settle();
    expect(c.screen.props('TextInput').value).toBe('');
  });

  it('shows Stop in place of Send while an answer is written, and keeps the next message in the box', async () => {
    const c = open({ onStop });
    await c.write('next');
    expect(c.names()).toEqual(['Stop answer']);
    c.button('Stop answer').onPress();
    expect(onStop).toHaveBeenCalledTimes(1);
    c.screen.props('TextInput').onSubmitEditing();
    expect(onSend).not.toHaveBeenCalled();
    expect(c.screen.props('TextInput')).toMatchObject({ value: 'next', editable: true });
  });

  it('while sending is off: keeps the text, can be written in, and says why', async () => {
    const why = 'Checking your last reply.';
    const c = open({ sendBlocked: why });
    await c.write('next');
    expect(c.button('Send message')).toMatchObject({ disabled: true, accessibilityHint: why });
    c.button('Send message').onPress();
    c.screen.props('TextInput').onSubmitEditing();
    expect(onSend).not.toHaveBeenCalled();
    expect(c.screen.props('TextInput')).toMatchObject({ value: 'next', editable: true });
    expect(c.screen.text()).toContain(why);
    expect(h.announce.mock.calls).toEqual([[why]]);
  });

  it('keeps the text that was not taken', async () => {
    onSend.mockReturnValueOnce(false);
    const c = open();
    await c.write('next');
    c.button('Send message').onPress();
    await c.screen.settle();
    expect(c.screen.props('TextInput').value).toBe('next');
  });

  it('says that it is stopping, and takes no second tap', () => {
    expect(open({ onStop, stopping: true }).button('Stopping answer')).toMatchObject({
      disabled: true, accessibilityState: { busy: true, disabled: true },
    });
  });
});

describe('ChatHeader', () => {
  it('names History and New chat', () => {
    const onOpenHistory = vi.fn();
    const onNewChat = vi.fn();
    const screen = mount(() => ChatHeader({ userName: 'A', onOpenSettings: vi.fn(), onOpenHistory, onNewChat }));
    const buttons = screen.find((n) => typeof n.type === 'function' && 'label' in n.props)
      .map((n) => (n.type as unknown as (p: unknown) => { props: Record<string, any> })(n.props).props);
    expect(buttons.map((b) => [b.accessibilityLabel, b.accessibilityRole])).toEqual([
      ['History', 'button'], ['New chat', 'button'],
    ]);
    buttons[0].onPress();
    buttons[1].onPress();
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });
});

describe('UnsentMessages', () => {
  const message = (id: string, extra = {}) => ({
    id, content: `text ${id}`, sentAt: 't', sessionId: 's', state: 'not_sent' as const, reason: null, verify: false,
    seenUserRows: 0, needsNewChat: false, ...extra,
  });

  it('gives each message its own retry, with a name that says which', () => {
    const onRetry = vi.fn();
    const tree = UnsentMessages({
      messages: [message('a'), message('b', { needsNewChat: true }), message('c', { state: 'checking' })], onRetry,
    });
    const screen = mount(() => tree);
    const buttons = screen.find((n) => n.type === 'Pressable').map((n) => n.props);
    expect(buttons.map((b) => b.accessibilityLabel)).toEqual(['Retry: text a', 'Send in a new chat: text b']);
    buttons[1].onPress();
    expect(onRetry.mock.calls).toEqual([['b']]);
    expect(textOf(tree)).toContain('Not sent');
  });
});
