import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProcessManager from './ProcessManager';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('Auto Refresh waits for the answer of a slow device, and asks again after it', async () => {
  const onRefresh = vi.fn();
  const list = (loading: boolean) => <ProcessManager deviceId="d" processes={[]} loading={loading} onRefresh={onRefresh} />;
  const { rerender } = render(list(false));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Auto Refresh' }));
  await pass(5000);
  expect(onRefresh).toHaveBeenCalledTimes(1);

  rerender(list(true));
  await pass(20_000);
  // A second read would make the one that is running out of date.
  expect(onRefresh).toHaveBeenCalledTimes(1);

  rerender(list(false));
  await pass(5000);
  expect(onRefresh).toHaveBeenCalledTimes(2);
});
