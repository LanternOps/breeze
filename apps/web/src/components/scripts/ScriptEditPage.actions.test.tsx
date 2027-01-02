import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { ScriptAdmissionResult } from '@breeze/shared';
import ScriptEditPage from './ScriptEditPage';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { runSignOutPressedHooks } from '../../stores/logoutHooks';
import { navigateTo } from '@/lib/navigation';

const { fetchWithAuthMock, showToastMock, formProps } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(), showToastMock: vi.fn(), formProps: { current: null as unknown as Record<string, never> },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
const claims = vi.hoisted(() => ({ current: { scope: 'partner' } }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: claims.current }),
}));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));
vi.mock('./ScriptForm', () => ({
  default: (props: Record<string, never>) => { formProps.current = props; return <div data-testid="form" />; },
}));
vi.mock('./ScriptExecutionModal', () => ({
  default: ({ script, onExecute }: { script: { name: string; content?: string }; onExecute: (id: string, d: string[], p: object, r: string) => Promise<ScriptAdmissionResult> }) => (
    <div data-testid="run-dialog">
      {script.name}: {script.content}
      <button type="button" onClick={() => void onExecute('s1', ['d1'], {}, 'system')}>Start</button>
    </div>
  ),
}));

const stored = {
  id: 's1', name: 'Cleanup', category: 'Maintenance', language: 'bash', osTypes: ['linux'], content: 'echo hi',
  orgId: 'o1', partnerId: 'p1', isSystem: false,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const grant = (action: string) => ({ resource: 'scripts', action });
let answers: Record<string, () => Response>;
const calls = (key: string) => fetchWithAuthMock.mock.calls.filter(([url, init]) => `${(init as RequestInit)?.method ?? 'GET'} ${url}` === key);
const form = () => formProps.current as unknown as {
  onSubmit: (v: object) => Promise<void>; saveError?: string; ownerError?: string; onDirtyChange: (dirty: boolean) => void; onCancel: () => void; discarded?: boolean;
  onEdit: () => void; onSaved: () => void; onSavedWithMore: () => void; held?: boolean; loading?: boolean; isNew?: boolean; scriptId?: string;
  categories?: string[]; categoriesUnread?: () => Promise<unknown>;
};

beforeEach(() => {
  window.sessionStorage.clear();
  vi.mocked(navigateTo).mockReset();
  claims.current = { scope: 'partner' };
  showToastMock.mockClear();
  answers = {
    'GET /scripts/s1': () => json(stored),
    'GET /scripts?limit=100&page=1&includeContent=false': () => json({ data: [stored, { ...stored, id: 's2', category: 'Printers' }], pagination: { total: 2 } }),
  };
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) =>
    answers[`${init?.method ?? 'GET'} ${url}`]?.() ?? json({ error: 'Not found' }, 404));
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
});
const show = async () => { render(<ScriptEditPage scriptId="s1" />); await screen.findByTestId('form'); };

