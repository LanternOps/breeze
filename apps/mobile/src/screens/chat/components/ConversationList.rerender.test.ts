import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No React Native test runtime here (see vitest.config.ts), so `render` below
// walks the real components and skips a memo() child whose props are shallowly
// equal, as React does. Transcripts come from the real reducer, because its
// structural sharing is what keeps a finished message's props equal.
const h = vi.hoisted(() => ({ parsed: [] as string[] }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View',
  Platform: { select: () => undefined }, StyleSheet: { create: (s: unknown) => s }, useColorScheme: () => 'dark',
}));
vi.mock('react-native-reanimated', () => ({ default: { View: 'Animated.View' }, FadeIn: { duration: () => undefined } }));
vi.mock('react-native-markdown-display', () => ({
  default: ({ children }: { children: string }) => { h.parsed.push(children); return children; },
}));
vi.mock('../../../lib/motion', () => ({ haptic: { approve: vi.fn(), deny: vi.fn(), tap: vi.fn() } }));
vi.mock('../blocks', () => ({ renderBlockForOutput: () => null }));
vi.mock('./StreamingPulse', () => ({ StreamingPulse: () => null }));
vi.mock('./ToolIndicator', () => ({ ToolIndicator: 'ToolIndicator' }));

import reducer, {
  addPendingAssistantMessage, addUserMessage, appendDelta, appendToolEvent, finishAssistantMessage,
  loadHistory, planDecision, reconcileHistory, type AiChatState, type ChatMessage,
} from '../../../store/aiChatSlice';
import { ConversationList } from './ConversationList';

type Props = Record<string, any>;
type Memo = { $$typeof: symbol; type: (props: Props) => unknown };
const MEMO = Symbol.for('react.memo');
const sentAt = '2026-01-01T00:00:00Z';
const onRetry = vi.fn();
const onPlanDecide = vi.fn(async () => null);
const onPlanStop = vi.fn(async () => null);

let previous = new Map<string, Props>();
let rendered: string[] = [];
let nodes: ReactElement<Props>[] = [];

function render(state: AiChatState) {
  const next = new Map(previous);
  rendered = [];
  nodes = [];
  h.parsed = [];
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) return node.forEach((child, i) => walk(child, `${path}/${child?.key ?? i}`));
    if (!node || typeof node !== 'object' || !('props' in node)) return;
    const el = node as ReactElement<Props>;
    nodes.push(el);
    const memo = (el.type as unknown as Memo).$$typeof === MEMO ? (el.type as unknown as Memo) : null;
    const component = memo ? memo.type : el.type;
    if (typeof component !== 'function') return walk(el.props.children, path);
    const id = `${path}:${component.name}`;
    const old = previous.get(id);
    next.set(id, el.props);
    const keys = Object.keys({ ...old, ...el.props });
    if (memo && old && keys.every((k) => Object.is(old[k], el.props[k]))) return;
    if (component.name === 'AiMessage' || component.name === 'UserMessage') rendered.push(path.split('/').pop()!);
    walk((component as (props: Props) => unknown)(el.props), id);
  };
  walk(ConversationList({ messages: state.messages, inFlightTool: state.inFlightTool, onRetry, onPlanDecide, onPlanStop }), '');
  previous = next;
}

const answer = (id: string, extra: Partial<Extract<ChatMessage, { role: 'assistant' }>> = {}): ChatMessage =>
  ({ id, role: 'assistant', content: `answer ${id}`, toolEvents: [], sentAt, isStreaming: false, ...extra });
// Built fresh on every call, as a transcript fetched from the server is.
const finished = (): ChatMessage[] => [
  { id: 'u1', role: 'user', content: 'one', sentAt },
  answer('a1'),
  { id: 'u2', role: 'user', content: 'two', sentAt },
  answer('failed', { failed: true }),
  { id: 'u3', role: 'user', content: 'three', sentAt },
  answer('planned', {
    toolEvents: [{ toolUseId: 't1', toolName: 'run_script', state: 'started' }],
    plan: { toolUseId: 'p1', planId: 'p1', status: 'awaiting', steps: [] } as unknown as Extract<ChatMessage, { role: 'assistant' }>['plan'],
  }),
];
let state: AiChatState;
const act = (action: Parameters<typeof reducer>[1]) => { state = reducer(state, action); render(state); };

beforeEach(() => {
  vi.clearAllMocks();
  previous = new Map();
  state = [
    loadHistory({ sessionId: 's', messages: finished() }),
    addUserMessage({ id: 'u4', content: 'four', sentAt }),
    addPendingAssistantMessage({ id: 'live', sentAt }),
  ].reduce<AiChatState>((s, a) => reducer(s, a), reducer(undefined, { type: 'init' }));
  render(state);
});

describe('ConversationList while an answer streams', () => {
  it('renders every message once at first', () => {
    expect(rendered).toEqual(['u1', 'a1', 'u2', 'failed', 'u3', 'planned', 'u4', 'live']);
  });

  it('renders and parses only the streaming message on a delta', () => {
    act(appendDelta({ id: 'live', delta: 'Hello' }));
    expect(rendered).toEqual(['live']);
    expect(h.parsed).toEqual(['Hello']);
  });

  it('renders the last message once more when the stream ends, then leaves it alone', () => {
    act(appendDelta({ id: 'live', delta: 'an unclosed **marker' }));
    act(finishAssistantMessage({ id: 'live' }));
    expect(rendered).toEqual(['live']);
    expect(h.parsed).toEqual(['an unclosed **marker']);
    act(addUserMessage({ id: 'u5', content: 'five', sentAt }));
    expect(rendered).toEqual(['u5']);
  });

  it('renders a finished message whose plan is decided or whose tool returns, without parsing its text again', () => {
    act(planDecision({ messageId: 'planned', decision: 'approved' }));
    expect(rendered).toEqual(['planned']);
    expect(h.parsed).toEqual([]);
    act(appendToolEvent({ messageId: 'planned', event: { toolUseId: 't1', toolName: 'run_script', state: 'completed' } }));
    expect(rendered).toEqual(['planned']);
    expect(nodes.some((n) => n.type === ('ToolIndicator' as unknown) && n.props.state === 'completed')).toBe(true);
  });

  it('parses only new text when a dropped stream is caught up from the server', () => {
    const poll = (content: string) => reconcileHistory({
      sessionId: 's', messages: [...finished(), { id: 'u4', role: 'user', content: 'four', sentAt }, answer('a4', { content })], complete: false,
    });
    act(poll('Hel'));
    act(poll('Hello'));
    expect(h.parsed).toEqual(['Hello']);
  });

  it('passes the message id to retry and to the plan actions', async () => {
    nodes.find((n) => n.type === ('Pressable' as unknown))!.props.onPress();
    expect(onRetry).toHaveBeenCalledExactlyOnceWith('failed');
    const card = nodes.find((n) => 'onDecide' in n.props)!;
    await card.props.onDecide(true);
    await card.props.onStop();
    expect(onPlanDecide).toHaveBeenCalledExactlyOnceWith('planned', true);
    expect(onPlanStop).toHaveBeenCalledExactlyOnceWith('planned');
  });
});
