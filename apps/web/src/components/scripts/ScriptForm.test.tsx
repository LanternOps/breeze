import { render, waitFor, act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
// Raw source of the component under test, for the build-mechanism guard below.
import scriptFormSource from './ScriptForm.tsx?raw';

// Track every Monaco editor instance the mock hands to ScriptForm's onMount, so
// we can assert the component disposes them rather than leaking them across
// Astro View-Transition DOM swaps (issue #1186).
const { editorInstances } = vi.hoisted(() => ({
  editorInstances: [] as Array<{ layout: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }>
}));

vi.mock('@monaco-editor/react', async () => {
  const React = (await vi.importActual<typeof import('react')>('react'));
  const loader = { config: vi.fn() };
  function MockEditor({ onMount, value, onChange, loading }: { onMount?: (e: unknown) => void; value?: string; onChange?: (v: string) => void; loading?: string }) {
    const valueRef = React.useRef(value ?? '');
    valueRef.current = value ?? '';
    React.useEffect(() => {
      // Enough of the Monaco surface for CustomFieldHelp's insert path (#5233):
      // executeEdits appends to the current value and getModel reads it back.
      const instance = {
        layout: vi.fn(),
        dispose: vi.fn(),
        getSelection: () => null,
        pushUndoStop: vi.fn(),
        executeEdits: (_src: string, edits: Array<{ text: string }>) => { valueRef.current += edits.map(e => e.text).join(''); onChange?.(valueRef.current); },
        getModel: () => ({ getValue: () => valueRef.current }),
        focus: vi.fn()
      };
      editorInstances.push(instance);
      onMount?.(instance);
      // The real wrapper disposes on its own unmount; the mock deliberately does
      // NOT, so the test only passes if ScriptForm itself disposes the instance.
    }, []);
    return React.createElement('div', { 'data-testid': 'mock-monaco', 'data-loading': loading }, value);
  }
  return { __esModule: true, default: MockEditor, loader };
});

vi.mock('@/stores/scriptAiStore', () => ({
  useScriptAiStore: () => ({ panelOpen: false, togglePanel: vi.fn() })
}));

// Partner-scope gate (#1386 sibling): the availability picker keys off the JWT
// scope claim, not `useOrgStore().partners`. Mock both so the gate is testable.
const { getJwtClaimsMock, orgStoreMock } = vi.hoisted(() => ({
  getJwtClaimsMock: vi.fn<() => { scope: 'system' | 'partner' | 'organization' | null; partnerId: string | null; orgId: string | null }>(
    () => ({ scope: 'partner', partnerId: 'p-1', orgId: null })
  ),
  orgStoreMock: vi.fn<() => { organizations: Array<{ id: string; name: string }>; partners: unknown[]; sites: unknown[] }>(
    () => ({ organizations: [], partners: [], sites: [] })
  )
}));

vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: getJwtClaimsMock, useJwtClaims: () => ({ status: 'resolved', claims: getJwtClaimsMock() }) };
});

vi.mock('@/stores/orgStore', async () => {
  const actual = await vi.importActual<typeof import('@/stores/orgStore')>('@/stores/orgStore');
  return { ...actual, useOrgStore: orgStoreMock };
});

// The variable picker fetches GET /tenant-variables on mount (#3409 PR2).
// Stub the transport — the real store is kept so `useAuthStore.setState` below
// still drives the same module instance the component reads.
const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));

