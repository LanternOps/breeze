import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { held } from '../../testUtils/waitingButton';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import { useOpenAfterRead } from './useOpenAfterRead';

beforeEach(() => vi.clearAllMocks());

/** A row was saved, and the read after it ended like this. */
const savedAndRead = async (ok: boolean) => {
  const { result } = renderHook(() => useOpenAfterRead());
  await act(() => result.current.savedThenRead('a', Promise.resolve(ok)));
  return result.current;
};

describe('a row that was saved, when the read after it failed', () => {
  it('does not open with the old values, and says why', async () => {
    const { openAfterRead } = await savedAndRead(false);
    const open = vi.fn();
    openAfterRead('a', open);
    expect(open).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/could not be read again after your change.*Retry/) });
  });

  it('opens again after a read that worked, and not by itself', async () => {
    const { savedThenRead, openAfterRead } = await savedAndRead(false);
    const refused = vi.fn();
    openAfterRead('a', refused);
    await act(() => savedThenRead(null, Promise.resolve(true)));
    expect(refused).not.toHaveBeenCalled();
    const open = vi.fn();
    openAfterRead('a', open);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('waits for a read that runs, without a message', async () => {
    const { savedThenRead, openAfterRead } = await savedAndRead(false);
    const again = held<boolean>();
    const read = savedThenRead(null, again.promise);
    const open = vi.fn();
    openAfterRead('a', open);
    expect(open).not.toHaveBeenCalled();
    again.answer(true);
    await act(() => read);
    expect(open).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('holds up no other row and no new one', async () => {
    const { openAfterRead } = await savedAndRead(false);
    const open = vi.fn();
    openAfterRead('b', open);
    openAfterRead(null, open);
    expect(open).toHaveBeenCalledTimes(2);
    expect(showToast).not.toHaveBeenCalled();
  });
});

it('a row opens at once when the read after its save worked', async () => {
  const { openAfterRead } = await savedAndRead(true);
  const open = vi.fn();
  openAfterRead('a', open);
  expect(open).toHaveBeenCalledTimes(1);
});