describe('Delete on the script page', () => {
  afterEach(() => vi.useRealTimers());
  const undoToast = () => showToastMock.mock.calls.map(([toast]) => toast).find((toast) => toast.type === 'undo');
  /** Answers the question with yes; the time for Undo runs from here. */
  const confirm = () => {
    fireEvent.click(screen.getByTestId('script-page-delete'));
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-page-delete-confirm'));
  };
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('asks in the words of the list, waits for Undo, then deletes, says so and goes to the list as it was', async () => {
    window.sessionStorage.setItem('breeze.list.scripts', JSON.stringify({ userId: 'u1', orgId: useOrgStore.getState().currentOrgId, hash: 'q=clean&page=2' }));
    answers['DELETE /scripts/s1'] = () => json({ success: true });
    await show();
    fireEvent.click(screen.getByTestId('script-page-delete'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Delete “Cleanup”?');
    expect(screen.getByRole('dialog')).toHaveTextContent('Jobs and flows that use it can no longer run it. You can undo this for 20 seconds after you confirm.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    confirm();
    expect(undoToast()).toMatchObject({ message: 'Deleting “Cleanup”…' });
    await wait(19_999);
    expect(calls('DELETE /scripts/s1')).toHaveLength(0);
    expect(navigateTo).not.toHaveBeenCalled();
    await wait(1);
    expect(navigateTo).toHaveBeenCalledWith('/scripts#q=clean&page=2');
    expect(calls('DELETE /scripts/s1')).toHaveLength(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Cleanup') }));
    // The form is gone before the page is left, so its question about unsaved changes is not asked.
    expect(screen.queryByTestId('form')).toBeNull();
  });

  it('meanwhile nothing else can be started, and Undo gives the page back with its edits', async () => {
    await show();
    act(() => form().onDirtyChange(true));
    confirm();
    expect(form().held).toBe(true);
    expect(screen.getByTestId('script-page-delete')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('script-page-delete'));
    expect(screen.queryByTestId('script-page-delete-confirm')).toBeNull();
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
    expect(screen.getByTestId('script-page-run')).toBeDisabled();
    act(() => undoToast().onUndo());
    await wait(21_000);
    expect(calls('DELETE /scripts/s1')).toHaveLength(0);
    expect(form().held).toBe(false);
    expect(screen.getByTestId('script-page-delete')).toHaveAttribute('aria-disabled', 'false');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  /** Opens the question from the button and answers it, as a keyboard does: the focus is on what is pressed. */
  const confirmByKeyboard = async () => {
    const button = screen.getByTestId('script-page-delete');
    button.focus();
    fireEvent.click(button);
    const yes = screen.getByTestId('script-page-delete-confirm');
    yes.focus();
    await act(async () => { fireEvent.click(yes); });
    return button;
  };

  it('answered by keyboard: the focus is on Delete, and back on it after Undo', async () => {
    await show();
    const button = await confirmByKeyboard();
    expect(button).toHaveFocus();
    // Undo stands in a message that closes with it.
    const message = document.body.appendChild(document.createElement('div'));
    message.dataset.toastType = 'undo';
    const undo = message.appendChild(document.createElement('button'));
    undo.focus();
    act(() => undoToast().onUndo());
    message.remove();
    expect(button).toHaveFocus();
  });

  it('a delete that fails gives the focus back when it is nowhere', async () => {
    answers['DELETE /scripts/s1'] = () => json({ error: 'No' }, 500);
    await show();
    confirm();
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    await wait(20_000);
    expect(screen.getByTestId('script-page-delete')).toHaveFocus();
  });

  it('a delete that is given up does not take the focus from where the person is by then', async () => {
    await show();
    await confirmByKeyboard();
    const runs = screen.getByRole('link', { name: 'Execution History' });
    runs.focus();
    act(() => undoToast().onUndo());
    expect(runs).toHaveFocus();
  });

  it('is sent once, also when the person has gone to another page, and does not fetch them back', async () => {
    answers['DELETE /scripts/s1'] = () => json({ success: true });
    const view = render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('form');
    confirm();
    view.unmount();
    await wait(21_000);
    expect(calls('DELETE /scripts/s1')).toHaveLength(1);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  describe('of a script that is already on its way out, confirmed before this page was opened', () => {
    it('follows that one: Undo gives this page back', async () => {
      const first = render(<ScriptEditPage scriptId="s1" />);
      await screen.findByTestId('form');
      confirm();
      first.unmount();
      render(<ScriptEditPage scriptId="s1" />);
      await wait(0);
      fireEvent.click(screen.getByTestId('script-page-delete'));
      fireEvent.click(screen.getByTestId('script-page-delete-confirm'));
      expect(form().held).toBe(true);
      act(() => undoToast().onUndo());
      expect(form().held).toBe(false);
      await wait(21_000);
      expect(calls('DELETE /scripts/s1')).toHaveLength(0);
    });

    it('and once it is deleted this page goes to the list', async () => {
      answers['DELETE /scripts/s1'] = () => json({ success: true });
      const first = render(<ScriptEditPage scriptId="s1" />);
      await screen.findByTestId('form');
      confirm();
      first.unmount();
      render(<ScriptEditPage scriptId="s1" />);
      await wait(0);
      fireEvent.click(screen.getByTestId('script-page-delete'));
      fireEvent.click(screen.getByTestId('script-page-delete-confirm'));
      await wait(20_000);
      expect(calls('DELETE /scripts/s1')).toHaveLength(1);
      expect(navigateTo).toHaveBeenCalledWith('/scripts');
    });
  });

  it('is sent before the session ends when the person signs out during the wait, and only once', async () => {
    answers['DELETE /scripts/s1'] = () => json({ success: true });
    await show();
    confirm();
    act(() => runSignOutPressedHooks());
    expect(calls('DELETE /scripts/s1')).toHaveLength(1);
    act(() => runSignOutPressedHooks());
    await wait(21_000);
    expect(calls('DELETE /scripts/s1')).toHaveLength(1);
  });

  it('asks and answers with the name that was saved on this page', async () => {
    answers['PUT /scripts/s1'] = () => json({ ...stored, name: 'Cleanup 2' });
    answers['DELETE /scripts/s1'] = () => json({ success: true });
    await show();
    await act(() => form().onSubmit({ name: 'Cleanup 2' }));
    confirm();
    await wait(20_000);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '"Cleanup 2" deleted' }));
    expect(calls('DELETE /scripts/s1')).toHaveLength(1);
  });

  it('stays and gives the reason of the server when it is refused', async () => {
    answers['DELETE /scripts/s1'] = () => json({ error: 'Cannot delete script with active executions' }, 409);
    await show();
    confirm();
    await wait(20_000);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringContaining('active executions'),
    }));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(form().held).toBe(false);
  });

  it.each([
    ['without scripts:delete', { permissions: [grant('read'), grant('write'), grant('execute')] }, {}],
    ['for a built-in script', {}, { isSystem: true, orgId: null, partnerId: null }],
    ['for a partner-wide script without the right to it', { canManagePartnerWide: false }, { orgId: null }],
  ])('is not offered %s', async (_name, user, script) => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true, ...user } } as never);
    answers['GET /scripts/s1'] = () => json({ ...stored, ...script });
    await show();
    expect(screen.queryByTestId('script-page-delete')).toBeNull();
  });
});