vi.mock('@/stores/auth', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth')>('@/stores/auth');
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

import ScriptForm from './ScriptForm';
import { confirmLeave } from '@/lib/unsavedWork';
import { useAuthStore } from '@/stores/auth';

const EVERY_RIGHT = [{ resource: '*', action: '*' }];
beforeEach(() => { useAuthStore.setState({ user: { id: 'u-1', permissions: EVERY_RIGHT } } as never); });

describe('ScriptForm Monaco lifecycle (issue #1186)', () => {
  beforeEach(() => {
    editorInstances.length = 0;
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('disposes the prior editor instance on an Astro View-Transition swap instead of leaking it', async () => {
    render(<ScriptForm />);
    await waitFor(() => expect(editorInstances).toHaveLength(1));
    const first = editorInstances[0];
    expect(first.dispose).not.toHaveBeenCalled();

    // Astro swaps the document on SPA navigation; ScriptForm re-runs loadEditor.
    // It must dispose the now-orphaned editor before reloading.
    act(() => {
      document.dispatchEvent(new Event('astro:after-swap'));
    });

    await waitFor(() => expect(first.dispose).toHaveBeenCalledTimes(1));
  });

  it('disposes the editor instance when the form unmounts', async () => {
    const { unmount } = render(<ScriptForm />);
    await waitFor(() => expect(editorInstances).toHaveLength(1));
    const first = editorInstances[0];
    expect(first.dispose).not.toHaveBeenCalled();

    unmount();
    expect(first.dispose).toHaveBeenCalledTimes(1);
  });

  it('tolerates a throwing dispose on swap — logs and continues instead of aborting the reload', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ScriptForm />);
    await waitFor(() => expect(editorInstances).toHaveLength(1));
    // A real Monaco dispose can throw on a double-dispose / internal edge case.
    // Unguarded, that throw escapes the astro:after-swap listener and leaves a
    // stale ref the layout() handler would call into. The dispose must be caught.
    editorInstances[0].dispose.mockImplementation(() => {
      throw new Error('monaco dispose failed');
    });

    expect(() => {
      act(() => {
        document.dispatchEvent(new Event('astro:after-swap'));
      });
    }).not.toThrow();

    expect(editorInstances[0].dispose).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(
      'Failed to dispose previous Monaco editor:',
      expect.any(Error)
    );
    errSpy.mockRestore();
  });

  // Build-mechanism guard: the white-box cure (#1186) is the static editor.main.css
  // import landing in the route <head> so it survives View-Transition swaps. That's
  // invisible to jsdom (CSS imports are no-ops in vitest), so nothing else here would
  // catch someone "cleaning up an unused import" and silently regressing the fix.
  // The import now lives in lib/monacoLoader.ts (shared with the approvals
  // script-proposal card, which regressed the same way); this pins ScriptForm to
  // that module, and lib/monacoEditorCss.test.ts pins the CSS import to it.
  it('reaches the static Monaco editor.main.css import via lib/monacoLoader (headline #1186 cure)', () => {
    expect(scriptFormSource).toMatch(/from\s+['"]@\/lib\/monacoLoader['"]/);
  });
});

describe('ScriptForm Monaco theme preservation across View-Transition swap (issue #1589)', () => {
  afterEach(() => {
    document.head.querySelectorAll('style.monaco-colors').forEach(el => el.remove());
    vi.clearAllMocks();
  });

  // The theme-color preservation now lives in the always-present global handler
  // (public/monaco-theme-persist.js, wired into Layout.astro) — its behavior is
  // covered by src/layouts/monacoThemePersist.test.ts. The earlier in-component
  // listener (#1593) could not fire on the failing navigation (scripts-list ->
  // editor) because ScriptForm is unmounted on the list page. Guard that the
  // component does NOT re-introduce its own astro:before-swap monaco-colors
  // listener: with no global handler loaded in this jsdom test, a swap must
  // leave the incoming document untouched.
  it('does not own a before-swap monaco-colors listener (deferred to the global handler)', () => {
    render(<ScriptForm />);
    const live = document.createElement('style');
    live.className = 'monaco-colors';
    live.textContent = '.monaco-editor { color: #d4d4d4; }';
    document.head.appendChild(live);

    const newDocument = document.implementation.createHTMLDocument('');
    const event = Object.assign(new Event('astro:before-swap'), { newDocument });
    act(() => {
      document.dispatchEvent(event);
    });

    expect(newDocument.head.querySelector('style.monaco-colors')).toBeNull();
  });

  // Build-mechanism guard: the cure must stay wired globally, not slip back into
  // this component where it can't see the list -> editor navigation. Invisible
  // to jsdom otherwise (the global script isn't loaded in unit tests).
  it('points the theme-preservation cure at the global Layout handler', () => {
    expect(scriptFormSource).toContain('monaco-theme-persist.js');
    expect(scriptFormSource).not.toMatch(/addEventListener\(\s*['"]astro:before-swap['"]/);
  });
});

describe('ScriptForm availability picker — partner-scope gate', () => {
  beforeEach(() => {
    editorInstances.length = 0;
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    orgStoreMock.mockReturnValue({
      organizations: [{ id: 'o-1', name: 'Org One' }, { id: 'o-2', name: 'Org Two' }],
      partners: [],
      sites: []
    });
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows the "Available to" picker for a partner-scope user creating a new script with >1 org', async () => {
    const { findByText } = render(<ScriptForm isNew />);
    expect(await findByText('Available to')).toBeTruthy();
  });

  it('hides the picker for an org-scope user even with >1 org — must not gate on the (empty) partners list', async () => {
    // A real partner user has partners=[] (the system-scope-only /orgs/partners 403s);
    // the OLD `partners.length > 0` gate hid the picker from partner users and is the bug.
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    const { queryByText } = render(<ScriptForm isNew />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(queryByText('Available to')).toBeNull();
  });

  it('hides the picker for a partner-scope user with a null partnerId — guards the `&& !!partnerId` half of the gate', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: null, orgId: null });
    const { queryByText } = render(<ScriptForm isNew />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(queryByText('Available to')).toBeNull();
  });

  it('hides the picker for a single-org partner user', async () => {
    orgStoreMock.mockReturnValue({
      organizations: [{ id: 'o-1', name: 'Org One' }],
      partners: [],
      sites: []
    });
    const { queryByText } = render(<ScriptForm isNew />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(queryByText('Available to')).toBeNull();
  });

  // Re-scope on edit (issue #1734): the picker now also renders when EDITING,
  // so a partner-scope user can move a script org→org or promote it to All Orgs.
  it('shows the "Available to" picker when editing an existing script (partner scope, >1 org)', async () => {
    const { findByText } = render(<ScriptForm />);
    expect(await findByText('Available to')).toBeTruthy();
  });

  it('hides the re-scope picker when editing a system script', async () => {
    const { queryByText } = render(<ScriptForm isSystemScript />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(queryByText('Available to')).toBeNull();
  });
});

// #3262: the server 403s partner-wide writes for partner users without
// org_access = 'all', so the picker must not offer (or default to) an option
// the save would reject. Capability rides on /users/me → auth store.
describe('ScriptForm availability picker — partner-wide capability gate (#3262)', () => {
  const baseUser = {
    id: 'u-1', email: 'tech@example.com', name: 'Selected Tech', mfaEnabled: true
  };

  beforeEach(() => {
    editorInstances.length = 0;
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    orgStoreMock.mockReturnValue({
      organizations: [{ id: 'o-1', name: 'Org One' }, { id: 'o-2', name: 'Org Two' }],
      partners: [],
      sites: []
    });
  });
  afterEach(() => {
    useAuthStore.setState({ user: null });
    vi.clearAllMocks();
  });

  it('disables "All my organizations" and defaults to a specific org for a selected-access user', async () => {
    useAuthStore.setState({ user: { ...baseUser, canManagePartnerWide: false } });
    const { findByText, getByLabelText } = render(<ScriptForm isNew />);
    await findByText('Available to');

    const partnerRadio = getByLabelText('All my organizations') as HTMLInputElement;
    const orgRadio = getByLabelText(/A specific organization/) as HTMLInputElement;
    expect(partnerRadio.disabled).toBe(true);
    expect(partnerRadio.checked).toBe(false);
    expect(orgRadio.checked).toBe(true);
    expect(await findByText(/Requires full partner org access/)).toBeTruthy();
  });

  it('keeps the partner-wide default enabled for a full-access user', async () => {
    useAuthStore.setState({ user: { ...baseUser, canManagePartnerWide: true } });
    const { findByText, getByLabelText, queryByText } = render(<ScriptForm isNew />);
    await findByText('Available to');

    const partnerRadio = getByLabelText('All my organizations') as HTMLInputElement;
    expect(partnerRadio.disabled).toBe(false);
    expect(partnerRadio.checked).toBe(true);
    expect(queryByText(/Requires full partner org access/)).toBeNull();
  });

  it('treats an absent capability field (pre-field session) as capable — server still enforces', async () => {
    useAuthStore.setState({ user: { ...baseUser } });
    const { findByText, getByLabelText } = render(<ScriptForm isNew />);
    await findByText('Available to');
    expect((getByLabelText('All my organizations') as HTMLInputElement).disabled).toBe(false);
  });
});

// #3409 PR2: a `{{var.<key>}}` token the tenant has no variable for fails the
// device at dispatch, so the editor says so — but a key can legitimately be
// created after the script, so this must never gate the save.
describe('ScriptForm unknown-variable notice', () => {
  const tenantVariable = {
    id: 'tv-1',
    key: 'vendor_token',
    value: 'abc',
    isSecret: false,
    description: 'Vendor portal token',
    ownerScope: 'partner' as const,
    orgId: null,
    partnerId: 'p-1',
    version: 1,
    createdAt: '2026-08-11T00:00:00.000Z',
    updatedAt: '2026-08-11T00:00:00.000Z',
  };

  const draft = { name: 'Draft', category: 'Custom', language: 'powershell' as const };

  beforeEach(() => {
    editorInstances.length = 0;
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [], partners: [], sites: [] });
    // Fresh Response per call: the form now issues several reads on mount
    // (tenant variables + the test runner's device list), and a shared
    // Response body can only be consumed once.
    fetchWithAuthMock.mockImplementation(async () =>
      new Response(JSON.stringify({ data: [tenantVariable] }), { status: 200 })
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('warns — without blocking submit — when the content references an unknown key', async () => {
    const onSubmit = vi.fn();
    render(
      <ScriptForm isNew onSubmit={onSubmit} defaultValues={{ ...draft, content: 'echo {{var.ghost}}' }} />
    );

    const notice = await screen.findByTestId('script-variable-warning');
    expect(notice).toHaveTextContent(/ghost/);

    fireEvent.click(screen.getByRole('button', { name: /save script/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it('submits exitCodeSeverityMapping: null after every severity row is removed (#8590)', async () => {
    const onSubmit = vi.fn();
    render(
      <ScriptForm
        onSubmit={onSubmit}
        defaultValues={{
          ...draft,
          content: 'exit 1',
          exitCodeSeverityMapping: [{ exitCode: '1', severity: 'high' }],
        }}
      />
    );

    fireEvent.click(await screen.findByTitle(/remove/i));
    fireEvent.click(screen.getByRole('button', { name: /save (script|changes)/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toHaveProperty('exitCodeSeverityMapping', null);
  });

  it('does not warn on ${{var.x}} or on a {{org.name}} token from another namespace', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{ ...draft, content: '${{var.ghost}} and {{org.name}} and {{var.vendor_token}}' }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(screen.queryByTestId('script-variable-warning')).toBeNull();
  });

  it('stays silent when the variable list could not be loaded', async () => {
    fetchWithAuthMock.mockRejectedValue(new Error('offline'));
    render(<ScriptForm isNew defaultValues={{ ...draft, content: 'echo {{var.ghost}}' }} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(screen.queryByTestId('script-variable-warning')).toBeNull();
  });
});

// #3409 PR3: a parameter definition can be BOUND to a tenant variable, a device
// custom field or a built-in property instead of being asked for at run time.
describe('ScriptForm sourced parameters', () => {
  const variableRow = (key: string, description: string, isSecret: boolean) => ({
    id: `tv-${key}`,
    key,
    value: 'x',
    isSecret,
    description,
    ownerScope: 'partner' as const,
    orgId: null,
    partnerId: 'p-1',
    version: 1,
    createdAt: '2026-08-13T00:00:00.000Z',
    updatedAt: '2026-08-13T00:00:00.000Z',
  });

  const draft = { name: 'Draft', category: 'Custom', language: 'powershell' as const, content: 'echo hi' };

  beforeEach(() => {
    editorInstances.length = 0;
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [], partners: [], sites: [] });
    fetchWithAuthMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            variableRow('vendor_token', 'Vendor portal token', false),
            variableRow('api_password', 'Vendor API password', true),
          ],
        }),
        { status: 200 }
      )
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('keeps a legacy parameter (no `source`) on the runtime behaviour with no binding field', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{ ...draft, parameters: [{ name: 'message', type: 'string' }] }}
      />
    );

    const sourceSelect = await screen.findByLabelText('Source for parameter 1');
    expect((sourceSelect as HTMLSelectElement).value).toBe('runtime');
    expect(screen.queryByPlaceholderText('e.g. vendor_token')).toBeNull();
    expect(screen.getByText('Default Value')).toBeInTheDocument();
  });

  it('reveals the variable key picker when the row is switched to a variable source', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{ ...draft, parameters: [{ name: 'message', type: 'string' }] }}
      />
    );

    const sourceSelect = await screen.findByLabelText('Source for parameter 1');
    fireEvent.change(sourceSelect, { target: { value: 'tenantVariable' } });

    expect(screen.getByPlaceholderText('e.g. vendor_token')).toBeInTheDocument();
    // A bound parameter's default is a fallback, not a prefilled answer.
    expect(screen.getByText('Fallback value')).toBeInTheDocument();
  });

  it('stores the bare KEY when a variable is picked from the menu — never a {{var.x}} token', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'token', type: 'string', source: 'tenantVariable', variableKey: '' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTitle('Choose a variable'));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Vendor portal token/i }));

    const keyInput = screen.getByPlaceholderText('e.g. vendor_token') as HTMLInputElement;
    await waitFor(() => expect(keyInput.value).toBe('vendor_token'));
    expect(keyInput.value).not.toContain('{{');
  });

  it('offers secret variables as disabled rows in the key picker', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'token', type: 'string', source: 'tenantVariable', variableKey: '' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTitle('Choose a variable'));
    expect(await screen.findByRole('menuitem', { name: /Vendor API password/i })).toHaveAttribute('aria-disabled', 'true');
  });

  it('warns before save when a binding targets a secret variable (the API 400s it)', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [
            { name: 'token', type: 'string', source: 'tenantVariable', variableKey: 'api_password' },
          ],
        }}
      />
    );

    const warning = await screen.findByTestId('script-parameter-secret-warning');
    expect(warning).toHaveTextContent(/api_password/);
    expect(warning).toHaveTextContent(/rejected/i);
  });

  it('gives every secret-bound row its own warning id so both announce', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [
            { name: 'first', type: 'string', source: 'tenantVariable', variableKey: 'api_password' },
            { name: 'second', type: 'string', source: 'tenantVariable', variableKey: 'api_password' },
          ],
        }}
      />
    );

    const warnings = await screen.findAllByTestId('script-parameter-secret-warning');
    expect(warnings).toHaveLength(2);
    const ids = warnings.map(w => w.id);
    expect(new Set(ids).size).toBe(2);
    // Each input points at its OWN paragraph — a shared id would silently drop one.
    const inputs = screen.getAllByPlaceholderText('e.g. vendor_token');
    expect(inputs.map(i => i.getAttribute('aria-describedby'))).toEqual(ids);
  });

  it('does not warn for a non-secret binding', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [
            { name: 'token', type: 'string', source: 'tenantVariable', variableKey: 'vendor_token' },
          ],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(screen.queryByTestId('script-parameter-secret-warning')).toBeNull();
  });

  it('hides the run-time options list for a bound select parameter', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'env', type: 'select', options: 'a,b', source: 'builtin', builtinKey: 'org.name' }],
        }}
      />
    );

    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(screen.queryByPlaceholderText('option1, option2, option3')).toBeNull();
    // The built-in vocabulary comes from @breeze/shared, not a local copy.
    expect(screen.getByText('device.hostname')).toBeInTheDocument();
  });

  // #3409 PR4c-2: the fifth arm — a SECRET tenant variable, delivered to the
  // agent only as an environment variable.
  it('renders the secret binding field and its env-var hint, and hides value-bearing fields', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const hint = await screen.findByTestId('script-parameter-secret-hint');
    expect(hint).toHaveTextContent('BREEZE_VAR_API_TOKEN');
    expect(screen.getByPlaceholderText('e.g. vendor_token')).toBeInTheDocument();
    // A secret parameter is always a string and can carry no default — the API
    // rejects either, so the form must not offer them. It CAN be optional
    // (#12613), so the Required checkbox is offered, checked by default.
    expect(screen.queryByPlaceholderText('Default')).toBeNull();
    expect(screen.getByTestId('script-parameter-secret-required')).toBeChecked();
    const help = screen.getByTestId('script-parameter-secret-required-help');
    expect(help).toHaveTextContent('BREEZE_VAR_API_TOKEN is not set');
    expect(help).toHaveTextContent(/cannot be read still fails/);
    // The plain-mode "this is a secret, the save will be rejected" warning must
    // NOT fire here — a secret is exactly what this arm wants.
    expect(screen.queryByTestId('script-parameter-secret-warning')).toBeNull();
    expect(screen.queryByTestId('script-parameter-not-secret-warning')).toBeNull();
  });

  it('falls back to a placeholder env name while the parameter name is blank', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: '', source: 'tenantSecret', variableKey: '' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(await screen.findByTestId('script-parameter-secret-hint')).toHaveTextContent('BREEZE_VAR_NAME');
  });

  it('warns when a secret parameter is bound to a variable that is NOT a secret', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'vendor_token' }],
        }}
      />
    );

    const warning = await screen.findByTestId('script-parameter-not-secret-warning');
    expect(warning).toHaveTextContent(/vendor_token/);
    expect(warning).toHaveTextContent(/not a secret/i);
  });

  it('inverts the picker in secret mode: secrets selectable, plain variables disabled', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: '' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTitle('Choose a variable'));
    const plainRow = await screen.findByRole('menuitem', { name: /Vendor portal token/i });
    expect(plainRow).toHaveAttribute('aria-disabled', 'true');
    expect(plainRow).toHaveTextContent('Not a secret');

    const secretRow = await screen.findByRole('menuitem', { name: /Vendor API password/i });
    expect(secretRow).not.toHaveAttribute('aria-disabled');
    fireEvent.click(secretRow);
    const keyInput = screen.getByPlaceholderText('e.g. vendor_token') as HTMLInputElement;
    await waitFor(() => expect(keyInput.value).toBe('api_password'));
  });

  it('clears the abandoned key and the secret-only fields when switching off tenantSecret', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password' }],
        }}
      />
    );

    await screen.findByTestId('script-parameter-secret-hint');
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'tenantVariable' },
    });

    expect(screen.queryByTestId('script-parameter-secret-hint')).toBeNull();
    expect((screen.getByPlaceholderText('e.g. vendor_token') as HTMLInputElement).value).toBe('');
    // The value-bearing fields come back for a non-secret arm.
    expect(screen.getByPlaceholderText('Default')).toBeInTheDocument();
  });

  it('clears a runtime row\'s default and options when it becomes a secret parameter', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', type: 'select', defaultValue: 'a', options: 'a,b' }],
        }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'tenantSecret' },
    });
    await screen.findByTestId('script-parameter-secret-hint');

    // Switching back proves the values were cleared rather than merely hidden —
    // a stray `defaultValue: 'a'` would 400 at save.
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'runtime' },
    });
    expect((screen.getByPlaceholderText('Default') as HTMLInputElement).value).toBe('');
    // `type` is forced to `string` for a secret, so the options input (which only
    // renders for `select`) is gone — its stored value was cleared with it.
    expect(screen.queryByPlaceholderText('option1, option2, option3')).toBeNull();
  });

  it('submits a secret row without the seeded default/options the API would 400', async () => {
    const onSubmit = vi.fn();
    render(
      <ScriptForm
        isNew
        onSubmit={onSubmit}
        defaultValues={{ ...draft, parameters: [{ name: 'api_token', type: 'string' }] }}
      />
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'tenantSecret' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g. vendor_token'), {
      target: { value: 'api_password' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].parameters[0]).toEqual({
      name: 'api_token',
      source: 'tenantSecret',
      variableKey: 'api_password',
      type: 'string',
      required: true,
    });
  });

  // #12613 — the Required checkbox on a secret parameter round-trips.
  it('submits required:false when the Required box is cleared on a secret row', async () => {
    const onSubmit = vi.fn();
    render(
      <ScriptForm
        isNew
        onSubmit={onSubmit}
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password', required: true }],
        }}
      />
    );

    const box = await screen.findByTestId('script-parameter-secret-required');
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].parameters[0]).toEqual({
      name: 'api_token',
      source: 'tenantSecret',
      variableKey: 'api_password',
      type: 'string',
      required: false,
    });
  });

  it('loads a stored optional secret with the Required box cleared, and keeps it on save', async () => {
    const onSubmit = vi.fn();
    render(
      <ScriptForm
        isNew
        onSubmit={onSubmit}
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password', required: false }],
        }}
      />
    );

    expect(await screen.findByTestId('script-parameter-secret-required')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save script/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].parameters[0].required).toBe(false);
  });

  it('switching away from an optional secret and back makes it required again', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password', required: false }],
        }}
      />
    );

    expect(await screen.findByTestId('script-parameter-secret-required')).not.toBeChecked();
    const source = screen.getByLabelText('Source for parameter 1');
    fireEvent.change(source, { target: { value: 'tenantVariable' } });
    expect(screen.queryByTestId('script-parameter-secret-required')).toBeNull();
    fireEvent.change(source, { target: { value: 'tenantSecret' } });
    expect(screen.getByTestId('script-parameter-secret-required')).toBeChecked();
  });

  it('shows a secret row with no stored required flag as required (the default)', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [{ name: 'api_token', source: 'tenantSecret', variableKey: 'api_password' }],
        }}
      />
    );

    expect(await screen.findByTestId('script-parameter-secret-required')).toBeChecked();
  });

  it('shows a help affordance explaining how scripts read/write a bound device custom field', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [
            { name: 'asset_tag', type: 'string', source: 'deviceCustomField', fieldKey: 'asset_tag' },
          ],
        }}
      />
    );

    const trigger = await screen.findByRole('button', { name: 'About the device custom field binding' });
    fireEvent.click(trigger);
    const tip = await screen.findByRole('tooltip');
    // #5233: the marker replaces the stale PATCH-plus-API-key advice, the env
    // var is named, and the literal {{paramName}} survives i18next interpolation.
    expect(tip).toHaveTextContent('::breeze:custom-fields::');
    expect(tip).toHaveTextContent('BREEZE_PARAM_<KEY>');
    expect(tip).toHaveTextContent('{{paramName}}');
    expect(tip).not.toHaveTextContent(/PATCH/i);
  });

  it('clears the previous arm\'s binding key when the source changes', async () => {
    render(
      <ScriptForm
        isNew
        defaultValues={{
          ...draft,
          parameters: [
            { name: 'token', type: 'string', source: 'tenantVariable', variableKey: 'api_password' },
          ],
        }}
      />
    );

    await screen.findByTestId('script-parameter-secret-warning');
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'deviceCustomField' },
    });

    expect(screen.getByPlaceholderText('e.g. asset_tag')).toBeInTheDocument();
    // Switching back must not resurrect the abandoned (secret) key.
    fireEvent.change(screen.getByLabelText('Source for parameter 1'), {
      target: { value: 'tenantVariable' },
    });
    expect((screen.getByPlaceholderText('e.g. vendor_token') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('script-parameter-secret-warning')).toBeNull();
  });
});

