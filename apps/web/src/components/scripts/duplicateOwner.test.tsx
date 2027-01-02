/** Duplicate where the copy has no owner of its own: the real pages, with the real list. `resolveScriptCloneScope` in the API has the rules. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import ScriptEditPage from './ScriptEditPage';
import ScriptsPage from './ScriptsPage';

const { fetchWithAuth, readAccount, toast, claims, form } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(), readAccount: vi.fn(), toast: vi.fn(),
  claims: { current: {} as object },
  form: { current: null as unknown as { onDirtyChange: (dirty: boolean) => void; onEdit: () => void } },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: toast }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth, fetchAndApplyPreferences: readAccount }));
vi.mock('@/lib/authScope', async (orig) => ({ ...(await orig<object>()), useJwtClaims: () => ({ status: 'resolved', claims: claims.current }) }));
vi.mock('./ScriptForm', () => ({ default: (props: never) => { form.current = props; return <div data-testid="form" />; } }));

const base = { id: 's1', name: 'Cleanup', category: 'Maintenance', language: 'bash', osTypes: ['linux'], content: 'echo hi', createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z' };
const OF_ALL = { ...base, orgId: null, partnerId: 'p1', isSystem: false };
const BUILT_IN = { ...base, orgId: null, partnerId: null, isSystem: true };
const OF_ONE = { ...base, orgId: 'o2', partnerId: 'p1', isSystem: false };
const ONE = { id: 'o1', name: 'Alpha' };
const TWO = { id: 'o2', name: 'Beta' };

let script: typeof OF_ALL | typeof BUILT_IN | typeof OF_ONE;
let clone: () => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const copies = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/scripts/s1/clone').map(([, init]) => (init.body ? JSON.parse(init.body) : null));
const person = (scope: string, wide: boolean) => {
  claims.current = { scope, partnerId: 'p1', orgId: scope === 'organization' ? 'o1' : null };
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: '*' }], canManagePartnerWide: wide } } as never);
};
const orgs = (organizations: object[], more: object = {}) =>
  useOrgStore.setState({ organizations, organizationsLoaded: true, currentOrgId: null, allOrgs: true, error: null, ...more } as never);
const picker = () => screen.queryByTestId<HTMLSelectElement>('script-copy-target');
const confirm = () => screen.getByTestId('script-copy-confirm');

beforeEach(() => {
  window.history.replaceState(null, '', '/scripts');
  window.localStorage.clear();
  vi.mocked(navigateTo).mockReset();
  toast.mockReset();
  readAccount.mockReset().mockResolvedValue(undefined);
  script = OF_ALL;
  clone = () => json({ id: 's9' }, 201);
  person('partner', false);
  orgs([ONE, TWO]);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    if (url === '/scripts/s1/clone') return clone();
    if (url === '/scripts/s1') return json(script);
    return json({ data: url.startsWith('/scripts?') ? [script] : [], versions: [], pagination: { total: 1 } });
  });
});

const fromPage = async () => {
  render(<ScriptEditPage scriptId="s1" />);
  await screen.findByTestId('form');
  fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
};
const fromMenu = async () => {
  render(<ScriptsPage />);
  fireEvent.click(within(await screen.findByTestId('script-table')).getByTestId('script-menu-s1'));
  fireEvent.click(await screen.findByTestId('script-action-duplicate-s1'));
};

describe.each([['the page of a script', fromPage], ['the row menu', fromMenu]])('Duplicate from %s', (_where, duplicate) => {
  it.each([
    ['a script of all organizations, a technician of selected ones', () => OF_ALL, 'partner', false],
    ['a built-in script, a technician of selected organizations', () => BUILT_IN, 'partner', false],
    ['a built-in script, a partner admin', () => BUILT_IN, 'partner', true],
    ['a script of all organizations, the system', () => OF_ALL, 'system', false],
  ])('%s: asks for the organization before anything is sent', async (_who, of, scope, wide) => {
    script = of();
    person(scope, wide);
    await duplicate();
    await waitFor(() => expect(picker()).toBeInTheDocument());
    expect(picker()).toHaveValue('');
    expect([...picker()!.options].map((o) => o.text)).toEqual(['Choose an organization', 'Alpha', 'Beta']);
    expect(confirm()).toBeDisabled();
    expect(copies()).toEqual([]);
    fireEvent.change(picker()!, { target: { value: 'o2' } });
    fireEvent.click(confirm());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(copies()).toEqual([{ orgId: 'o2' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['a script of all organizations, a partner admin', () => OF_ALL, 'partner', true],
    ['a script of one organization, a technician of selected ones', () => OF_ONE, 'partner', false],
    ['a script of all organizations, an organization admin', () => OF_ALL, 'organization', false],
    ['a built-in script, an organization admin', () => BUILT_IN, 'organization', false],
  ])('%s: the copy has its owner, and nothing is asked', async (_who, of, scope, wide) => {
    script = of();
    person(scope, wide);
    await duplicate();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(copies()).toEqual([null]);
  });

  it('the only organization is taken without a question', async () => {
    orgs([TWO]);
    await duplicate();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(copies()).toEqual([{ orgId: 'o2' }]);
    expect(picker()).toBeNull();
  });

  it('the organization of the header is chosen already, as in the library', async () => {
    orgs([ONE, TWO], { currentOrgId: 'o1', allOrgs: false });
    await duplicate();
    await waitFor(() => expect(picker()).toHaveValue('o1'));
    fireEvent.click(confirm());
    await waitFor(() => expect(copies()).toEqual([{ orgId: 'o1' }]));
  });

  it('a copy that is refused leaves the question open, to choose another one; Cancel closes it', async () => {
    clone = () => json({ error: 'Access to this organization denied' }, 403);
    await duplicate();
    await waitFor(() => expect(picker()).toBeInTheDocument());
    fireEvent.change(picker()!, { target: { value: 'o1' } });
    fireEvent.click(confirm());
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(picker()).toHaveValue('o1');
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('while the copy is made, a second click makes none, and the question stays', async () => {
    let answer: (r: Response) => void = () => {};
    clone = () => new Promise<Response>((resolve) => { answer = resolve; });
    await duplicate();
    await waitFor(() => expect(picker()).toBeInTheDocument());
    fireEvent.change(picker()!, { target: { value: 'o1' } });
    act(() => { confirm().click(); confirm().click(); });
    await waitFor(() => expect(copies()).toHaveLength(1));
    expect(confirm()).toBeDisabled();
    expect(picker()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => answer(json({ id: 's9' }, 201)));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(copies()).toHaveLength(1);
  });

  it('organizations that could not be read: says so, and Retry reads them', async () => {
    const fetchOrganizations = vi.fn(async () => orgs([ONE, TWO]));
    orgs([], { organizationsLoaded: false, error: 'No', fetchOrganizations });
    await duplicate();
    fireEvent.click(within(await screen.findByTestId('script-copy-target-failed')).getByRole('button'));
    await waitFor(() => expect([...picker()!.options]).toHaveLength(3));
  });
});

describe('the list and a right for all organizations given after sign-in', () => {
  it('reads the account once, whatever the number of such scripts: then the copy stays one for all, and the row takes a tick', async () => {
    readAccount.mockImplementation(async () => person('partner', true));
    const normal = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.startsWith('/scripts?')
      ? json({ data: [script, { ...script, id: 's2', name: 'Other' }], pagination: { total: 2 } }) : normal(url, init)));
    await fromMenu();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts/s9'));
    expect(copies()).toEqual([null]);
    expect(readAccount).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId('script-table')).getByTestId('script-table-select-s1')).toBeEnabled();
  });

  it('is not read for a list without such a script', async () => {
    script = OF_ONE;
    await fromMenu();
    await waitFor(() => expect(copies()).toEqual([null]));
    expect(readAccount).not.toHaveBeenCalled();
  });
});

describe('the question for the organization', () => {
  it('the system is asked with one organization on the list too: that list can be of one partner only', async () => {
    person('system', false);
    orgs([TWO]);
    await fromMenu();
    await waitFor(() => expect(picker()).toHaveValue('o2'));
    expect(copies()).toEqual([]);
  });

  it('by keyboard: has a name, takes the focus to the choice, and Escape gives it back', async () => {
    const user = userEvent.setup();
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('form');
    const button = screen.getByRole('button', { name: 'Duplicate' });
    button.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate script' });
    expect(dialog).toHaveAccessibleDescription(/belongs to one organization/);
    await waitFor(() => expect(screen.getByLabelText('Copy into')).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('comes after the one about unsaved changes, and what is changed meanwhile is still asked about', async () => {
    render(<ScriptEditPage scriptId="s1" />);
    await screen.findByTestId('form');
    act(() => form.current.onDirtyChange(true));
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(picker()).toBeNull();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(picker()).toBeInTheDocument());
    // The assistant goes on writing behind the question.
    act(() => form.current.onEdit());
    fireEvent.change(picker()!, { target: { value: 'o1' } });
    fireEvent.click(confirm());
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(picker()).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('a link to a window of the list does not open it over the question', async () => {
    await fromMenu();
    await waitFor(() => expect(picker()).toBeInTheDocument());
    act(() => { window.location.hash = '#open=export'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(picker()).toBeInTheDocument();
  });
});
