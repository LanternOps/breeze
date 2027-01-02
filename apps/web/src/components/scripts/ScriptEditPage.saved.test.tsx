/** The question about unsaved edits and a save that ends meanwhile, with the form as it is. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { confirmLeave } from '@/lib/unsavedWork';
import { useAuthStore } from '../../stores/auth';
import ScriptEditPage from './ScriptEditPage';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('@/lib/authScope', async (orig) => ({ ...(await orig<object>()), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner' } }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@monaco-editor/react', () => ({ default: () => null, loader: { config: vi.fn() } }));
vi.mock('./ScriptTestRunner', () => ({
  default: ({ onSaveChanges }: { onSaveChanges: () => Promise<boolean> }) => <button type="button" onClick={() => void onSaveChanges()}>Test run</button>,
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const stored = { id: 's1', name: 'Cleanup', language: 'bash', category: 'Custom', osTypes: ['linux'], content: 'echo hi', orgId: 'o1', partnerId: 'p1', isSystem: false };
const question = () => screen.queryByTestId('settings-discard-dialog');
const edit = (text: string) => fireEvent.change(document.querySelector('input[name="name"]')!, { target: { value: text } });
const follow = (name: string) => fireEvent.click(screen.getByRole('link', { name }));
let answer: (r: Response) => void;
const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT').length;
const press = async (button: string) => {
  fireEvent.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(puts()).toBe(1));
};

beforeEach(() => {
  window.history.replaceState(null, '', '/scripts/s1');
  vi.mocked(navigateTo).mockReset().mockResolvedValue('soft');
  vi.spyOn(window, 'confirm').mockReset().mockReturnValue(false);
  fetchWithAuth.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return new Promise<Response>((resolve) => { answer = resolve; });
    return Promise.resolve(url === '/scripts/s1' ? json(stored) : json({ data: [] }, url.startsWith('/scripts/s1/') ? 404 : 200));
  });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
});
const show = async () => {
  render(<ScriptEditPage scriptId="s1" />);
  await waitFor(() => expect(document.querySelector('input[name="name"]')).toHaveValue('Cleanup'));
};

describe('a save that ends while the question is open', () => {
  it.each(['Save Changes', 'Test run'])('%s: nothing is left to ask, and the link that was clicked is followed', async (button) => {
    await show();
    edit('Cleanup 2');
    await press(button);
    follow('Execution History');
    expect(question()).toBeInTheDocument();
    await act(async () => answer(json(stored)));
    await waitFor(() => expect(question()).toBeNull());
    expect(vi.mocked(navigateTo).mock.calls.map(([to]) => to)).toEqual(['/scripts/s1/executions']);
  });

  it.each(['Save Changes', 'Test run'])('%s: edits typed after it began are still asked about', async (button) => {
    await show();
    edit('Cleanup 2');
    await press(button);
    edit('Cleanup 3');
    follow('Execution History');
    await act(async () => answer(json(stored)));
    expect(question()).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(vi.mocked(navigateTo).mock.calls.map(([to]) => to)).toEqual(['/scripts/s1/executions']));
  });

  it('a save that failed leaves the question, and the edits', async () => {
    await show();
    edit('Cleanup 2');
    await press('Save Changes');
    follow('Execution History');
    await act(async () => answer(json({ error: 'No' }, 400)));
    expect(question()).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(document.querySelector('input[name="name"]')).toHaveValue('Cleanup 2');
  });

  it('a save that ends after Discard does not turn the person round to the list', async () => {
    vi.mocked(navigateTo).mockReturnValue(new Promise(() => {}));
    await show();
    edit('Cleanup 2');
    await press('Save Changes');
    follow('Execution History');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await act(async () => answer(json(stored)));
    expect(vi.mocked(navigateTo).mock.calls.map(([to]) => to)).toEqual(['/scripts/s1/executions']);
  });

  it('without a question the person stays, with what they saved and nothing left to ask about', async () => {
    await show();
    edit('Cleanup 2');
    await press('Save Changes');
    await act(async () => answer(json(stored)));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(document.querySelector('input[name="name"]')).toHaveValue('Cleanup 2');
    expect(confirmLeave()).toBe(true);
    expect(window.confirm).not.toHaveBeenCalled();
  });
});

describe('a confirmed departure that does not happen', () => {
  const guarded = () => { vi.mocked(window.confirm).mockClear(); return !confirmLeave(); };
  const leave = async () => {
    await show();
    edit('Cleanup 2');
    expect(guarded()).toBe(true);
    follow('Execution History');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  };

  it('the person chose to stay for other work on the page: the edits are guarded again at once', async () => {
    vi.mocked(navigateTo).mockResolvedValue('stayed');
    await leave();
    await waitFor(() => expect(guarded()).toBe(true));
    // The links are guarded by an effect of their own, which can come a moment later.
    await waitFor(() => { follow('Scripts'); expect(question()).toBeInTheDocument(); });
    expect(document.querySelector('input[name="name"]')).toHaveValue('Cleanup 2');
  });

  it('the next page was stopped while it loaded: guarded again after a moment, and not a second question while the browser still leaves', async () => {
    let end: (mode: 'hard') => void = () => {};
    vi.mocked(navigateTo).mockReturnValue(new Promise((resolve) => { end = resolve; }));
    await leave();
    expect(guarded()).toBe(false);
    await act(async () => end('hard'));
    expect(guarded()).toBe(false);
    await waitFor(() => expect(guarded()).toBe(true), { timeout: 3000 });
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });
});