// #5129. ScriptSecurityReview is unit-tested in isolation, but the part that
// actually matters to a user is the WIRING: the checkbox has to reach form
// state and ride the submitted payload. A broken `watch`/`setValue` key here
// would leave every backend test green while the acknowledgement UI is a
// silent no-op — the whole feature inert with nothing red.
describe('ScriptForm security acknowledgement wiring', () => {
  const HKLM = 'PowerShell HKLM modification';
  const hklmLine = "Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Contoso' -Name Enabled -Value 1";

  const baseDefaults = {
    name: 'Registry tweak',
    category: 'Maintenance',
    language: 'powershell' as const,
    osTypes: ['windows' as const],
    content: hklmLine,
    timeoutSeconds: 300,
    runAs: 'system' as const,
  };

  it('does not render the security review for a script that matches nothing', () => {
    render(<ScriptForm defaultValues={{ ...baseDefaults, content: 'Write-Output "hi"' }} />);
    expect(screen.queryByTestId('script-security-review')).toBeNull();
  });

  it('seeds the checkboxes from an already-acknowledged script', async () => {
    render(
      <ScriptForm
        defaultValues={{ ...baseDefaults, acknowledgedSecurityPatterns: [HKLM] }}
      />
    );
    const checkbox = (await screen.findByTestId(
      `script-security-ack-${HKLM}`
    )) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });

  it('carries an existing acknowledgement through an untouched save', async () => {
    // The metadata-only edit case: the user renames the script and never
    // touches the security section. The approval must still be submitted, or
    // the server would read the omission as a revoke.
    const onSubmit = vi.fn();
    render(
      <ScriptForm
        defaultValues={{ ...baseDefaults, acknowledgedSecurityPatterns: [HKLM] }}
        onSubmit={onSubmit}
      />
    );
    await screen.findByTestId('script-security-review');

    fireEvent.submit(screen.getByTestId('script-security-review').closest('form')!);

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].acknowledgedSecurityPatterns).toEqual([HKLM]);
  });

  it('puts a newly ticked acknowledgement on the submitted payload', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm defaultValues={baseDefaults} onSubmit={onSubmit} />);

    const checkbox = (await screen.findByTestId(
      `script-security-ack-${HKLM}`
    )) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    await waitFor(() => expect((screen.getByTestId(`script-security-ack-${HKLM}`) as HTMLInputElement).checked).toBe(true));

    fireEvent.submit(screen.getByTestId('script-security-review').closest('form')!);

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    // Verbatim: the agent compares against its own description string.
    expect(onSubmit.mock.calls[0]![0].acknowledgedSecurityPatterns).toEqual([HKLM]);
  });
});

