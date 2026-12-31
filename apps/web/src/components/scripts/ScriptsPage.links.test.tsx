import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useHashState } from '../../lib/useHashState';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { parseListHash } from '../shared/list/useListHashState';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./ScriptExecutionModal', () => ({ default: ({ script, onClose, onExecute, onTouchedChange }: { onTouchedChange?(touched: boolean): void; script: { id: string; name: string }; onClose(): void; onExecute(id: string, devices: string[], parameters: object, runAs: string): Promise<unknown> }) => (
  <div data-testid="run-dialog">{script.name}<button type="button" data-testid="run-dialog-touch" onClick={() => onTouchedChange?.(true)} /><button type="button" data-testid="run-dialog-start" onClick={() => void onExecute(script.id, ['d1'], {}, 'system')} /><button type="button" data-testid="run-dialog-close" onClick={onClose} /></div>
) }));

const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast: toast }));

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
const follow = (hash: string) => act(() => {
  open(hash);
  window.dispatchEvent(new HashChangeEvent('hashchange', { newURL: window.location.href }));
});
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
    follow('#origin=system&os=windows');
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

// Chromium calls the listeners on window in the order they were added, capture or not, and React draws between two of them.
describe('a followed library link does not depend on the order of the listeners', () => {
  const { addEventListener, removeEventListener } = window;
  beforeEach(() => {
    const wrapped = new Map<unknown, EventListener>();
    window.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean) => {
      if (type !== 'hashchange') return addEventListener.call(window, type, fn, opts);
      const own: EventListener = (event) => flushSync(() => fn(event));
      wrapped.set(fn, own);
      return addEventListener.call(window, type, own);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, fn: EventListener, opts?: EventListenerOptions | boolean) =>
      type === 'hashchange' ? removeEventListener.call(window, type, wrapped.get(fn) ?? fn) : removeEventListener.call(window, type, fn, opts)) as typeof window.removeEventListener;
  });
  afterEach(() => {
    cleanup(); // while the listeners can still be taken off
    Object.assign(window, { addEventListener, removeEventListener });
  });

  function Panel() {
    useHashState('', (hash) => hash);
    return null;
  }

  it.each([
    ['the page first', false],
    ['the shared hash listener first', true],
  ])('%s', async (_name, panel) => {
    signIn();
    if (panel) render(<Panel />);
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    follow('#origin=system&os=windows');
    expect(library()).toBeInTheDocument();
    expect(screen.getByTestId('script-table-row-two')).toBeInTheDocument();
    expect(screen.queryByTestId('script-table-row-one')).toBeNull();
    expect(parseListHash(window.location.hash)).toMatchObject({ filter: { conditions: [{ field: 'osTypes', value: 'windows' }] } });
    expect(window.location.hash).not.toContain('origin');
  });
});

