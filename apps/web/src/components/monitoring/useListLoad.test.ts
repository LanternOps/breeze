import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useListLoad, type ListLoadResult } from './useListLoad';

type Row = { id: string };

it('drops the answer of the read that was replaced, also when that read fails late', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let answer!: (result: ListLoadResult<Row>) => void;
  let fail!: (reason: unknown) => void;
  const slow = () => new Promise<ListLoadResult<Row>>((resolve) => { answer = resolve; });
  const failing = () => new Promise<ListLoadResult<Row>>((_resolve, reject) => { fail = reject; });
  const quick = async () => ({ data: [{ id: 'new' }], truncated: false });
  const hook = renderHook(({ load }) => useListLoad<Row>(load), { initialProps: { load: slow as () => Promise<ListLoadResult<Row>> } });
  hook.rerender({ load: failing });
  hook.rerender({ load: quick });
  await waitFor(() => expect(hook.result.current.status).toBe('success'));
  await act(async () => { answer({ data: [{ id: 'old' }], truncated: false }); fail(new TypeError('Failed to fetch')); });
  expect(hook.result.current).toMatchObject({ status: 'success', error: null, data: [{ id: 'new' }] });
});
