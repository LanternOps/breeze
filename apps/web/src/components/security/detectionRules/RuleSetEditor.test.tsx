import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { YARA_BUILTIN_RULE_SET_ID } from '@breeze/shared';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '@/stores/auth';
import { confirmLeave } from '@/lib/unsavedWork';
import RuleSetEditor, { type EditorTab } from './RuleSetEditor';
import { giveTabsRoom } from '../../../testUtils/tabWidths';

const json = (status: number, payload: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }) as unknown as Response;

const RULE = {
  id: 'r1',
  name: 'bad_rule',
  source: 'rule bad_rule { condition: true }',
  severity: 'high',
  tags: ['ioc'],
  enabled: true,
  compileError: null,
  createdAt: '2026-10-20T00:00:00.000Z',
  updatedAt: '2026-10-20T00:00:00.000Z',
};

function setDetail(over: Record<string, unknown> = {}) {
  return {
    id: 'set-1',
    orgId: 'org-a',
    partnerId: null,
    name: 'Org set',
    description: null,
    source: 'custom',
    isBuiltin: false,
    enabled: true,
    autoQuarantine: false,
    currentVersion: 2,
    publishedVersion: 2,
    publishedSha256: null,
    publishedAt: null,
    publishedEngine: null,
    stale: false,
    ruleCount: 1,
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    rules: [RULE],
    ...over,
  };
}

let current = setDetail();
let mutationResponse: Response = json(200, {});

function routeFetch() {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') return json(200, { data: current });
    return mutationResponse;
  });
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const noop = () => {};

const signIn = (permissions: string[], over: object = {}) => useAuthStore.setState({
  user: { id: 'u', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })), ...over },
} as never);
beforeEach(() => signIn(['devices:read', 'devices:write', 'devices:execute']));

function renderEditor(tab: EditorTab = 'rules') {
  return render(
    <RuleSetEditor setId={current.id} tab={tab} onTabChange={noop} onImported={() => {}} onChanged={noop} onDeleted={noop} />,
  );
}

async function editAndSave() {
  fireEvent.click(screen.getByTestId('rule-edit-r1'));
  fireEvent.change(screen.getByTestId('rule-editor-source'), { target: { value: 'rule bad_rule { condition: tru }' } });
  fireEvent.click(screen.getByTestId('rule-editor-save'));
  await settle();
}

const successToasts = () => showToast.mock.calls.filter(([t]) => t.type === 'success');
const warningToasts = () => showToast.mock.calls.filter(([t]) => t.type === 'warning');

giveTabsRoom();