describe('the way back to the list', () => {
  it('Cancel and the breadcrumb lead to the list with its filter, order and page', async () => {
    window.sessionStorage.setItem('breeze.list.scripts', JSON.stringify({ userId: 'u1', orgId: useOrgStore.getState().currentOrgId, hash: 'q=clean&sort=name.desc&page=3' }));
    await show();
    expect(screen.getByRole('link', { name: 'Scripts' })).toHaveAttribute('href', '/scripts#q=clean&sort=name.desc&page=3');
    act(() => form().onCancel());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts#q=clean&sort=name.desc&page=3'));
  });

  it('so does the link of a script that cannot be opened', async () => {
    window.sessionStorage.setItem('breeze.list.scripts', JSON.stringify({ userId: 'u1', orgId: useOrgStore.getState().currentOrgId, hash: 'q=clean' }));
    answers['GET /scripts/s1'] = () => json({ error: 'Not found' }, 404);
    render(<ScriptEditPage scriptId="s1" />);
    expect(await screen.findByRole('link', { name: /Back to scripts/i })).toHaveAttribute('href', '/scripts#q=clean');
  });
});

describe('a new script that was saved', () => {
  it('stays open as the script that was made, and the next save changes it', async () => {
    answers['POST /scripts'] = () => json({ ...stored, id: 's7' }, 201);
    answers['PUT /scripts/s7'] = () => json({ ...stored, id: 's7' });
    window.history.replaceState(null, '', '/scripts/new');
    render(<ScriptEditPage />);
    await screen.findByTestId('form');
    // The form was left without an organization: the one in the header became the owner.
    await act(() => form().onSubmit({ name: 'Cleanup', availability: 'org' }));
    act(() => form().onSaved());
    expect(navigateTo).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/scripts/s7');
    expect(form().isNew).toBe(false);
    await act(() => form().onSubmit({ name: 'Cleanup 2', availability: 'org' }));
    expect(calls('PUT /scripts/s7')).toHaveLength(1);
    // It stays with its organization, which the server would otherwise miss and refuse.
    expect(JSON.parse(calls('PUT /scripts/s7')[0]![1].body)).toEqual({ name: 'Cleanup 2' });
    expect(calls('POST /scripts')).toHaveLength(1);
  });
});

