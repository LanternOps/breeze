import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

const h = vi.hoisted(() => ({ rows: [] as unknown[], alert: vi.fn(), clear: vi.fn(), read: vi.fn(), dispatch: vi.fn() }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useState: () => [h.rows, vi.fn()],
}));
vi.mock('react-native', () => ({
  Alert: { alert: h.alert }, Pressable: 'Pressable', Text: 'Text', View: 'View',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../../store', () => ({ useAppDispatch: () => h.dispatch, useAppSelector: () => 1 }));
vi.mock('../../services/timeEntryQueue', () => ({ clearNeedsAttention: h.clear, readNeedsAttention: h.read }));
vi.mock('../../lib/errorReporting', () => ({ reportInternalError: vi.fn() }));
import { needsAttentionChanged } from '../../store/timeSlice';
import { ParkedEntries } from './ParkedEntries';

type Element = ReactElement<Record<string, any>>;
function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as Element;
  return [node, ...nodes(node.props.children)];
}
const refused = {
  write: { id: 'w1', kind: 'create', payload: { startedAt: '2026-06-08T09:00:00Z', endedAt: '2026-06-10T16:00:00Z' }, queuedAt: '2026-06-10T16:00:00Z', attempts: 0 },
  status: 400, message: 'endedAt: A time entry can be at most 24 hours long', failedAt: '2026-06-10T17:00:00Z',
};

beforeEach(() => { vi.clearAllMocks(); h.rows = [refused]; h.read.mockResolvedValue([]); });

describe('ParkedEntries', () => {
  it('shows nothing when every entry was saved', () => {
    h.rows = [];
    expect(ParkedEntries()).toBeNull();
  });

  it('shows why an entry was refused', () => {
    expect(nodes(ParkedEntries()).map((node) => node.props.children)).toContain(refused.message);
  });

  it('removes the only record of the time after a confirmation, and not before', async () => {
    nodes(ParkedEntries()).find((node) => node.type === ('Pressable' as unknown))!.props.onPress();
    expect(h.clear).not.toHaveBeenCalled();
    const buttons = h.alert.mock.calls[0]![2] as Array<{ text: string; onPress?: () => void }>;
    expect(buttons.map((button) => button.text)).toEqual(['Keep', 'Remove']);
    buttons[1]!.onPress!();
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledWith(needsAttentionChanged(0)));
    expect(h.clear).toHaveBeenCalledWith(['w1']);
  });
});