describe('ScriptForm custom-field help (#5233)', () => {
  beforeEach(() => {
    editorInstances.length = 0;
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [{ id: 'o-1', name: 'Org One' }], partners: [], sites: [] });
  });
  afterEach(() => { vi.clearAllMocks(); });

  it('renders the "Reading and writing custom fields" aside under the editor', async () => {
    render(<ScriptForm isNew />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    expect(screen.getByTestId('custom-field-help-toggle').textContent).toContain('Reading and writing custom fields');
  });

  it('the editor says in the language of the page that it loads, not in its own English', async () => {
    render(<ScriptForm isNew />);
    expect((await screen.findByTestId('mock-monaco')).getAttribute('data-loading')).toBe('Loading editor...');
  });

  it('Insert example writes the snippet into the form content the editor renders', async () => {
    render(<ScriptForm isNew />);
    await waitFor(() => expect(editorInstances.length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('custom-field-help-toggle'));
    fireEvent.click(screen.getByTestId('custom-field-help-insert'));
    await waitFor(() => expect(screen.getByTestId('mock-monaco').textContent).toContain('::breeze:custom-fields::'));
  });
});

// #12669: a closed CollapsibleSection is `inert`, so react-hook-form cannot
// focus an invalid field inside it and Save looked like it did nothing.
describe('ScriptForm opens the collapsed section holding the first error (#12669)', () => {
  const SCRIPT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const DEVICE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const draft = { name: 'Draft', category: 'Custom', language: 'powershell' as const, osTypes: ['windows' as const], content: 'echo hi' };
  const isInert = (el: HTMLElement) => el.closest('[inert]') !== null;
  const toggle = (section: RegExp) => fireEvent.click(screen.getByRole('button', { name: section }));

  // Repro from the issue: open Execution Settings, type a bad timeout, collapse.
  const collapseWithBadTimeout = () => {
    toggle(/execution settings/i);
    const timeout = screen.getByLabelText('Timeout (seconds)') as HTMLInputElement;
    fireEvent.change(timeout, { target: { value: '9999' } });
    toggle(/execution settings/i);
    expect(isInert(timeout)).toBe(true);
    return timeout;
  };

  // jsdom models the `inert` attribute but still lets focus() land inside it.
  // A browser does not, which is the whole bug, so make focus() honour it here.
  const nativeFocus = HTMLElement.prototype.focus;
  let focusSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) nativeFocus.call(this, options);
    });
    editorInstances.length = 0;
    localStorage.clear();
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [], partners: [], sites: [] });
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      new Response(JSON.stringify({
        data: String(url).startsWith('/devices')
          ? [{ id: DEVICE_ID, hostname: 'test-box', osType: 'windows', status: 'online' }]
          : [],
      }), { status: 200 })
    );
  });
  afterEach(() => {
    focusSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('opens Execution Settings and focuses an out-of-range timeout instead of doing nothing', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm isNew onSubmit={onSubmit} defaultValues={draft} />);
    const timeout = collapseWithBadTimeout();

    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(isInert(timeout)).toBe(false));
    await waitFor(() => expect(timeout).toHaveFocus());
    expect(screen.getByText('Timeout cannot exceed 1 hour (3600 seconds)')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('opens Parameters and focuses the invalid row field', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm isNew onSubmit={onSubmit} defaultValues={draft} />);
    toggle(/parameters/i);
    fireEvent.click(screen.getByRole('button', { name: /add parameter/i }));
    toggle(/parameters/i);
    const paramName = screen.getByPlaceholderText('paramName');
    expect(isInert(paramName)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(isInert(paramName)).toBe(false));
    await waitFor(() => expect(paramName).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('opens Exit Code Severity and focuses the invalid exit code', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm isNew onSubmit={onSubmit} defaultValues={draft} />);
    toggle(/exit code severity/i);
    fireEvent.click(screen.getByRole('button', { name: /add exit code/i }));
    toggle(/exit code severity/i);
    const exitCode = screen.getByPlaceholderText('e.g. 1');
    expect(isInert(exitCode)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(isInert(exitCode)).toBe(false));
    await waitFor(() => expect(exitCode).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('test run save: still fails, and now opens the section and focuses the field', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm scriptId={SCRIPT_ID} onSubmit={onSubmit} defaultValues={draft} />);
    await screen.findByText('test-box');
    fireEvent.change(screen.getByTestId('test-device-select'), { target: { value: DEVICE_ID } });
    const timeout = collapseWithBadTimeout();

    fireEvent.click(screen.getByTestId('test-run-button'));

    // The runner shows its save-failed message only when onSaveChanges resolved false.
    expect(await screen.findByText(/save failed/i)).toBeInTheDocument();
    await waitFor(() => expect(isInert(timeout)).toBe(false));
    await waitFor(() => expect(timeout).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('/execute'))).toBe(false);
  });

  it('leaves sections closed when the first error is in an always-visible field', async () => {
    const onSubmit = vi.fn();
    render(<ScriptForm isNew onSubmit={onSubmit} defaultValues={draft} />);
    const timeout = collapseWithBadTimeout();
    const name = screen.getByLabelText('Script name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: /save script/i }));

    await waitFor(() => expect(name).toHaveFocus());
    expect(isInert(timeout)).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

it('shows a category that the bulk action set as free text', async () => {
  render(<ScriptForm defaultValues={{ name: 'x', category: 'Onboarding' }} />);
  const select = await screen.findByLabelText<HTMLSelectElement>('Category');
  expect(select).toHaveValue('Onboarding');
  expect([...select.options].map((option) => option.value)).toEqual(expect.arrayContaining(['Onboarding', 'Maintenance']));
});

it('a stored script without a category says so, and a new one has no such choice', async () => {
  const { unmount } = render(<ScriptForm defaultValues={{ name: 'x', category: '' }} />);
  const select = await screen.findByLabelText<HTMLSelectElement>('Category');
  expect(select.selectedOptions[0]).toHaveTextContent('No category');
  unmount();
  render(<ScriptForm isNew />);
  const fresh = await screen.findByLabelText<HTMLSelectElement>('Category');
  expect(fresh).toHaveValue('Custom');
  expect([...fresh.options].map((option) => option.value)).not.toContain('');
});

describe('ScriptForm unsaved changes', () => {
  beforeEach(() => {
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [], partners: [], sites: [] });
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  });

  it('asks before the page is left with an edit, also while it is saved and after a save that failed, not for the step after a save', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    let settle: { ok: () => void; fail: (err: Error) => void } | undefined;
    const onSubmit = vi.fn(() => new Promise<void>((ok, fail) => { settle = { ok, fail }; }));
    const onSaved = vi.fn(() => expect(confirmLeave()).toBe(true));
    render(
      <ScriptForm onSubmit={onSubmit} onSaved={onSaved} defaultValues={{ name: 'Draft', category: 'Custom', language: 'bash', content: 'exit 0' }} />,
    );
    expect(confirmLeave()).toBe(true);
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'Edited' } });
    await waitFor(() => expect(confirmLeave()).toBe(false));

    const save = () => fireEvent.click(screen.getByRole('button', { name: /save (script|changes)/i }));
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(confirmLeave()).toBe(false);
    await act(async () => settle!.fail(new Error('refused')));
    expect(confirmLeave()).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();

    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    confirm.mockClear();
    await act(async () => settle!.ok());
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('ScriptForm while it saves', () => {
  let settle: { ok: () => void; fail: (err: Error) => void };
  const onSubmit = vi.fn(() => new Promise<void>((ok, fail) => { settle = { ok, fail }; }));
  const values = { name: 'Draft', category: 'Custom', language: 'bash' as const, content: 'exit 0' };
  const saveButton = () => screen.getByRole('button', { name: /save script|saving/i });
  beforeEach(() => {
    onSubmit.mockClear();
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    orgStoreMock.mockReturnValue({ organizations: [], partners: [], sites: [] });
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  });

  it('Cancel waits for the save, and a second save is not sent', async () => {
    const onCancel = vi.fn();
    render(<ScriptForm onSubmit={onSubmit} onCancel={onCancel} defaultValues={values} />);
    fireEvent.click(saveButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => settle.fail(new Error('refused')));
    expect(screen.getByRole('button', { name: 'Cancel' })).not.toHaveAttribute('aria-disabled');
  });

  it('keeps what is typed during the save, says so, and does not leave', async () => {
    const onSaved = vi.fn();
    const onSavedWithMore = vi.fn();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ScriptForm onSubmit={onSubmit} onSaved={onSaved} onSavedWithMore={onSavedWithMore} defaultValues={values} />);
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'First' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('First'), { target: { value: 'Second' } });
    await act(async () => settle.ok());
    expect(onSaved).not.toHaveBeenCalled();
    expect(onSavedWithMore).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('Second')).toBeInTheDocument();
    expect(screen.getByTestId('script-saved-with-more')).toHaveTextContent('What you changed while it was being saved is not saved yet.');
    expect(confirmLeave()).toBe(false);
    // The next save takes it, and then the page may go.
    fireEvent.click(saveButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Second' }));
    await act(async () => settle.ok());
    expect(onSaved).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });

  it('is held while the page does something else with the script', async () => {
    const onCancel = vi.fn();
    render(<ScriptForm onSubmit={onSubmit} onCancel={onCancel} defaultValues={values} held />);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('tells the page of each edit', async () => {
    const onEdit = vi.fn();
    render(<ScriptForm onEdit={onEdit} defaultValues={values} />);
    await act(async () => {});
    onEdit.mockClear();
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'First' } });
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByDisplayValue('First'), { target: { value: 'Second' } });
    expect(onEdit).toHaveBeenCalledTimes(2);
  });
});