describe('RuleSetEditor publish outcome (W04-3, Review Focus #1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    current = setDetail();
    routeFetch();
  });

  it('an unpublishable rule edit shows no success toast, one warning, the inline error with its line, and the banner', async () => {
    mutationResponse = json(200, {
      data: { id: 'r1' },
      publish: {
        published: false,
        version: 2,
        currentVersion: 3,
        stale: true,
        errors: [{ ruleId: 'r1', name: 'bad_rule', code: 'compile', message: 'syntax error', line: 3 }],
      },
    });
    renderEditor();
    await settle();
    current = setDetail({ stale: true, currentVersion: 3, rules: [{ ...RULE, compileError: 'compile: syntax error' }] });
    await editAndSave();

    expect(successToasts()).toHaveLength(0);
    expect(warningToasts()).toHaveLength(1);
    expect(screen.getByTestId('rule-error-r1').textContent).toMatch(/line 3/i);
    expect(screen.getByTestId('rule-error-r1').textContent).toContain('syntax error');
    expect(screen.getByTestId('rule-set-publish-banner')).toBeInTheDocument();
    // The PATCH went to the rule route with the edited source.
    const patch = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(patch?.[0]).toBe('/security/yara/rules/r1');
  });

  it('a pre-check outage shows the checker-unavailable banner and claims no per-rule errors', async () => {
    mutationResponse = json(200, {
      data: { id: 'r1' },
      publish: { published: false, version: 2, currentVersion: 3, stale: true, errors: [], precheckUnavailable: true },
    });
    renderEditor();
    await settle();
    await editAndSave();

    expect(successToasts()).toHaveLength(0);
    expect(screen.getByTestId('rule-set-publish-banner').textContent).toMatch(
      /YARA compiler is unavailable on this server/i,
    );
    expect(screen.queryByTestId('rule-error-r1')).toBeNull();
  });

  it('a set left unpublished by a missing compiler reloads as "compiler unavailable", not "Has errors" (#10306)', async () => {
    current = setDetail({ stale: true, staleReason: 'checker_unavailable', publishedVersion: 0 });
    renderEditor();
    await settle();

    const banner = screen.getByTestId('rule-set-publish-banner').textContent ?? '';
    expect(banner).toMatch(/YARA compiler is unavailable on this server/i);
    expect(banner).not.toMatch(/fix the errors/i);
    expect(screen.getByTestId('rule-set-badge-checker-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-badge-errors')).toBeNull();
    expect(screen.queryByTestId('rule-error-r1')).toBeNull();
  });

  it('a stale set whose rules failed to compile still reads "Has errors"', async () => {
    current = setDetail({ stale: true, staleReason: 'errors', rules: [{ ...RULE, compileError: 'compile: x' }] });
    renderEditor();
    await settle();

    expect(screen.getByTestId('rule-set-badge-errors')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-badge-checker-unavailable')).toBeNull();
    expect(screen.getByTestId('rule-set-publish-banner').textContent).toMatch(/fix the errors/i);
  });

  it('a clean publish toasts the success copy and shows no banner', async () => {
    mutationResponse = json(200, {
      data: { id: 'r1' },
      publish: { published: true, version: 3, currentVersion: 3, stale: false, errors: [] },
    });
    renderEditor();
    await settle();
    current = setDetail({ currentVersion: 3, publishedVersion: 3 });
    await editAndSave();

    expect(successToasts()).toHaveLength(1);
    expect(successToasts()[0][0].message).toMatch(/published as version 3/i);
    expect(warningToasts()).toHaveLength(0);
    expect(screen.queryByTestId('rule-set-publish-banner')).toBeNull();
  });

  it('a stale set loaded from the server shows the persistent banner and the stored error text', async () => {
    current = setDetail({ stale: true, rules: [{ ...RULE, compileError: 'compile: unknown identifier' }] });
    renderEditor();
    await settle();

    expect(screen.getByTestId('rule-set-publish-banner').textContent).toMatch(/version 2/);
    expect(screen.getByTestId('rule-error-r1').textContent).toContain('unknown identifier');
  });

  it('the built-in set is read-only but its rule source is viewable', async () => {
    current = setDetail({ id: YARA_BUILTIN_RULE_SET_ID, orgId: null, isBuiltin: true, source: 'builtin' });
    renderEditor();
    await settle();

    expect(screen.queryByTestId('rule-add')).toBeNull();
    expect(screen.queryByTestId('rule-edit-r1')).toBeNull();
    expect(screen.queryByTestId('rule-delete-r1')).toBeNull();
    expect(screen.queryByTestId('rule-set-delete')).toBeNull();
    expect(screen.queryByTestId('rule-set-toggle-enabled')).toBeNull();
    expect(screen.queryByTestId('rule-set-toggle-auto-quarantine')).toBeNull();
    expect(screen.queryByTestId('rule-set-tab-import')).toBeNull();
    fireEvent.click(screen.getByTestId('rule-view-r1'));
    expect(screen.getByTestId('rule-source-r1').textContent).toContain('condition: true');
  });

  it('says beside the switch what auto-quarantine does', async () => {
    renderEditor();
    await settle();
    expect(screen.getByText(/Move matching files to quarantine on every device/)).toBeInTheDocument();
    expect(screen.getByTestId('rule-set-toggle-auto-quarantine')).toHaveAccessibleDescription(/Move matching files to quarantine/);
  });

  it('a 403 AUTO_QUARANTINE_EXECUTE_REQUIRED toggle shows the friendly copy', async () => {
    mutationResponse = json(403, { error: 'raw server text', code: 'AUTO_QUARANTINE_EXECUTE_REQUIRED' });
    renderEditor();
    await settle();
    fireEvent.click(screen.getByTestId('rule-set-toggle-auto-quarantine'));
    await settle();

    const errors = showToast.mock.calls.filter(([t]) => t.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0][0].message).toMatch(/devices:execute/);
    expect(errors[0][0].message).not.toBe('raw server text');
    const patch = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ autoQuarantine: true });
  });

  it('a failed refresh after a save says the view may be out of date and offers Retry', async () => {
    mutationResponse = json(200, {
      data: { id: 'r1' },
      publish: { published: true, version: 3, currentVersion: 3, stale: false, errors: [] },
    });
    renderEditor();
    await settle();
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) =>
      !init?.method || init.method === 'GET' ? json(500, { error: 'boom' }) : mutationResponse,
    );
    await editAndSave();

    expect(screen.getByTestId('rule-set-refresh-error')).toBeInTheDocument();
    routeFetch();
    fireEvent.click(screen.getByTestId('rule-set-refresh-retry'));
    await settle();
    expect(screen.queryByTestId('rule-set-refresh-error')).toBeNull();
  });

  it('deleting the last enabled rule (row 7) warns that devices no longer scan with the set — no success toast', async () => {
    mutationResponse = json(200, {
      success: true,
      publish: { published: false, version: 0, currentVersion: 4, stale: false, errors: [] },
    });
    renderEditor();
    await settle();
    current = setDetail({ rules: [], ruleCount: 0, publishedVersion: 0 });
    fireEvent.click(screen.getByTestId('rule-delete-r1'));
    fireEvent.click(screen.getByTestId('rule-set-confirm-delete'));
    await settle();

    expect(successToasts()).toHaveLength(0);
    expect(warningToasts()).toHaveLength(1);
    expect(warningToasts()[0][0].message).toMatch(/no longer scan/i);
    expect(screen.getByTestId('rule-set-publish-banner').textContent).toMatch(/no longer scan/i);
  });

  it('disabling a published set toasts that devices do not use it', async () => {
    mutationResponse = json(200, {
      data: { ...setDetail(), enabled: false },
      publish: { published: true, version: 3, currentVersion: 3, stale: false, errors: [] },
    });
    renderEditor();
    await settle();
    fireEvent.click(screen.getByTestId('rule-set-toggle-enabled'));
    await settle();

    expect(successToasts().map(([t]) => t.message)).toEqual([expect.stringMatching(/disabled, so devices do not use it/)]);
    const patch = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ enabled: false });
  });

  it('a rename (metadata-only PATCH, no publish) says Saved', async () => {
    mutationResponse = json(200, { data: { ...setDetail(), name: 'Renamed' } });
    renderEditor();
    await settle();
    fireEvent.click(screen.getByTestId('rule-set-edit-details'));
    fireEvent.change(screen.getByTestId('rule-set-name-input'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();

    expect(successToasts().map(([t]) => t.message)).toEqual(['Saved']);
  });
});