describe('Leaving with unsaved changes', () => {
  const dirty = async () => { await show(); act(() => form().onDirtyChange(true)); };

  it('Cancel asks in the window of the app, and Cancel in it keeps the page', async () => {
    await dirty();
    act(() => form().onCancel());
    await screen.findByTestId('settings-discard-dialog');
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(navigateTo).not.toHaveBeenCalled();
    expect(form().discarded).toBe(false);
  });

  it('after the answer the form holds nothing more to ask about, and the page goes to the list', async () => {
    await dirty();
    let discardedAtLeave: unknown;
    vi.mocked(navigateTo).mockImplementation(async () => { discardedAtLeave = form().discarded; return undefined as never; });
    act(() => form().onCancel());
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts'));
    expect(discardedAtLeave).toBe(true);
  });

  it('Cancel without changes leaves at once', async () => {
    await show();
    act(() => form().onCancel());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts'));
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('Duplicate asks before it makes the copy, and says that the copy takes the saved version', async () => {
    answers['POST /scripts/s1/clone'] = () => json({ id: 's9' }, 201);
    await dirty();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(await screen.findByTestId('settings-discard-dialog')).toHaveTextContent('The copy takes the saved version');
    expect(calls('POST /scripts/s1/clone')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(calls('POST /scripts/s1/clone')).toHaveLength(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Copy created. You are now editing the copy.' }));
  });

  it('what is typed while the copy is made is still asked about', async () => {
    let answer: (r: Response) => void = () => {};
    answers['POST /scripts/s1/clone'] = () => new Promise<Response>((resolve) => { answer = resolve; }) as never;
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(calls('POST /scripts/s1/clone')).toHaveLength(1));
    act(() => form().onDirtyChange(true));
    await act(async () => answer(json({ id: 's9' }, 201)));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(form().discarded).toBe(false);
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
  });

  it('the answer to the question is only for the changes it was given for: a later one is asked about', async () => {
    let answer: (r: Response) => void = () => {};
    answers['POST /scripts/s1/clone'] = () => new Promise<Response>((resolve) => { answer = resolve; }) as never;
    await dirty();
    act(() => form().onEdit());
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(calls('POST /scripts/s1/clone')).toHaveLength(1));
    act(() => form().onEdit());
    await act(async () => answer(json({ id: 's9' }, 201)));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(form().discarded).toBe(false);
    // The person can still stay, so the message does not say that they are on the copy.
    expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Copy created. It is in the list of scripts.' });
  });

  it('a double click on the answer makes one copy', async () => {
    answers['POST /scripts/s1/clone'] = () => json({ id: 's9' }, 201);
    await dirty();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    fireEvent.doubleClick(await screen.findByTestId('settings-discard-confirm'));
    const confirm = screen.queryByTestId('settings-discard-confirm');
    if (confirm) { act(() => { confirm.click(); confirm.click(); }); }
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(calls('POST /scripts/s1/clone')).toHaveLength(1);
  });

  it('a copy that fails leaves the changes in the form', async () => {
    answers['POST /scripts/s1/clone'] = () => json({ error: 'No' }, 500);
    await dirty();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(form().discarded).toBe(false);
    expect(navigateTo).not.toHaveBeenCalled();
  });
});

describe('Run on devices on the script page', () => {
  it('opens the run dialog with the script as it is stored now, and follows the run', async () => {
    await show();
    answers['GET /scripts/s1'] = () => json({ ...stored, content: 'echo newer' });
    answers['POST /scripts/s1/execute'] = () => json({
      requestId: 'r', status: 'queued', targets: [{ requestedDeviceId: 'd1', admission: 'admitted', executionId: 'e1' }],
    }, 201);
    fireEvent.click(screen.getByTestId('script-page-run'));
    expect(await screen.findByTestId('run-dialog')).toHaveTextContent('Cleanup: echo newer');
    fireEvent.click(screen.getByText('Start'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/d1#scripts/e1'));
  });

  it('opens nothing when the form was changed while the script was read', async () => {
    await show();
    let answer!: (r: Response) => void;
    const usual = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      (url === '/scripts/s1' ? new Promise<Response>((resolve) => { answer = resolve; }) : usual(url, init)));
    fireEvent.click(screen.getByTestId('script-page-run'));
    act(() => form().onDirtyChange(true));
    await act(async () => { answer(json(stored)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByTestId('run-dialog')).toBeNull();
    expect(screen.getByTestId('script-page-run-unsaved')).toBeInTheDocument();
  });

  it('waits for the changes to be saved, and says so', async () => {
    await show();
    expect(screen.queryByTestId('script-page-run-unsaved')).toBeNull();
    act(() => form().onDirtyChange(true));
    expect(screen.getByTestId('script-page-run')).toBeDisabled();
    expect(screen.getByTestId('script-page-run-unsaved')).toHaveTextContent('Save your changes to run the script: a run takes the saved version.');
    act(() => form().onDirtyChange(false));
    expect(screen.getByTestId('script-page-run')).toBeEnabled();
  });

  it('is not offered without scripts:execute, nor for a new script', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [grant('read'), grant('write')] } } as never);
    const { unmount } = render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('form');
    expect(screen.queryByTestId('script-page-run')).toBeNull();
    unmount();
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
    render(<ScriptEditPage />);
    expect(screen.queryByTestId('script-page-run')).toBeNull();
    expect(screen.queryByTestId('script-page-delete')).toBeNull();
  });
});

describe('Save on the script page', () => {
  it('hands the reason of a refusal to the form, which shows it beside Save', async () => {
    answers['PUT /scripts/s1'] = () => json({ error: 'A secret cannot be used here' }, 400);
    await show();
    await act(async () => { await expect(form().onSubmit({ name: 'x' })).rejects.toBeTruthy(); });
    expect(form().saveError).toBe('A secret cannot be used here');
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'A secret cannot be used here' }));
    answers['PUT /scripts/s1'] = () => json(stored);
    await act(() => form().onSubmit({ name: 'x' }));
    expect(form().saveError).toBeUndefined();
    expect(showToastMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success' }));
  });
});

