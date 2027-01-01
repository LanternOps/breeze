import '@/lib/i18n';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionError } from '@/lib/runAction';
import { useAuthStore } from '@/stores/auth';
import { DialogError, useDialogAction, type DialogActionResult } from './useDialogAction';

const { navigateTo, showToast } = vi.hoisted(() => ({ navigateTo: vi.fn(), showToast: vi.fn() }));
vi.mock('@/lib/navigation', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/navigation')>()), navigateTo }));
vi.mock('../shared/Toast', () => ({ showToast }));

beforeEach(() => {
  navigateTo.mockReset();
  showToast.mockReset();
  useAuthStore.setState({ user: { id: 'u1' } as never });
});

async function runWith(action: () => Promise<unknown>) {
  const { result } = renderHook(() => useDialogAction());
  let outcome: DialogActionResult<unknown> | undefined;
  await act(async () => { outcome = await result.current.run('It failed', action); });
  return { outcome, hook: result };
}

describe('useDialogAction', () => {
  it('a refusal gives back the status, the code and the answer of the server', async () => {
    const body = { error: 'No', code: 'TAKEN', by: 'x' };
    const { outcome, hook } = await runWith(() => Promise.reject(new ActionError('No', 409, 'TAKEN', body)));
    expect(outcome).toEqual({ ok: false, status: 409, code: 'TAKEN', body });
    expect([hook.current.error, hook.current.errorCode]).toEqual(['No', 'TAKEN']);
    act(() => hook.current.clearError());
    expect([hook.current.error, hook.current.errorCode]).toEqual([null, undefined]);
  });

  it('one without a code, and a failure of our own, have none', async () => {
    expect((await runWith(() => Promise.reject(new ActionError('No', 500)))).outcome).toEqual({ ok: false, status: 500, code: undefined, body: undefined });
    const { outcome, hook } = await runWith(() => Promise.reject(new Error('bug')));
    expect(outcome).toEqual({ ok: false, status: 0, code: undefined, body: undefined });
    expect([hook.current.error, hook.current.errorCode]).toEqual(['It failed', undefined]);
  });

  it('the code of the last failure is gone once the action worked', async () => {
    const { result } = renderHook(() => useDialogAction());
    await act(async () => { await result.current.run('x', () => Promise.reject(new ActionError('No', 403, 'MFA_REQUIRED'))); });
    await act(async () => { await result.current.run('x', async () => 1); });
    expect([result.current.error, result.current.errorCode]).toEqual([null, undefined]);
  });
});

describe('DialogError', () => {
  it.each(['MFA_REQUIRED', 'MFA_STEP_UP_REQUIRED'])('%s has a button to the sign-in page and back', (code) => {
    window.history.replaceState(null, '', '/admin/x?a=1#b=2');
    render(<DialogError message="Sign in again." code={code} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(navigateTo.mock.calls).toEqual([[`/login?next=${encodeURIComponent('/admin/x?a=1#b=2')}`]]);
  });

  it('an account without a password gets no button: its provider would sign it in as before', () => {
    useAuthStore.setState({ user: { id: 'u1', hasPassword: false } as never });
    render(<DialogError message="Sign in again." code="MFA_REQUIRED" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Sign in again.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('any other failure has none, and no failure draws nothing', () => {
    const { rerender, container } = render(<DialogError message="No" code="TAKEN" />);
    expect(screen.getByRole('alert')).toHaveTextContent('No');
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<DialogError message={null} code="MFA_REQUIRED" />);
    expect(container).toBeEmptyDOMElement();
  });
});
