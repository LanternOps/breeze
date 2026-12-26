import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { parseListHash } from '../shared/list/useListHashState';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./ScriptExecutionModal', () => ({ default: ({ script, onClose }: { script: { name: string }; onClose(): void }) => (
  <div data-testid="run-dialog">{script.name}<button type="button" data-testid="run-dialog-close" onClick={onClose} /></div>
) }));

import ScriptsPage from './ScriptsPage';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const script = (id: string, over = {}) => ({
  id, name: `Script ${id}`, language: 'bash', category: 'maintenance', osTypes: ['linux'], origin: 'human',
  createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z', orgId: ORG_A, partnerId: 'p1', lastRunAt: null, ...over,
});
let answers: Record<string, () => Promise<Response> | Response>;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const token = (claims: object) => `x.${btoa(JSON.stringify(claims))}.x`;
const signIn = () => useAuthStore.setState({ tokens: { accessToken: token({ scope: 'partner', partnerId: 'p1' }) } } as never);
const open = (hash: string) => window.history.replaceState(null, '', `/scripts${hash}`);
const library = () => screen.queryByTestId('scripts-library-dialog');

beforeEach(() => {
  open('');
  window.localStorage.clear();
  answers = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (answers[url]) return answers[url]!();
    return json({ data: url.startsWith('/scripts?') ? [script('one'), script('two', { osTypes: ['windows'], orgId: ORG_B })] : [] });
  });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true }, tokens: null } as never);
  useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false, organizations: [], organizationsLoaded: false, error: null } as never);
});

describe('an old link to the built-in scripts', () => {
  it('opens the library and leaves no filter behind', async () => {
    signIn();
    open('#origin=system');
    render(<ScriptsPage />);
    expect(await screen.findByTestId('scripts-library-dialog')).toBeInTheDocument();
    expect(await screen.findByTestId('script-table-row-one')).toBeInTheDocument();
    expect(screen.getByTestId('script-table-row-two')).toBeInTheDocument();
    expect(window.location.hash).not.toMatch(/origin|filters/);
  });

  it('keeps the other filters of the link, and works on the open page', async () => {
    signIn();
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    act(() => {
      open('#origin=system&os=windows');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(library()).toBeInTheDocument();
    expect(screen.getByTestId('script-table-row-two')).toBeInTheDocument();
    expect(screen.queryByTestId('script-table-row-one')).toBeNull();
    fireEvent.click(screen.getByTestId('scripts-library-close'));
    expect(library()).toBeNull();
  });

  it('waits until it is known who asks and for which organization, so the import target is theirs', async () => {
    useOrgStore.setState({ currentOrgId: null } as never);
    open('#origin=system');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    expect(library()).toBeNull();
    act(() => signIn());
    expect(library()).toBeNull();
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Alpha' }], organizationsLoaded: true } as never));
    expect(library()).toBeInTheDocument();
    expect(screen.getByTestId('scripts-library-target')).toHaveValue(ORG_A);
  });
});

describe('the library link and what is open', () => {
  it('waits for an open dialog, and opens when that one closes', async () => {
    const user = userEvent.setup();
    signIn();
    render(<ScriptsPage />);
    await user.click(within(await screen.findByTestId('script-table')).getByTestId('script-inline-run-one'));
    expect(await screen.findByTestId('run-dialog')).toBeInTheDocument();
    act(() => {
      open('#origin=system');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(library()).toBeNull();
    expect(screen.getByTestId('run-dialog')).toBeInTheDocument();
    await user.click(screen.getByTestId('run-dialog-close'));
    expect(library()).toBeInTheDocument();
  });

  it('in All organizations it waits for the names, so the only one is the import target', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: false } } as never);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    signIn();
    open('#origin=system');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    expect(library()).toBeNull();
    act(() => useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'Alpha' }], organizationsLoaded: true } as never));
    expect(screen.getByTestId('scripts-library-target')).toHaveValue(ORG_A);
  });
});

describe('the organization', () => {
  it('is named once the real store has the names', async () => {
    signIn();
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    act(() => useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'Alpha' }, { id: ORG_B, name: 'Beta' }], organizationsLoaded: true } as never));
    fireEvent.click(screen.getByTestId('script-filter-add'));
    fireEvent.click(screen.getByTestId('script-filter-field-orgId'));
    expect(within(screen.getByTestId('script-filter-chip-orgId-editor')).getByLabelText('Beta')).toBeInTheDocument();
  });

  it('a switch keeps the filter without the organization, and lets go with the page', async () => {
    open('#os=windows');
    const { unmount } = render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-two');
    expect(parseListHash(orgSwitchKeptHash()!).filter?.conditions).toEqual([{ field: 'osTypes', operator: 'equals', value: 'windows' }]);
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });
});

describe('an action goes to the row that was pressed', () => {
  it('Run on A, then on B: a late answer for A does not take the dialog', async () => {
    const user = userEvent.setup();
    let answerA!: (r: Response) => void;
    answers['/scripts/one'] = () => new Promise((resolve) => { answerA = resolve; });
    answers['/scripts/two'] = () => json(script('two'));
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-inline-run-one'));
    await user.click(table.getByTestId('script-inline-run-two'));
    expect(await screen.findByTestId('run-dialog')).toHaveTextContent('Script two');
    await act(async () => answerA(json(script('one'))));
    expect(screen.getByTestId('run-dialog')).toHaveTextContent('Script two');
  });

  it('Run on A, then Delete on B: a late answer for A does not take the place of the question', async () => {
    const user = userEvent.setup();
    let answerA!: (r: Response) => void;
    answers['/scripts/one'] = () => new Promise((resolve) => { answerA = resolve; });
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-inline-run-one'));
    await user.click(table.getByTestId('script-menu-two'));
    await user.click(await screen.findByTestId('script-action-delete-two'));
    await act(async () => answerA(json(script('one'))));
    expect(screen.queryByTestId('run-dialog')).toBeNull();
    expect(screen.getByTestId('script-delete-dialog')).toHaveTextContent('Script two');
  });

  it.each([
    ['the library', () => screen.getByTestId('script-open-library'), 'scripts-library-dialog'],
    ['a bulk question', () => screen.getByTestId('script-bulk-action-bulkDelete'), 'script-bulk-delete-dialog'],
  ])('Run on A, then %s: a late answer for A opens nothing over it', async (_name, control, dialog) => {
    const user = userEvent.setup();
    let answerA!: (r: Response) => void;
    answers['/scripts/one'] = () => new Promise((resolve) => { answerA = resolve; });
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-table-select-two'));
    await user.click(table.getByTestId('script-inline-run-one'));
    await user.click(control());
    expect(await screen.findByTestId(dialog)).toBeInTheDocument();
    await act(async () => answerA(json(script('one'))));
    expect(screen.queryByTestId('run-dialog')).toBeNull();
    expect(screen.getByTestId(dialog)).toBeInTheDocument();
  });

  it('the delete question goes when the list changes under it', async () => {
    const user = userEvent.setup();
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-menu-one'));
    await user.click(await screen.findByTestId('script-action-delete-one'));
    expect(await screen.findByTestId('script-delete-dialog')).toBeInTheDocument();
    act(() => {
      open('#os=windows');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.queryByTestId('script-delete-dialog')).toBeNull());
  });
});
