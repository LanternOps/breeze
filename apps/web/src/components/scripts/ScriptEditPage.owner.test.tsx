/** A save that the server refuses for want of an organization: said at the picker, with the page's real form. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import ScriptEditPage from './ScriptEditPage';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('@/lib/authScope', async (orig) => ({
  ...(await orig<object>()), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } }),
}));
vi.mock('@/lib/monacoLoader', () => ({ configureMonacoLoader: async () => undefined }));
vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea data-testid="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const TEXT = 'The script was not saved. Choose an organization under “Available to”.';
const stored = { id: 's1', name: 'Cleanup', language: 'bash', osTypes: ['linux'], content: 'echo hi', orgId: 'o1', partnerId: 'p1', isSystem: false };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The answer to the save, given by the test. */
let answer: ((response: Response) => void) | undefined;
const refuse = async (error = 'orgId is required to scope a script to a specific organization') => {
  await waitFor(() => expect(answer).toBeDefined());
  await act(async () => { answer!(json({ error }, 400)); });
  answer = undefined;
};

beforeEach(() => {
  answer = undefined;
  useScriptAiStore.setState({ panelOpen: false });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
  useOrgStore.setState({ organizations: [{ id: 'o1', name: 'One' }, { id: 'o2', name: 'Two' }], currentOrgId: null } as never);
  fetchWithAuth.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return new Promise<Response>((resolve) => { answer = resolve; });
    return Promise.resolve(json(url === '/scripts/s1' ? stored : { data: [], versions: [], pagination: { total: 0 } }));
  });
});

const picker = () => screen.getByRole('combobox', { name: 'Organization' });
const save = (name = 'Save Changes') => screen.getByRole('button', { name });
const atSave = () => screen.queryByTestId('script-save-error');

describe('the owner of a script that the server refuses', () => {
  it('an open script: the picker takes the focus and says what is missing, and nothing stands beside Save', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('editor');
    expect(picker()).not.toHaveAttribute('aria-invalid');
    await user.selectOptions(picker(), '');
    await user.click(save());
    await refuse();
    await waitFor(() => expect(picker()).toHaveFocus());
    expect(picker()).toBeInvalid();
    expect(picker()).toHaveAccessibleDescription(TEXT);
    expect(screen.getAllByText(TEXT)).toHaveLength(1);
    expect(atSave()).toBeNull();

    // The same answer once more is as much news as the first.
    await user.click(save());
    await refuse();
    await waitFor(() => expect(picker()).toHaveFocus());

    // An organization is chosen: that was the answer.
    await user.selectOptions(picker(), 'o2');
    expect(picker()).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it('a new script says it the same way', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage />);
    fireEvent.change(await screen.findByTestId('editor'), { target: { value: 'echo 1' } });
    await user.type(screen.getByLabelText('Script name'), 'New');
    await user.click(screen.getByLabelText('A specific organization'));
    await user.click(save('Create Script'));
    await refuse('orgId is required when partner has multiple organizations');
    await waitFor(() => expect(picker()).toHaveFocus());
    expect(picker()).toHaveAccessibleDescription(TEXT);
  });

  it('a late answer does not take the focus from a field the person went on to', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('editor');
    await user.selectOptions(picker(), '');
    await user.click(save());
    await user.click(screen.getByLabelText('Script name'));
    await refuse();
    expect(within(picker().parentElement!).getByRole('alert')).toHaveTextContent(TEXT);
    expect(screen.getByLabelText('Script name')).toHaveFocus();
  });

  it('without the picker on the page it is said beside Save', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('editor');
    await user.selectOptions(picker(), '');
    await user.click(save());
    act(() => useOrgStore.setState({ organizations: [{ id: 'o1', name: 'One' }] } as never));
    await refuse();
    expect(atSave()).toHaveTextContent(TEXT);
  });

  it.each([
    ['an organization', (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(picker(), 'o2')],
    ['all of them', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByLabelText('All my organizations'))],
  ])('a late answer does not ask for what was chosen since: %s', async (_what, choose) => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('editor');
    await user.selectOptions(picker(), '');
    await user.click(save());
    await choose(user);
    await refuse();
    expect(screen.queryByText(TEXT)).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Organization' })?.getAttribute('aria-invalid') ?? null).toBeNull();
  });

  it('another refusal stays beside Save', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('editor');
    await user.click(save());
    await refuse('A secret cannot be used here');
    expect(atSave()).toHaveTextContent('A secret cannot be used here');
    expect(picker()).not.toHaveAttribute('aria-invalid');
  });
});
