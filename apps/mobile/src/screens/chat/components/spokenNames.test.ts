import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('../../tickets/miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  Modal: 'Modal', Pressable: 'Pressable', ScrollView: 'ScrollView', Switch: 'Switch', Text: 'Text', View: 'View',
}));
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' }, FadeIn: { duration: () => undefined },
}));
vi.mock('../../../theme', () => ({
  useApprovalTheme: () => ({}), palette: { brand: {}, dark: {} }, radii: {}, spacing: {}, type: {},
}));
vi.mock('../../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));
vi.mock('../blocks', () => ({ renderBlockForOutput: () => null }));
vi.mock('./MarkdownBody', () => ({ MarkdownBody: 'MarkdownBody' }));
vi.mock('./PlanCard', () => ({ PlanCard: 'PlanCard' }));
vi.mock('./StreamingPulse', () => ({ StreamingPulse: 'StreamingPulse' }));
vi.mock('./ToolIndicator', () => ({ ToolIndicator: 'ToolIndicator' }));
vi.mock('../modelPicker', async (original) => ({
  ...(await original<object>()),
  showPicker: () => true,
  effectiveChoice: () => ({ offeringId: null, options: {} }),
  chosenOffering: () => null,
  pickerRows: () => [],
  optionControls: () => ({ effort: null, fast: { label: 'Fast (2x)' }, thinking: true }),
}));

import { all, button, byLabel, mount, unmount } from '../../tickets/miniReact.testkit';
import { AiMessage } from './AiMessage';
import { Avatar } from './Avatar';
import { ModelPicker } from './ModelPicker';

afterEach(unmount);

describe('what VoiceOver and TalkBack say on Home', () => {
  it('the initials are the button for Settings', () => {
    const onPress = vi.fn();
    mount(Avatar, { name: 'Ada Example', onPress });
    expect(byLabel('Settings')?.props.accessibilityRole).toBe('button');
    byLabel('Settings')!.props.onPress();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('each switch of the model menu says what it switches', () => {
    mount(ModelPicker, { picker: { state: { choices: {} }, suggested: [] } });
    expect(all().filter((n) => n.type === 'Switch').map((n) => n.props.accessibilityLabel)).toEqual([
      'Fast (2x)', 'Thinking',
    ]);
  });

  it('"Tap to retry" is a button, and only text where nothing can be retried', () => {
    const message = { id: 'm1', role: 'assistant', content: '', toolEvents: [], isStreaming: false, failed: true };
    const Row = (AiMessage as unknown as { type: unknown }).type;
    const onRetry = vi.fn();
    mount(Row, { message, inFlightTool: null, onRetry });
    const retry = button('Stopped. Tap to retry.')!;
    expect(retry.props.accessibilityRole).toBe('button');
    retry.props.onPress();
    expect(onRetry).toHaveBeenCalledWith('m1');
    unmount();

    mount(Row, { message, inFlightTool: null });
    expect(button('Stopped. Tap to retry.')!.props.accessibilityRole).toBeUndefined();
  });
});