describe('while the script is saved', () => {
  const saving = async () => {
    let answer: (r: Response) => void = () => {};
    answers['PUT /scripts/s1'] = () => new Promise<Response>((resolve) => { answer = resolve; }) as never;
    await show();
    let done: Promise<void>;
    act(() => { done = form().onSubmit({ name: 'x' }); });
    return async () => { await act(async () => { answer(json(stored)); await done; }); };
  };

  it('Delete, Duplicate and Run wait, and Cancel asks nothing and leaves nothing', async () => {
    const finish = await saving();
    act(() => form().onDirtyChange(true));
    expect(screen.getByTestId('script-page-delete')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeDisabled();
    act(() => form().onDirtyChange(false));
    expect(screen.getByTestId('script-page-run')).toBeDisabled();
    act(() => form().onCancel());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
    await finish();
    expect(screen.getByTestId('script-page-delete')).toBeEnabled();
    expect(screen.getByTestId('script-page-run')).toBeEnabled();
  });

  it('the form is held while the copy is made', async () => {
    let answer: (r: Response) => void = () => {};
    answers['POST /scripts/s1/clone'] = () => new Promise<Response>((resolve) => { answer = resolve; }) as never;
    await show();
    expect(form().held).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(form().held).toBe(true));
    await act(async () => answer(json({ error: 'No' }, 500)));
    await waitFor(() => expect(form().held).toBe(false));
  });

  it('a new script with later changes goes on as the script that was made: the next save makes no second one', async () => {
    answers['POST /scripts'] = () => json({ ...stored, id: 's7' }, 201);
    answers['PUT /scripts/s7'] = () => json({ ...stored, id: 's7' });
    render(<ScriptEditPage />);
    await act(() => form().onSubmit({ name: 'Cleanup' }));
    act(() => form().onSavedWithMore());
    expect(form().scriptId).toBe('s7');
    expect(form().isNew).toBe(false);
    expect(window.location.pathname).toBe('/scripts/s7');
    expect(navigateTo).not.toHaveBeenCalled();
    await act(() => form().onSubmit({ name: 'Cleanup 2' }));
    expect(calls('POST /scripts')).toHaveLength(1);
    expect(calls('PUT /scripts/s7')).toHaveLength(1);
    // The stored script is not read over what was typed.
    expect(calls('GET /scripts/s7')).toHaveLength(0);
    window.history.replaceState(null, '', '/');
  });
});

describe('the categories the form offers', () => {
  it('are those of the other scripts too', async () => {
    await show();
    await waitFor(() => expect(form().categories).toEqual(['Maintenance', 'Printers']));
    expect(form().categoriesUnread).toBeUndefined();
  });

  it('can be asked for again when they could not be read', async () => {
    const works = answers['GET /scripts?limit=100&page=1&includeContent=false']!;
    answers['GET /scripts?limit=100&page=1&includeContent=false'] = () => json({}, 500);
    await show();
    await waitFor(() => expect(form().categoriesUnread).toBeTypeOf('function'));
    answers['GET /scripts?limit=100&page=1&includeContent=false'] = works;
    await act(async () => { await form().categoriesUnread!(); });
    expect(form().categories).toEqual(['Maintenance', 'Printers']);
    expect(form().categoriesUnread).toBeUndefined();
  });
});