describe('RuleSetEditor Sweep now (#6263 W05 PR C)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    current = setDetail();
    routeFetch();
  });

  // #10080: the reason is visible text tied to the button, not a hover-only title.
  const expectVisibleReason = (button: HTMLButtonElement, pattern: RegExp) => {
    const reason = screen.getByTestId('rule-set-sweep-now-disabled-reason');
    expect(reason.textContent).toMatch(pattern);
    expect(reason.id).not.toBe('');
    expect(button.getAttribute('aria-describedby')).toBe(reason.id);
  };

  it('is disabled for a set that was never published, with the reason shown next to it', async () => {
    current = setDetail({ publishedVersion: 0 });
    renderEditor();
    await settle();
    const button = screen.getByTestId('rule-set-sweep-now') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expectVisibleReason(button, /publish this rule set/i);
  });

  it('is disabled for a disabled set, with the reason shown next to it', async () => {
    current = setDetail({ enabled: false });
    renderEditor();
    await settle();
    const button = screen.getByTestId('rule-set-sweep-now') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expectVisibleReason(button, /enable this rule set/i);
  });

  it('opens the sweep dialog for a published, enabled set (built-in sets too)', async () => {
    current = setDetail({ isBuiltin: true, orgId: null });
    renderEditor();
    await settle();
    const button = screen.getByTestId('rule-set-sweep-now') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByTestId('rule-set-sweep-now-disabled-reason')).toBeNull();
    expect(button.hasAttribute('aria-describedby')).toBe(false);
    fireEvent.click(button);
    expect(screen.getByTestId('sweep-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-dialog-detect-only')).toBeInTheDocument();
    // The dialog sweeps exactly this set.
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByTestId('sweep-dialog-next'));
      await settle();
    }
    const preview = fetchWithAuth.mock.calls.find(([u]) => u === '/security/sweeps/preview');
    expect(JSON.parse((preview![1] as RequestInit).body as string).ruleSetIds).toEqual([current.id]);
  });
});