describe('ScriptForm after the changes were given up', () => {
  it('no longer asks: the page has asked already', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'o-1' });
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const values = { name: 'Draft', category: 'Custom', language: 'bash' as const, content: 'exit 0' };
    const { rerender } = render(<ScriptForm defaultValues={values} discarded={false} />);
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'Edited' } });
    await waitFor(() => expect(confirmLeave()).toBe(false));
    confirm.mockClear();
    rerender(<ScriptForm defaultValues={values} discarded />);
    expect(confirmLeave()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});

describe('ScriptForm says what it could not read, and keeps what was chosen', () => {
  const stored = { name: 'Draft', category: 'Custom', language: 'powershell' as const, osTypes: ['windows' as const], content: 'echo {{var.nope}}' };
  const variable = { key: 'known', description: null, isSecret: false, ownerScope: 'partner' };
  let variables: () => Response;
  beforeEach(() => {
    variables = () => new Response(JSON.stringify({ data: [variable] }), { status: 200 });
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      (String(url).startsWith('/tenant-variables') ? variables() : new Response(JSON.stringify({ data: [] }), { status: 200 })));
  });

  it('a change of only the operating system is an unsaved change', async () => {
    const onDirtyChange = vi.fn();
    render(<ScriptForm defaultValues={stored} onDirtyChange={onDirtyChange} />);
    expect(confirmLeave()).toBe(true);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Linux' }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    expect(confirmLeave()).toBe(false);
    ask.mockRestore();
  });

  it.each([
    [['windows', 'linux'], 'Windows'],
    [['linux', 'windows'], 'Linux'],
  ])('an operating system of %j switched off and on again (%s) is no change', async (osTypes, name) => {
    const onDirtyChange = vi.fn();
    render(<ScriptForm defaultValues={{ ...stored, osTypes: osTypes as Array<'windows' | 'linux'> }} onDirtyChange={onDirtyChange} />);
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it('variables that could not be read are said to be so, with Retry; then the unknown one is flagged', async () => {
    const works = variables;
    variables = () => new Response('{}', { status: 500 });
    render(<ScriptForm defaultValues={stored} />);
    const notice = await screen.findByTestId('script-variables-unread');
    expect(notice).toHaveTextContent('The variables could not be loaded, so unknown ones in the script are not pointed out.');
    expect(screen.queryByTestId('script-variable-warning')).toBeNull();
    variables = works;
    await act(async () => { fireEvent.click(notice.querySelector('button')!); });
    expect(await screen.findByTestId('script-variable-warning')).toHaveTextContent('nope');
    expect(screen.queryByTestId('script-variables-unread')).toBeNull();
  });

  it('offers the categories of other scripts, and keeps the chosen one when they arrive late', async () => {
    const { rerender } = render(<ScriptForm defaultValues={stored} />);
    const select = screen.getByLabelText('Category') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'Maintenance' } });
    rerender(<ScriptForm defaultValues={stored} categories={['Printers', 'Maintenance']} />);
    expect([...select.options].filter((option) => option.value === 'Maintenance')).toHaveLength(1);
    expect([...select.options].map((option) => option.value)).toContain('Printers');
    expect(select).toHaveValue('Maintenance');
  });

  it('leaves Ctrl+S alone while a dialog is open over the form', () => {
    const { rerender } = render(<><ScriptForm defaultValues={stored} /><div role="dialog" aria-modal="true"><input aria-label="In the dialog" /></div></>);
    const submit = vi.spyOn(HTMLFormElement.prototype, 'requestSubmit').mockImplementation(() => {});
    fireEvent.keyDown(screen.getByLabelText('In the dialog'), { key: 's', ctrlKey: true });
    expect(submit).not.toHaveBeenCalled();
    rerender(<><ScriptForm defaultValues={stored} /></>);
    fireEvent.keyDown(screen.getByLabelText('Category'), { key: 's', ctrlKey: true });
    expect(submit).toHaveBeenCalledTimes(1);
    submit.mockRestore();
  });

  it('shows why a save was refused beside the Save button', () => {
    render(<ScriptForm defaultValues={stored} saveError="A secret cannot be used here" />);
    const alert = screen.getByTestId('script-save-error');
    expect(alert).toHaveTextContent('A secret cannot be used here');
    expect(alert.closest('[role="alert"]')!.parentElement!.parentElement).toContainElement(screen.getByRole('button', { name: 'Save script' }));
  });
});