describe('the library link and what is open', () => {
  it('followed while the library is open, it does not open it again after it is closed', async () => {
    signIn();
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByTestId('script-open-library'));
    follow('#origin=system');
    expect(library()).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scripts-library-close'));
    expect(library()).toBeNull();
  });

  it.each([
    ['bulkDelete', 'script-bulk-delete-dialog'],
    ['changeCategory', 'script-bulk-category-dialog'],
  ])('waits for an open %s question', async (action, dialog) => {
    const user = userEvent.setup();
    signIn();
    render(<ScriptsPage />);
    await user.click(within(await screen.findByTestId('script-table')).getByTestId('script-table-select-one'));
    await user.click(screen.getByTestId(`script-bulk-action-${action}`));
    expect(await screen.findByTestId(dialog)).toBeInTheDocument();
    follow('#origin=system');
    expect(library()).toBeNull();
    expect(screen.getByTestId(dialog)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId(dialog)).toBeNull();
    expect(library()).toBeInTheDocument();
  });

  it('waits for an open dialog, and opens when that one closes', async () => {
    const user = userEvent.setup();
    signIn();
    render(<ScriptsPage />);
    await user.click(within(await screen.findByTestId('script-table')).getByTestId('script-inline-run-one'));
    expect(await screen.findByTestId('run-dialog')).toBeInTheDocument();
    follow('#origin=system');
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

describe('a person who may not write scripts', () => {
  const readOnly = () => useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'read' }], canManagePartnerWide: true } } as never);
  beforeEach(() => {
    answers['/scripts/system-library'] = () => json({ data: [script('built-in', { name: 'Built-in cleanup' })] });
    signIn();
  });

  it('has neither of the two buttons that open the library', async () => {
    readOnly();
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    expect(screen.queryByRole('button', { name: 'Import from Library' })).toBeNull();
    expect(screen.queryByTestId('script-open-library')).toBeNull();
  });

  it('can look at the built-in scripts through an old link, without anything about importing', async () => {
    readOnly();
    open('#origin=system');
    render(<ScriptsPage />);
    const dialog = within(await screen.findByTestId('scripts-library-dialog'));
    expect(await dialog.findByText('Built-in cleanup')).toBeInTheDocument();
    expect(dialog.queryByTestId('scripts-library-import-built-in')).toBeNull();
    expect(dialog.queryByTestId('scripts-library-target')).toBeNull();
    expect(dialog.queryByText(/import/i)).toBeNull();
  });

  it('with the permission both buttons and Import are there', async () => {
    render(<ScriptsPage />);
    expect(await screen.findByRole('button', { name: 'Import from Library' })).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('script-open-library'));
    expect(await screen.findByTestId('scripts-library-import-built-in')).toBeInTheDocument();
    expect(screen.getByTestId('scripts-library-target')).toBeInTheDocument();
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

  it('Run, then a search: a late answer opens nothing', async () => {
    const user = userEvent.setup();
    let answerA!: (r: Response) => void;
    answers['/scripts/one'] = () => new Promise((resolve) => { answerA = resolve; });
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-inline-run-one'));
    fireEvent.change(screen.getByTestId('script-search'), { target: { value: 'two' } });
    await waitFor(() => expect(screen.queryByTestId('script-table-row-one')).toBeNull());
    await act(async () => answerA(json(script('one'))));
    expect(screen.queryByTestId('run-dialog')).toBeNull();
  });

  it('the delete question goes when the list changes under it', async () => {
    const user = userEvent.setup();
    render(<ScriptsPage />);
    const table = within(await screen.findByTestId('script-table'));
    await user.click(table.getByTestId('script-menu-one'));
    await user.click(await screen.findByTestId('script-action-delete-one'));
    expect(await screen.findByTestId('script-delete-dialog')).toBeInTheDocument();
    follow('#os=windows');
    await waitFor(() => expect(screen.queryByTestId('script-delete-dialog')).toBeNull());
  });
});

