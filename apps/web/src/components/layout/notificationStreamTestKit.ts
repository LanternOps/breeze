import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { useEventStream as useRealEventStream } from '../../hooks/useEventStream';

// The real hook keeps both callbacks stable. Replacing them on render runs the
// subscription cleanup, which cancels a pending notification refetch.
export const useEventStream = vi.fn<typeof useRealEventStream>().mockReturnValue({
  connected: true,
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
});

export async function notifyCreated(duringDebounce?: () => void) {
  const options = useEventStream.mock.lastCall?.[0];
  if (!options) throw new Error('NotificationCenter has not mounted');
  // Only control the debounce. Testing Library's user interactions need real timers.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() => options.onEvent({ type: 'notification.created', orgId: 'o1', payload: {}, metadata: {} }));
    duringDebounce?.();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
      // The active ticket check is lazy, even when it suppresses the toast.
      await vi.dynamicImportSettled();
    });
  } finally {
    vi.useRealTimers();
  }
}
