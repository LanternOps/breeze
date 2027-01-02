/** A script opened by people who may not change it: the page with its real form, and a stand-in for the editor. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { leavingAsks } from '@/__tests__/leavingAsks';
import { navigateTo } from '@/lib/navigation';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import ScriptEditPage from './ScriptEditPage';

const { fetchWithAuth, readAccount, editor, claims } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  readAccount: vi.fn(),
  editor: { options: {} as Record<string, unknown> },
  claims: { current: { status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } } as object },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth, fetchAndApplyPreferences: readAccount }));
vi.mock('@/lib/authScope', async (orig) => ({ ...(await orig<object>()), useJwtClaims: () => claims.current }));
vi.mock('@/lib/monacoLoader', () => ({ configureMonacoLoader: async () => undefined }));
vi.mock('./ScriptAiPanel', () => ({ default: () => <div data-testid="ai-panel" /> }));
vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: Record<string, unknown> }) => {
    editor.options = options;
    // It tells of every change, as the real one does for a text that is set from outside.
    return <textarea data-testid="editor" aria-label={options.ariaLabel as string} value={value} onChange={(e) => onChange(e.target.value)} />;
  },
}));

const stored = {
  id: 's1', name: 'Cleanup', description: 'Empties the temp folder', category: 'Maintenance', language: 'bash', osTypes: ['linux'],
  content: 'rm -r /tmp/old', orgId: 'o1', partnerId: 'p1', isSystem: false, timeoutSeconds: 60, runAs: 'system',
  parameters: [
    { name: 'days', type: 'number', defaultValue: '7', required: false, source: 'runtime' },
    { name: 'token', type: 'string', required: true, source: 'tenantSecret', variableKey: 'vendor_token' },
  ],
  exitCodeSeverityMapping: { 2: 'high' },
};
const grant = (action: string, resource = 'scripts') => ({ resource, action });
const VIEWER = [grant('read'), grant('read', 'devices')];
const TECHNICIAN = [...VIEWER, grant('execute')];
const WRITER = [...TECHNICIAN, grant('write'), grant('read', 'variables')];
const signIn = (permissions: object[] | undefined, more: object = {}) =>
  useAuthStore.setState({ user: { id: 'u1', permissions, canManagePartnerWide: true, ...more } } as never);
const session = (scope: string) => { claims.current = { status: 'resolved', claims: { scope, partnerId: 'p1', orgId: scope === 'organization' ? 'o1' : null } }; };
let script: object;
const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT');

const show = async (scriptId: string | null = 's1') => {
  const view = render(<ScriptEditPage scriptId={scriptId ?? undefined} />);
  await screen.findByTestId('editor');
  return view;
};
const note = () => screen.queryByTestId('settings-read-only');
const save = () => screen.queryByRole('button', { name: /^(Save Changes|Create Script)$/i });
const assistant = () => screen.queryByRole('button', { name: 'Breeze AI' });
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => { document.body.dispatchEvent(event); });
  return event;
};

beforeEach(() => {
  script = stored;
  session('partner');
  useScriptAiStore.setState({ panelOpen: false });
  useOrgStore.setState({ organizations: [{ id: 'o1', name: 'One' }, { id: 'o2', name: 'Two' }], currentOrgId: 'o1' } as never);
  vi.mocked(navigateTo).mockReset();
  readAccount.mockReset().mockResolvedValue(undefined);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => new Response(JSON.stringify(
    url === '/scripts/s1' ? script : { data: [], versions: [], pagination: { total: 0 } },
  )));
});

describe('a script that the person may read but not change', () => {
  it.each([['Viewer', VIEWER], ['Technician', TECHNICIAN]])('%s: shows every value, locked, and says which permission is missing', async (_who, permissions) => {
    signIn(permissions);
    const { container } = await show();
    expect(note()).toHaveTextContent('View only. To make changes here, you need permission to edit scripts.');
    expect(screen.getByLabelText('Script name')).toHaveValue('Cleanup');
    expect(screen.getByLabelText('Description')).toHaveValue('Empties the temp folder');
    expect(screen.getByLabelText('Timeout (seconds)')).toHaveValue(60);
    expect(screen.getByLabelText('Exit code')).toHaveValue('2');
    // The test run has fields of its own.
    const fields = [...container.querySelectorAll<HTMLElement>('form :is(input, select, textarea:not([data-testid="editor"]))')]
      .filter((el) => !el.closest('[data-testid="script-test-runner"]'));
    expect(fields.length).toBeGreaterThan(15);
    for (const field of fields) expect(field, field.outerHTML).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Linux' })).toBeDisabled();
    expect(screen.getByLabelText('Script name').closest('.locked-fields')).not.toBeNull();
  });

  it('the code is locked by the editor itself, so it can be selected and copied, and keeps its line numbers', async () => {
    signIn(VIEWER);
    await show();
    expect(screen.getByTestId('editor')).toHaveValue('rm -r /tmp/old');
    expect(screen.getByTestId('editor')).toBeEnabled();
    expect(editor.options).toMatchObject({
      readOnly: true, domReadOnly: true, lineNumbers: 'on',
      readOnlyMessage: { value: 'View only. To make changes here, you need permission to edit scripts.' },
    });
    // Tab moves on from an editor that cannot be written in: the hint would be wrong.
    expect(screen.getByTestId('editor')).toHaveAccessibleName('Script Content');
    expect(screen.queryByText(/to let Tab move on/)).toBeNull();
  });

  it('nothing that changes the script is offered, and the sections still open and close', async () => {
    signIn(TECHNICIAN);
    useScriptAiStore.setState({ panelOpen: true });
    await show();
    expect(save()).toBeNull();
    expect(assistant()).toBeNull();
    expect(screen.queryByTestId('ai-panel')).toBeNull();
    for (const name of [/Variables/, /Add parameter/i, /Remove/, /Add exit code/i, /Choose a variable/i, 'Cancel']) {
      expect(screen.queryByRole('button', { name }), String(name)).toBeNull();
    }
    expect(screen.queryByTestId('custom-field-help')).toBeNull();
    expect(screen.queryByText(/to save/i)).toBeNull();
    expect(screen.getByText('Available to')).toBeInTheDocument();
    expect(screen.queryByText(/^Change which organizations/)).toBeNull();
    const section = screen.getByRole('button', { name: /^Parameters/ });
    expect(screen.getByLabelText('Type')).toBeInTheDocument();
    fireEvent.click(section);
    expect(screen.getByLabelText('Type').closest('[inert]')).not.toBeNull();
  });

  it('the keys of Save and of the assistant do nothing, and are left to the browser', async () => {
    signIn(VIEWER);
    await show();
    expect(press({ key: 's', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'I', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    fireEvent.submit(document.querySelector('form')!);
    await act(async () => {});
    expect(puts()).toEqual([]);
    expect(useScriptAiStore.getState().panelOpen).toBe(false);
  });

  it('nothing counts as unsaved: Close leaves without a question, and Run stays on', async () => {
    signIn(TECHNICIAN);
    await show();
    fireEvent.change(screen.getByTestId('editor'), { target: { value: 'other' } });
    expect(screen.getByTestId('editor')).toHaveValue('rm -r /tmp/old');
    expect(leavingAsks()).toBe(false);
    expect(screen.getByTestId('script-page-run')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts'));
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('who may run scripts keeps Run and the test run; who may not is offered neither', async () => {
    signIn(TECHNICIAN);
    const { unmount } = await show();
    expect(screen.getByTestId('script-page-run')).toBeInTheDocument();
    expect(screen.getByTestId('test-run-button')).toHaveTextContent('Test Run');
    await waitFor(() => expect(screen.getByTestId('test-device-select')).toBeEnabled());
    unmount();
    signIn(VIEWER);
    fetchWithAuth.mockClear();
    await show();
    expect(screen.queryByTestId('script-page-run')).toBeNull();
    expect(screen.queryByTestId('script-test-runner')).toBeNull();
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/devices'))).toEqual([]);
  });

  it('a right that turns out to be gone takes back what was typed: the page shows the script that runs', async () => {
    signIn(WRITER);
    await show();
    fireEvent.change(screen.getByLabelText('Script name'), { target: { value: 'Mine' } });
    expect(leavingAsks()).toBe(true);
    act(() => signIn(TECHNICIAN));
    expect(screen.getByLabelText('Script name')).toHaveValue('Cleanup');
    expect(leavingAsks()).toBe(false);
    expect(screen.getByTestId('script-page-run')).toBeEnabled();
  });

  it('a new script is no exception', async () => {
    signIn(TECHNICIAN);
    await show(null);
    expect(note()).toBeInTheDocument();
    expect(save()).toBeNull();
    expect(screen.getByLabelText('Script name')).toBeDisabled();
  });
});

describe('a script that belongs to somebody else', () => {
  const PROVIDER = 'View only. Your service provider shares this script with your organization, so only they can change it.';
  const FULL = [grant('*', '*')];
  it.each([
    ['an organization admin, a script of the provider', 'organization', {}, { orgId: null }, PROVIDER],
    ['an organization admin, a built-in script', 'organization', {}, { orgId: null, partnerId: null, isSystem: true }, 'System scripts are read-only'],
    ['a technician of selected organizations, a script of all', 'partner', { canManagePartnerWide: false }, { orgId: null }, 'This script applies to all your organizations. Editing it requires full partner org access.'],
    ['a partner admin, a built-in script', 'partner', {}, { orgId: null, partnerId: null, isSystem: true }, 'System scripts are read-only'],
  ])('%s: opens to read, and can be run', async (_who, scope, user, owner, text) => {
    session(scope);
    signIn(FULL, user);
    script = { ...stored, ...owner };
    await show();
    expect(note()).toHaveTextContent(text);
    expect(note()).toHaveAttribute('role', 'note');
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(save()).toBeNull();
    expect(assistant()).toBeNull();
    expect(screen.getByLabelText('Script name')).toBeDisabled();
    expect(editor.options.readOnly).toBe(true);
    expect(screen.queryByTestId('script-page-delete')).toBeNull();
    expect(screen.getByTestId('script-page-run')).toBeEnabled();
  });

  it.each([
    ['an organization admin, a script of the organization', 'organization', { canManagePartnerWide: false }, {}],
    ['a technician of selected organizations, a script of one of them', 'partner', { canManagePartnerWide: false }, {}],
    ['a partner admin, a script of all organizations', 'partner', {}, { orgId: null }],
    ['the system, a built-in script', 'system', {}, { orgId: null, partnerId: null, isSystem: true }],
  ])('%s: can be changed as before', async (_who, scope, user, owner) => {
    session(scope);
    signIn(FULL, user);
    script = { ...stored, ...owner };
    await show();
    expect(note()).toBeNull();
    expect(save()).toBeInTheDocument();
    expect(screen.getByLabelText('Script name')).toBeEnabled();
    expect(editor.options.readOnly).toBe(false);
    expect(screen.getByTestId('script-page-delete')).toBeInTheDocument();
  });
});

describe('a right given after the person signed in', () => {
  it.each([
    ['to edit scripts', () => signIn(TECHNICIAN), () => signIn(WRITER), {}],
    ['for all organizations', () => signIn(WRITER, { canManagePartnerWide: false }), () => signIn(WRITER), { orgId: null }],
  ])('%s: the account is read again, and the form opens', async (_right, before, after, owner) => {
    before();
    script = { ...stored, ...owner };
    let answer = () => {};
    readAccount.mockImplementation(() => new Promise<void>((resolve) => { answer = () => { after(); resolve(); }; }));
    await show();
    expect(note()).toBeInTheDocument();
    expect(readAccount).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    expect(note()).toBeNull();
    expect(save()).toBeInTheDocument();
    expect(readAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a script of one organization', {}],
    ['a built-in script, which no right opens', { orgId: null, partnerId: null, isSystem: true }],
  ])('to read the variables: the account is read again, and only then they are asked for (%s)', async (_what, owner) => {
    script = { ...stored, ...owner };
    const asked = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/tenant-variables')).length;
    signIn([...TECHNICIAN, grant('write')]);
    let answer = () => {};
    readAccount.mockImplementation(() => new Promise<void>((resolve) => { answer = () => { signIn(WRITER); resolve(); }; }));
    await show();
    expect(screen.getByTestId('script-variables-unread')).toBeInTheDocument();
    expect(asked()).toBe(0);
    await act(async () => answer());
    expect(asked()).toBe(1);
    expect(screen.queryByTestId('script-variables-unread')).toBeNull();
    expect(readAccount).toHaveBeenCalledTimes(1);
  });

  it('that is not there is asked for once, whatever the answer', async () => {
    signIn(TECHNICIAN);
    await show();
    act(() => signIn(WRITER));
    expect(note()).toBeNull();
    act(() => signIn(TECHNICIAN));
    expect(note()).toBeInTheDocument();
    expect(readAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a script that can be changed', {}],
    ['a built-in script, which no right opens', { orgId: null, partnerId: null, isSystem: true }],
  ])('%s: nothing is read again', async (_what, owner) => {
    signIn(WRITER);
    script = { ...stored, ...owner };
    await show();
    expect(readAccount).not.toHaveBeenCalled();
  });
});

describe('a script that the person may change', () => {
  it('has every control, and the keys', async () => {
    signIn(WRITER);
    await show();
    expect(note()).toBeNull();
    expect(save()).toBeInTheDocument();
    expect(assistant()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add parameter/i })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(3);
    expect(screen.getByTestId('custom-field-help')).toBeInTheDocument();
    expect(editor.options).toMatchObject({ readOnly: false, domReadOnly: false });
    press({ key: 's', ctrlKey: true });
    await waitFor(() => expect(puts()).toHaveLength(1));
  });

  it('while the permissions are not known, nothing says "view only", and nothing is offered that could go again', async () => {
    signIn(undefined);
    await show();
    expect(note()).toBeNull();
    expect(screen.getByLabelText('Script name').closest('.locked-fields')).toBeNull();
    expect(save()).toBeNull();
    expect(assistant()).toBeNull();
    expect(screen.queryByTestId('script-test-runner')).toBeNull();
    press({ key: 's', ctrlKey: true });
    await act(async () => {});
    expect(puts()).toEqual([]);

    // What was typed meanwhile is kept when the right is there.
    fireEvent.change(screen.getByLabelText('Script name'), { target: { value: 'Mine' } });
    act(() => signIn(WRITER));
    expect(screen.getByLabelText('Script name')).toHaveValue('Mine');
    expect(save()).toBeInTheDocument();
    expect(within(screen.getByTestId('script-edit-page')).getByTestId('script-test-runner')).toBeInTheDocument();
  });

  it('permissions that do not come, because the read failed, leave Save to the API and a built-in script locked', async () => {
    signIn(undefined);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = await show();
      await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
      expect(note()).toBeNull();
      expect(save()).toBeInTheDocument();
      // The test run is left to the API as well.
      expect(screen.getByTestId('script-test-runner')).toBeInTheDocument();
      view.unmount();

      script = { ...stored, orgId: null, partnerId: null, isSystem: true };
      await show();
      await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
      expect(note()).toBeInTheDocument();
      expect(save()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