describe('The name and the description of a rule set', () => {
  const patches = () => fetchWithAuth.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')
    .map(([url, init]) => [url, JSON.parse((init as RequestInit).body as string)]);
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const openForm = async () => {
    renderEditor();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Edit name and description' }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    current = setDetail({ description: 'Old text' });
    mutationResponse = json(200, { data: { ...setDetail(), description: 'New text' } });
    routeFetch();
  });

  it('a changed description is sent alone, said, and shown', async () => {
    await openForm();
    expect(screen.getByLabelText('Description (optional)')).toHaveValue('Old text');
    type('rule-set-description-input', '  New text ');
    current = setDetail({ description: 'New text' });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(patches()).toEqual([['/security/yara/rule-sets/set-1', { description: 'New text' }]]);
    expect(successToasts()).toHaveLength(1);
    expect(screen.queryByTestId('rule-set-description-input')).toBeNull();
    expect(screen.getByText('New text')).toBeInTheDocument();
  });

  it('a description can be taken away', async () => {
    await openForm();
    type('rule-set-description-input', '');
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(patches()).toEqual([['/security/yara/rule-sets/set-1', { description: '' }]]);
  });

  it('the typed text stays when the save fails', async () => {
    mutationResponse = json(500, { error: 'boom' });
    await openForm();
    type('rule-set-description-input', 'New text');
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(screen.getByTestId('rule-set-description-input')).toHaveValue('New text');
    expect(successToasts()).toHaveLength(0);
  });

  it('text that someone else saved meanwhile is not written over by a change of the name', async () => {
    await openForm();
    type('rule-set-name-input', 'New name');
    // Another change reads the set again while the form is open.
    current = setDetail({ description: 'Text of a colleague' });
    fireEvent.click(screen.getByTestId('rule-set-toggle-enabled'));
    await settle();
    expect(screen.getByTestId('rule-set-name-input')).toHaveValue('New name');
    fetchWithAuth.mockClear();
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(patches()).toEqual([['/security/yara/rule-sets/set-1', { name: 'New name' }]]);
  });

  it('a set without a name cannot be saved', async () => {
    await openForm();
    type('rule-set-name-input', '  ');
    expect(screen.getByTestId('rule-set-details-save')).toBeDisabled();
  });

  it.each([
    ['devices:write is missing', ['devices:read'], {}, {}, /do not have permission/],
    ['it is for all organizations', ['devices:read', 'devices:write'], { canManagePartnerWide: false }, { orgId: null, partnerId: 'p' }, /all organizations/],
  ])('offers no change when %s, and says why', async (_why, permissions, user, set, reason) => {
    signIn(permissions, user);
    current = setDetail(set);
    renderEditor();
    await settle();
    for (const id of ['rule-set-edit-details', 'rule-set-toggle-enabled', 'rule-set-delete', 'rule-add', 'rule-set-tab-import']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.getByTestId('rule-set-readonly')).toHaveTextContent(reason);
    expect(screen.queryByTestId('rule-set-tab-test') !== null).toBe(permissions.includes('devices:write'));
    // Starting a sweep runs scans on devices.
    expect(screen.queryByTestId('rule-set-sweep-now')).toBeNull();
  });

  it('the fields take no text while they are being saved', async () => {
    await openForm();
    type('rule-set-description-input', 'New text');
    let answer!: (r: Response) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((r) => { answer = r; }));
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    expect(screen.getByTestId('rule-set-name-input')).toHaveAttribute('readonly');
    expect(screen.getByTestId('rule-set-description-input')).toHaveAttribute('readonly');
    await act(async () => answer(json(500, { error: 'boom' })));
    await settle();
    expect(screen.getByTestId('rule-set-description-input')).not.toHaveAttribute('readonly');
  });

  it('an older read of the set does not replace a newer one', async () => {
    renderEditor();
    await settle();
    const answers: ((r: Response) => void)[] = [];
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? Promise.resolve(mutationResponse) : new Promise<Response>((r) => { answers.push(r); }));
    // Two changes, each followed by its own read.
    fireEvent.click(screen.getByTestId('rule-set-toggle-enabled'));
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    fireEvent.change(screen.getByTestId('rule-editor-source'), { target: { value: 'rule bad_rule { condition: false }' } });
    fireEvent.click(screen.getByTestId('rule-editor-save'));
    await settle();
    expect(answers).toHaveLength(2);
    await act(async () => answers[1]!(json(200, { data: setDetail({ description: 'Newer text' }) })));
    await act(async () => answers[0]!(json(200, { data: setDetail({ description: 'Older text' }) })));
    await settle();
    expect(screen.getByText('Newer text')).toBeInTheDocument();
  });

  it.each([[true, 'Auto-quarantine is on.'], [false, 'Auto-quarantine is off.']])(
    'someone who may not change the set still sees whether auto-quarantine is on (%s)', async (autoQuarantine, text) => {
      signIn(['devices:read', 'devices:execute']);
      current = setDetail({ autoQuarantine });
      renderEditor();
      await settle();
      expect(screen.queryByTestId('rule-set-toggle-auto-quarantine')).toBeNull();
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.getByTestId('rule-set-sweep-now')).toBeEnabled();
    });

  it('without devices:execute, the rules of a set with auto-quarantine cannot be changed, and it says why', async () => {
    signIn(['devices:read', 'devices:write']);
    current = setDetail({ autoQuarantine: true });
    renderEditor('import');
    await settle();
    for (const id of ['rule-add', 'rule-edit-r1', 'rule-delete-r1', 'rule-set-tab-import']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.getByTestId('rule-set-readonly')).toHaveTextContent(/auto-quarantine.*devices:execute/i);
    // What stays possible: the name, and switching auto-quarantine off.
    expect(screen.getByTestId('rule-set-edit-details')).toBeInTheDocument();
    expect(screen.getByTestId('rule-set-toggle-auto-quarantine')).toBeEnabled();
  });

  it('without devices:execute, auto-quarantine cannot be switched on, and it says why', async () => {
    signIn(['devices:read', 'devices:write']);
    renderEditor();
    await settle();
    expect(screen.getByTestId('rule-set-toggle-auto-quarantine')).toBeDisabled();
    expect(screen.getByTestId('rule-set-toggle-auto-quarantine')).toHaveAccessibleDescription(/needs the devices:execute permission/);
    expect(screen.getByTestId('rule-add')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-readonly')).toBeNull();
  });

  it('a link to a tab that the person cannot use shows the rules', async () => {
    signIn(['devices:read']);
    renderEditor('import');
    await settle();
    expect(screen.getByTestId('rule-set-tab-rules')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('bad_rule')).toBeInTheDocument();
  });
});