describe('ScriptForm on a phone', () => {
  // jsdom has no layout: this holds the classes that were measured at 360 px.
  it('the fields of a parameter and of an exit code can get narrower than their content, and the remove buttons keep their width', () => {
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    render(<ScriptForm defaultValues={{
      name: 'Draft', category: 'Custom', language: 'powershell', content: 'exit 0',
      parameters: [{ name: 'token', type: 'string', required: true, source: 'tenantSecret', variableKey: 'vendor_token' }] as never,
      exitCodeSeverityMapping: [{ exitCode: '2', severity: 'high' }] as never,
    }} />);
    for (const label of ['Source', 'Exit code']) {
      const grid = screen.getByText(label, { selector: 'label' }).closest('.grid.flex-1');
      expect(grid, label).toHaveClass('grid-cols-1', 'min-w-0');
      expect(grid!.parentElement!.querySelector('button[data-focus-first]'), label).toHaveClass('shrink-0');
    }
  });
});

describe('ScriptForm: locked choices look locked', () => {
  it('the operating systems of a locked script', () => {
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    render(<ScriptForm readOnly="View only." defaultValues={{ name: 'Draft', category: 'Custom', language: 'bash', osTypes: ['linux'], content: 'exit 0' }} />);
    for (const name of ['Windows', 'macOS', 'Linux']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
      expect(screen.getByRole('button', { name })).toHaveClass('disabled:opacity-50', 'disabled:cursor-not-allowed');
    }
  });
});