describe('whose script it is', () => {
  it('names the organization in the heading and links to it', async () => {
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme' }] } as never);
    await show();
    expect(await screen.findByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/o1');
  });

  it('gives a user of one organization the name without a link they could not open', async () => {
    claims.current = { scope: 'organization' };
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme' }] } as never);
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Acme');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('gives a person without the right to read organizations the name without a link', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [grant('read')] } } as never);
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme' }] } as never);
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Acme');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('a script of all organizations links to none', async () => {
    answers['GET /scripts/s1'] = () => json({ ...stored, orgId: null });
    await show();
    expect(screen.getByTestId('scope-badge').closest('a')).toBeNull();
  });
});

describe('a script without a category', () => {
  it('gets none from a save in which nobody chose one', async () => {
    answers['GET /scripts/s1'] = () => json({ ...stored, category: null });
    answers['PUT /scripts/s1'] = () => json({ ...stored, name: 'Cleanup 2' });
    await show();
    await act(() => form().onSubmit({ name: 'Cleanup 2', category: '' }));
    expect(JSON.parse(calls('PUT /scripts/s1')[0]![1].body)).toEqual({ name: 'Cleanup 2' });
  });
});

describe('the owner that the picker says', () => {
  const noOwner = () => json({ error: 'orgId is required to scope a script to a specific organization' }, 400);
  const sent = () => JSON.parse(calls('PUT /scripts/s1')[0]![1].body);

  it.each([
    ['of one organization', {}],
    ['of all organizations', { orgId: null }],
  ])('a script %s that is set to an organization without one being chosen: not "saved", and the reason is said', async (_name, over) => {
    answers['GET /scripts/s1'] = () => json({ ...stored, ...over });
    answers['PUT /scripts/s1'] = noOwner;
    await show();
    await act(async () => { await expect(form().onSubmit({ name: 'Cleanup', availability: 'org', orgId: '' })).rejects.toBeTruthy(); });
    expect(sent()).toEqual({ name: 'Cleanup', availability: 'org', orgId: null });
    expect(form().ownerError).toBe('The script was not saved. Choose an organization under “Available to”.');
    expect(form().saveError).toBeUndefined();
    expect(showToastMock.mock.calls.map(([toast]) => toast.type)).toEqual(['error']);
  });

  it.each([
    ['another organization', { availability: 'org', orgId: 'o2' }, { availability: 'org', orgId: 'o2' }],
    ['all organizations', { availability: 'partner', orgId: 'o1' }, { availability: 'partner', orgId: null }],
  ])('a script that is given to %s is sent with that owner', async (_name, chosen, owner) => {
    answers['PUT /scripts/s1'] = () => json(stored);
    await show();
    await act(() => form().onSubmit({ name: 'Cleanup', ...chosen }));
    expect(sent()).toEqual({ name: 'Cleanup', ...owner });
  });

  it('a new script for an organization, with none chosen here nor in the header, says what is missing', async () => {
    answers['POST /scripts'] = () => json({ error: 'orgId is required when partner has multiple organizations' }, 400);
    render(<ScriptEditPage />);
    await screen.findByTestId('form');
    await act(async () => { await expect(form().onSubmit({ name: 'Cleanup', availability: 'org' })).rejects.toBeTruthy(); });
    expect(form().ownerError).toBe('The script was not saved. Choose an organization under “Available to”.');
    expect(form().saveError).toBeUndefined();
  });

  it('another reason for a refusal is not taken for a missing organization', async () => {
    answers['PUT /scripts/s1'] = () => json({ error: 'This script is used by a policy' }, 409);
    await show();
    await act(async () => { await expect(form().onSubmit({ name: 'Cleanup', availability: 'org', orgId: '' })).rejects.toBeTruthy(); });
    expect(form().saveError).toBe('This script is used by a policy');
    expect(form().ownerError).toBeUndefined();
  });

  it('an owner that is as it was is not sent', async () => {
    answers['PUT /scripts/s1'] = () => json(stored);
    await show();
    await act(() => form().onSubmit({ name: 'Cleanup', availability: 'org', orgId: 'o1' }));
    expect(sent()).toEqual({ name: 'Cleanup' });
  });
});