describe('The tab strip of a rule set', () => {
  it('moves with the keyboard, and the panel carries the name of its tab', async () => {
    vi.clearAllMocks();
    current = setDetail();
    routeFetch();
    const onTabChange = vi.fn();
    const editor = (tab: 'rules' | 'import') => (
      <RuleSetEditor setId={current.id} tab={tab} onTabChange={onTabChange} onImported={() => {}} onChanged={noop} onDeleted={noop} />
    );
    const { rerender } = render(editor('rules'));
    await settle();
    expect(screen.getByRole('tablist', { name: current.name })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Rules' })).toContainElement(screen.getByTestId('rule-add'));
    screen.getByTestId('rule-set-tab-rules').focus();
    fireEvent.keyDown(screen.getByTestId('rule-set-tab-rules'), { key: 'ArrowRight' });
    expect(onTabChange).toHaveBeenLastCalledWith('import');
    // The page decides: the focus moves with the tab that it shows.
    expect(screen.getByTestId('rule-set-tab-rules')).toHaveFocus();
    rerender(editor('import'));
    expect(screen.getByTestId('rule-set-tab-import')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('rule-set-tab-import'), { key: 'End' });
    expect(onTabChange).toHaveBeenLastCalledWith('test');
  });
});

describe('A saved change, before the set was read again', () => {
  const PUBLISHED = { published: true, version: 3, currentVersion: 3, stale: false, errors: [] };
  const SAVED = 'rule bad_rule { condition: false }';
  const OTHER = { ...RULE, id: 'r2', name: 'other_rule' };
  const source = () => screen.queryByTestId('rule-editor-source');
  let reads: ((r: Response) => void)[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    current = setDetail({ rules: [RULE, OTHER] });
    mutationResponse = json(200, { data: { id: 'r1' }, publish: PUBLISHED });
    routeFetch();
    reads = [];
  });

  /** From here on a change is answered and a read is held. */
  const holdReads = () => fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
    !init?.method || init.method === 'GET' ? new Promise<Response>((r) => { reads.push(r); }) : Promise.resolve(mutationResponse));
  const answerRead = async (answer: Response) => {
    await act(async () => reads.at(-1)!(answer));
    await settle();
  };
  const saveRule = async () => {
    renderEditor();
    await settle();
    holdReads();
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    fireEvent.change(source()!, { target: { value: SAVED } });
    fireEvent.click(screen.getByTestId('rule-editor-save'));
    await settle();
    expect(reads).toHaveLength(1);
  };
  const withSaved = () => json(200, { data: setDetail({ rules: [{ ...RULE, source: SAVED }, OTHER] }) });

  it('the window of the rule is gone, the change is said, and a link asks nothing', async () => {
    await saveRule();
    expect(source()).toBeNull();
    expect(successToasts()).toHaveLength(1);
    const ask = vi.spyOn(window, 'confirm');
    expect(confirmLeave()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('a read that fails says so on the page, and the window stays closed', async () => {
    await saveRule();
    expect(source()).toBeNull();
    // Also when it waited to be opened again: the list still has the old text.
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    await answerRead(json(500, { error: 'boom' }));
    expect(screen.getByTestId('rule-set-refresh-error')).toBeInTheDocument();
    expect(source()).toBeNull();
    // Retry brings the saved text, and the window waits for that too.
    fireEvent.click(screen.getByTestId('rule-set-refresh-retry'));
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    expect(source()).toBeNull();
    await answerRead(withSaved());
    expect(source()).toHaveValue(SAVED);
  });

  it('the same rule, opened again, waits for the read and shows what was saved', async () => {
    await saveRule();
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    await settle();
    expect(source()).toBeNull();
    await answerRead(withSaved());
    expect(source()).toHaveValue(SAVED);
  });

  it('a sweep that is started meanwhile is not covered by the window that waited', async () => {
    await saveRule();
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    fireEvent.click(screen.getByTestId('rule-set-sweep-now'));
    await answerRead(withSaved());
    expect(source()).toBeNull();
  });

  it('another rule opens at once and keeps its window when the read comes', async () => {
    await saveRule();
    fireEvent.click(screen.getByTestId('rule-edit-r1'));
    fireEvent.click(screen.getByTestId('rule-edit-r2'));
    expect(screen.getByTestId('rule-editor-name')).toHaveValue('other_rule');
    await answerRead(withSaved());
    expect(screen.getByTestId('rule-editor-name')).toHaveValue('other_rule');
  });

  it('a change that the server refuses keeps the window and its text', async () => {
    mutationResponse = json(500, { error: 'boom' });
    renderEditor();
    await settle();
    await editAndSave();
    expect(source()).toHaveValue('rule bad_rule { condition: tru }');
    expect(screen.getByTestId('rule-editor-save')).toBeEnabled();
  });

  it('the form of the name closes too, and opens again with what was saved', async () => {
    mutationResponse = json(200, { data: setDetail({ name: 'New name' }) });
    renderEditor();
    await settle();
    holdReads();
    fireEvent.click(screen.getByTestId('rule-set-edit-details'));
    fireEvent.change(screen.getByTestId('rule-set-name-input'), { target: { value: 'New name' } });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(screen.queryByTestId('rule-set-name-input')).toBeNull();
    expect(successToasts()).toHaveLength(1);
    expect(screen.getByTestId('rule-set-toggle-enabled')).toBeEnabled();
    fireEvent.click(screen.getByTestId('rule-set-edit-details'));
    await settle();
    expect(screen.queryByTestId('rule-set-name-input')).toBeNull();
    await answerRead(json(200, { data: setDetail({ name: 'New name' }) }));
    expect(screen.getByTestId('rule-set-name-input')).toHaveValue('New name');
  });
});

describe('The rules on a small screen', () => {
  it('stand in a part that scrolls sideways, has a name and takes the focus', async () => {
    vi.clearAllMocks();
    current = setDetail();
    routeFetch();
    renderEditor();
    await settle();
    const part = screen.getByRole('region', { name: 'Rules' });
    expect(part).toContainElement(screen.getByTestId('rule-delete-r1'));
    expect(part).toHaveAttribute('tabindex', '0');
    expect(part).toHaveClass('overflow-x-auto');
  });

  // jsdom has no layout: the classes stand for it.
  it('a long line of a rule scrolls in its own box and asks the table for no width', async () => {
    vi.clearAllMocks();
    current = setDetail();
    routeFetch();
    renderEditor();
    await settle();
    fireEvent.click(screen.getByTestId('rule-view-r1'));
    expect(screen.getByTestId('rule-source-r1')).toHaveClass('w-0', 'min-w-full', 'overflow-auto');
    // The keyboard scrolls it, which not every browser offers by itself.
    expect(screen.getByRole('group', { name: 'bad_rule' })).toBe(screen.getByTestId('rule-source-r1'));
    expect(screen.getByTestId('rule-source-r1')).toHaveAttribute('tabindex', '0');
  });
});

describe('The focus after the form of the name', () => {
  const pencil = () => screen.getByTestId('rule-set-edit-details');
  const openForm = async () => {
    renderEditor();
    await settle();
    pencil().focus();
    fireEvent.click(pencil());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    current = setDetail();
    mutationResponse = json(200, { data: setDetail({ name: 'New name' }) });
    routeFetch();
  });

  it('is in the field for the name when the form opens, and stays where the person goes', async () => {
    await openForm();
    expect(screen.getByTestId('rule-set-name-input')).toHaveFocus();
    screen.getByTestId('rule-set-description-input').focus();
    fireEvent.change(screen.getByTestId('rule-set-description-input'), { target: { value: 'Text' } });
    expect(screen.getByTestId('rule-set-description-input')).toHaveFocus();
  });

  it('stays where the person went when the form opens late, after the set was read again', async () => {
    await openForm();
    fireEvent.change(screen.getByTestId('rule-set-name-input'), { target: { value: 'New name' } });
    let answer!: (r: Response) => void;
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PATCH'
      ? mutationResponse : new Promise<Response>((resolve) => { answer = resolve; })));
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    fireEvent.click(pencil());
    expect(screen.queryByTestId('rule-set-name-input')).toBeNull();
    screen.getByTestId('rule-view-r1').focus();
    answer(json(200, { data: setDetail({ name: 'New name' }) }));
    await settle();
    expect(screen.getByTestId('rule-set-name-input')).toBeInTheDocument();
    expect(screen.getByTestId('rule-view-r1')).toHaveFocus();
  });

  it('is on the pencil after Cancel, and after Save with nothing changed', async () => {
    await openForm();
    fireEvent.click(screen.getByTestId('rule-set-details-cancel'));
    expect(pencil()).toHaveFocus();
    fireEvent.click(pencil());
    screen.getByTestId('rule-set-details-save').focus();
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    expect(pencil()).toHaveFocus();
  });

  it('is on the pencil after Save, and stays there when the set was read again', async () => {
    await openForm();
    fireEvent.change(screen.getByTestId('rule-set-name-input'), { target: { value: 'New name' } });
    current = setDetail({ name: 'New name' });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(screen.getByRole('heading', { name: 'New name' })).toBeInTheDocument();
    expect(pencil()).toHaveFocus();
  });

  it('stays in the form when the save is refused, and where the person went while it ran', async () => {
    mutationResponse = json(500, { error: 'boom' });
    await openForm();
    fireEvent.change(screen.getByTestId('rule-set-name-input'), { target: { value: 'New name' } });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    await settle();
    expect(screen.getByTestId('rule-set-name-input')).toHaveFocus();

    mutationResponse = json(200, { data: setDetail({ name: 'New name' }) });
    fireEvent.click(screen.getByTestId('rule-set-details-save'));
    screen.getByTestId('rule-view-r1').focus();
    await settle();
    expect(screen.queryByTestId('rule-set-name-input')).toBeNull();
    expect(screen.getByTestId('rule-view-r1')).toHaveFocus();
  });

  it('is not taken by the pencil when the page opens', async () => {
    renderEditor();
    await settle();
    expect(pencil()).not.toHaveFocus();
  });
});