describe('the dialogs of the page in the address', () => {
  // The list writes its page size too.
  const hash = () => window.location.hash.replace(/&?size=50/, '').replace(/^#&/, '#').replace(/^#$/, '');

  it('Export and Import write themselves into it, beside the list, and go with a close', async () => {
    open('#sort=name.asc');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    fireEvent.click(screen.getByTestId('bundle-export-open'));
    expect(hash()).toBe('#sort=name.asc&open=export');
    fireEvent.click(screen.getByTestId('bundle-export-close'));
    expect(hash()).toBe('#sort=name.asc');
    fireEvent.click(screen.getByTestId('bundle-import-open'));
    expect(hash()).toBe('#sort=name.asc&open=import');
  });

  it.each([
    ['export', 'bundle-export-close'],
    ['import', 'bundle-import-close'],
    ['library', 'scripts-library-dialog'],
  ])('#open=%s opens it, and leaves the filters of the link', async (name, testId) => {
    signIn();
    open(`#open=${name}&os=windows`);
    render(<ScriptsPage />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(await screen.findByTestId('script-table-row-two')).toBeInTheDocument();
    expect(screen.queryByTestId('script-table-row-one')).toBeNull();
    expect(hash()).toContain(`open=${name}`);
  });

  it('#run=<id> opens the run dialog of that script', async () => {
    answers['/scripts/two'] = () => json(script('two'));
    open('#run=two');
    render(<ScriptsPage />);
    expect(await screen.findByTestId('run-dialog')).toHaveTextContent('Script two');
    expect(hash()).toBe('#run=two');
    fireEvent.click(screen.getByTestId('run-dialog-close'));
    expect(hash()).toBe('');
  });

  it('a script that is not in the list opens nothing, and the address lets go of it', async () => {
    open('#run=gone');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    await waitFor(() => expect(hash()).toBe(''));
    expect(screen.queryByTestId('run-dialog')).toBeNull();
  });

  it('opens nothing for a person who may only read', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'read' }] } } as never);
    open('#open=import');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    expect(screen.queryByTestId('bundle-import-close')).toBeNull();
    // It says why, and the address does not keep a dialog that is not there.
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'You do not have the permission that this link needs.' });
    expect(hash()).toBe('');
    toast.mockClear();
    follow('#run=one');
    expect(screen.queryByTestId('run-dialog')).toBeNull();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'You do not have the permission that this link needs.' }));
    expect(hash()).toBe('');
  });

  it.each([['#run=two', 'run-dialog'], ['#open=export', 'bundle-export-close']])('Back from %s closes its dialog', async (link, testId) => {
    answers['/scripts/two'] = () => json(script('two'));
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    follow(link);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    follow('');
    expect(screen.queryByTestId(testId)).toBeNull();
  });

  it('a link to the run dialog that is open already does not open it again after it was closed', async () => {
    answers['/scripts/two'] = () => json(script('two'));
    open('#run=two');
    render(<ScriptsPage />);
    await screen.findByTestId('run-dialog');
    follow('#run=two');
    await act(async () => { fireEvent.click(screen.getByTestId('run-dialog-close')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByTestId('run-dialog')).toBeNull();
  });

  describe('with script one in the open run dialog', () => {
    beforeEach(async () => {
      answers['/scripts/one'] = () => json(script('one'));
      answers['/scripts/two'] = () => json(script('two'));
      open('#run=one');
      render(<ScriptsPage />);
      await screen.findByTestId('run-dialog');
    });
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    it('a link to another script shows that one, and only that one', async () => {
      follow('#run=two');
      await waitFor(() => expect(screen.getByTestId('run-dialog')).toHaveTextContent('Script two'));
      expect(hash()).toBe('#run=two');
      fireEvent.click(screen.getByTestId('run-dialog-close'));
      await settle();
      expect(screen.queryByTestId('run-dialog')).toBeNull();
      expect(hash()).toBe('');
    });

    it('keeps it, and its address, when something was chosen or typed there', async () => {
      fireEvent.click(screen.getByTestId('run-dialog-touch'));
      follow('#run=two');
      await settle();
      expect(screen.getByTestId('run-dialog')).toHaveTextContent('Script one');
      expect(hash()).toBe('#run=one');
      fireEvent.click(screen.getByTestId('run-dialog-close'));
      await settle();
      expect(screen.queryByTestId('run-dialog')).toBeNull();
    });

    it.each(['', '#run=two', '#open=library'])('stays while its run is sent, and the address with it (address changed to "%s")', async (to) => {
      let answer!: (r: Response) => void;
      answers['/scripts/one/execute'] = () => new Promise((resolve) => { answer = resolve; });
      fireEvent.click(screen.getByTestId('run-dialog-start'));
      await waitFor(() => expect(answer).toBeTypeOf('function'));
      follow(to);
      await settle();
      expect(screen.getByTestId('run-dialog')).toHaveTextContent('Script one');
      expect(hash()).toBe('#run=one');
      // Refused: the dialog has the reasons, and Back closes it now that it was answered.
      await act(async () => answer(json({ requestId: 'r', status: 'rejected', targets: [{ requestedDeviceId: 'd1', admission: 'blocked' }] })));
      await settle();
      expect(screen.getByTestId('run-dialog')).toHaveTextContent('Script one');
      follow('');
      expect(screen.queryByTestId('run-dialog')).toBeNull();
    });
  });

  it('the import dialog stays while its import is sent, and shows the result', async () => {
    let answer!: (r: Response) => void;
    answers['/scripts/bundle/preview'] = () => json({ entries: [{ index: 0, name: 'A', status: 'new' }] });
    answers['/scripts/bundle/import'] = () => new Promise((resolve) => { answer = resolve; });
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    follow('#open=import');
    const file = new File(['echo hi'], 'A.sh', { type: 'text/plain' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('echo hi') });
    fireEvent.change(await screen.findByTestId('bundle-import-file-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId('bundle-import-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('bundle-import-submit'));
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    follow('');
    expect(screen.getByTestId('bundle-import-submit')).toBeInTheDocument();
    expect(hash()).toBe('#open=import');
    await act(async () => answer(json({ imported: 0, skipped: 0, renamed: 0, versioned: 0, errors: [{ index: 0, name: 'A', error: 'x' }], scripts: [] })));
    expect(await screen.findByTestId('bundle-import-outcome')).toBeInTheDocument();
    follow('');
    expect(screen.queryByTestId('bundle-import-outcome')).toBeNull();
  });

  it('after a run the address lets go of the dialog, so that Back does not offer the run again', async () => {
    answers['/scripts/two'] = () => json(script('two'));
    answers['/scripts/two/execute'] = () => json({ requestId: 'r', status: 'queued', targets: [{ requestedDeviceId: 'd1', admission: 'admitted', executionId: 'e1' }] });
    open('#run=two');
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByTestId('run-dialog-start'));
    await waitFor(() => expect(hash()).not.toContain('run='));
  });
});