describe('ScriptForm asks for the variables only with the right to read them', () => {
  const grant = (resource: string, action: string) => ({ resource, action });
  const signIn = (permissions: unknown) => useAuthStore.setState({ user: { id: 'u-1', permissions } } as never);
  const asked = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/tenant-variables')).length;
  const stored = { name: 'Draft', category: 'Custom', language: 'powershell' as const, content: 'echo {{var.nope}}' };
  const FORBIDDEN = 'You do not have access to the variables, so unknown ones in the script are not pointed out.';
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async (url: string) => new Response(JSON.stringify(
      String(url).startsWith('/tenant-variables') ? { data: [{ key: 'known', description: null, isSecret: false, ownerScope: 'partner' }] }
        : String(url).startsWith('/users/me') ? { id: 'u-1', permissions: useAuthStore.getState().user?.permissions ?? [] } : { data: [] },
    ), { status: 200 }));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('without it: no request, and the page says the same as after a refusal', async () => {
    signIn([grant('scripts', 'read'), grant('scripts', 'write'), grant('variables', 'manage')]);
    render(<ScriptForm defaultValues={stored} />);
    expect(await screen.findByTestId('script-variables-unread')).toHaveTextContent(FORBIDDEN);
    await act(async () => {});
    expect(asked()).toBe(0);
    expect(screen.queryByTestId('script-variable-warning')).toBeNull();
  });

  it('with it: one request; also when the right arrives later', async () => {
    signIn([grant('scripts', 'write')]);
    render(<ScriptForm defaultValues={stored} />);
    await screen.findByTestId('script-variables-unread');
    act(() => signIn([grant('scripts', 'write'), grant('variables', 'read')]));
    expect(await screen.findByTestId('script-variable-warning')).toHaveTextContent('nope');
    expect(screen.queryByTestId('script-variables-unread')).toBeNull();
    expect(asked()).toBe(1);
    // A new list with the same rights is no reason to read again.
    await act(async () => signIn([grant('scripts', 'write'), grant('variables', 'read')]));
    expect(asked()).toBe(1);
  });

  it('an answer that arrives after the right is gone does not come back', async () => {
    let answer: (response: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation((url: string) => (String(url).startsWith('/tenant-variables')
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }))));
    signIn([grant('variables', 'read')]);
    render(<ScriptForm defaultValues={stored} />);
    await waitFor(() => expect(asked()).toBe(1));
    act(() => signIn([grant('scripts', 'write')]));
    await act(async () => answer(new Response(JSON.stringify({ data: [{ key: 'known', isSecret: false }] }), { status: 200 })));
    expect(screen.getByTestId('script-variables-unread')).toHaveTextContent(FORBIDDEN);
    expect(screen.queryByTestId('script-variable-warning')).toBeNull();
  });

  const openMenu = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Variables' }));
    return screen.getByRole('menu', { name: 'Insert a variable' });
  };

  it('the menu of variables says that it loads, until an answer says that there are none', async () => {
    let answer: (response: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation((url: string) => (String(url).startsWith('/tenant-variables')
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }))));
    signIn([grant('scripts', 'write'), grant('variables', 'read')]);
    render(<ScriptForm defaultValues={stored} />);
    await waitFor(() => expect(asked()).toBe(1));
    const menu = openMenu();
    expect(menu).toHaveAccessibleDescription('Loading…');
    await act(async () => answer(new Response(JSON.stringify({ data: [] }), { status: 200 })));
    expect(menu).toHaveAccessibleDescription('No variables yet.');
  });

  it('the menu of variables says that it loads while the rights are not known', async () => {
    signIn(undefined);
    render(<ScriptForm defaultValues={stored} />);
    expect(openMenu()).toHaveAccessibleDescription('Loading…');
    expect(asked()).toBe(0);
  });

  it('the menu of variables says why there is none when they could not be read', async () => {
    signIn([grant('scripts', 'write')]);
    render(<ScriptForm defaultValues={stored} />);
    await screen.findByTestId('script-variables-unread');
    expect(openMenu()).toHaveAccessibleDescription(FORBIDDEN);
    // The right arrives: it is read now, and nobody knows yet.
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    await act(async () => signIn([grant('scripts', 'write'), grant('variables', 'read')]));
    expect(screen.getByRole('menu')).toHaveAccessibleDescription('Loading…');
  });

  it('the menu of variables says that it loads while a failed read is tried again', async () => {
    fetchWithAuthMock.mockImplementation(async () => new Response('{}', { status: 500 }));
    signIn([grant('scripts', 'write'), grant('variables', 'read')]);
    render(<ScriptForm defaultValues={stored} />);
    const notice = await screen.findByTestId('script-variables-unread');
    const menu = openMenu();
    expect(menu).toHaveAccessibleDescription('The variables could not be loaded, so unknown ones in the script are not pointed out.');
    let answer: (response: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(within(notice).getByRole('button'));
    expect(menu).toHaveAccessibleDescription('Loading…');
    await act(async () => answer(new Response('{}', { status: 500 })));
    expect(menu).toHaveAccessibleDescription(/^The variables could not be loaded/);
  });

  it('while the rights are not known it waits; when they do not come, the server decides', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signIn(undefined);
    render(<ScriptForm defaultValues={stored} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(asked()).toBe(0);
    expect(screen.queryByTestId('script-variables-unread')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(asked()).toBe(1);
  });
});
