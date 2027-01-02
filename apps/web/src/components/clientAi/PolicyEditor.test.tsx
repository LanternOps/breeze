import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PolicyEditor, { testPattern } from './PolicyEditor';
import { fetchWithAuth } from '../../stores/auth';

const auth = vi.hoisted(() => ({ state: {} as { user?: { permissions?: { resource: string; action: string }[] } } }));
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select(auth.state), fetchWithAuth: vi.fn() }));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_ID = '0c0c0c0c-1111-4222-8333-444455556666';
const USER_1 = 'beefbeef-1111-4222-8333-444455556666';

// Plan-1 getOrgPolicy defaults (admin.test.ts fixture).
const DEFAULT_POLICY = {
  orgId: ORG_ID,
  enabled: false,
  userAccess: 'all',
  selectedUserIds: [],
  allowedProviders: ['anthropic'],
  writeMode: 'readwrite',
  dlpConfig: {},
  dailyBudgetCents: null,
  monthlyBudgetCents: null,
  perUserMessagesPerMinute: 10,
  orgMessagesPerHour: 500,
  retentionDays: null,
  branding: {},
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function mockApi(policy: unknown = DEFAULT_POLICY) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === `/client-ai/admin/orgs/${ORG_ID}/policy` && !init?.method) {
      return makeJsonResponse({ policy });
    }
    if (url === `/client-ai/admin/orgs/${ORG_ID}/policy` && init?.method === 'PUT') {
      return makeJsonResponse({ policy });
    }
    if (url === `/client-ai/admin/orgs/${ORG_ID}/users` && !init?.method) {
      return makeJsonResponse({
        data: [{ id: USER_1, email: 'a@contoso.com', name: 'A', lastLoginAt: null }],
      });
    }
    if (url === `/ai/models/orgs/${ORG_ID}/assignments`) {
      return makeJsonResponse({
        orgId: ORG_ID,
        offerings: [],
        surfaces: [{ surface: 'office_chat', effective: { defaultOfferingId: null, defaultSource: 'none' } }],
      });
    }
    if (url.startsWith(`/client-ai/admin/orgs/${ORG_ID}/policy/transcript-retention-preview?`)) {
      return makeJsonResponse(preview);
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 500);
  });
}
let preview: unknown = { eligible: 3, capped: false, enforced: false };
const previewUrls = () =>
  fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/transcript-retention-preview'));

describe('PolicyEditor', () => {
  const putCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
  const change = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it('says the users could not be read, and Retry keeps the edits', async () => {
    mockApi({ ...DEFAULT_POLICY, userAccess: 'selected' });
    const answer = fetchMock.getMockImplementation()!;
    let failUsers = true;
    fetchMock.mockImplementation(async (input, init) =>
      failUsers && String(input).endsWith('/users') ? makeJsonResponse({}, false, 500) : answer(input, init));
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    expect(await screen.findByTestId('ai-office-policy-users-error')).toBeInTheDocument();
    expect(screen.queryByText(/No users have signed in/)).toBeNull();

    change('ai-office-policy-org-rate', '70');
    failUsers = false;
    fireEvent.click(screen.getByTestId('ai-office-policy-users-error-retry'));
    expect(await screen.findByText('a@contoso.com')).toBeInTheDocument();
    expect(screen.getByTestId('ai-office-policy-org-rate')).toHaveValue(70);
  });

  it('names the organization it changes', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith('/policy') && !init?.method
        ? makeJsonResponse({ policy: DEFAULT_POLICY, orgName: 'Contoso Accounting' })
        : answer(input, init));
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    expect(await screen.findByTestId('ai-office-policy-title')).toHaveTextContent('Policy for Contoso Accounting');
  });

  it.each([
    ['ai-office-policy-per-user-rate', '0', 'perUserRate', '600'],
    ['ai-office-policy-per-user-rate', '', 'perUserRate', '600'],
    ['ai-office-policy-org-rate', '100001', 'orgRate', '100,000'],
    ['ai-office-policy-daily-budget', '-5', 'dailyBudget', '21,474,836.47'],
    ['ai-office-policy-monthly-budget', '1.005', 'monthlyBudget', '21,474,836.47'],
    ['ai-office-policy-retention', '3651', 'retentionDays', '3,650'],
  ])('refuses %s = "%s" with the allowed range and sends nothing', async (field, value, key, max) => {
    mockApi({ ...DEFAULT_POLICY, dailyBudgetCents: 100, monthlyBudgetCents: 100, retentionDays: 30 });
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await screen.findByTestId('ai-office-policy-editor');
    change(field, value);
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));
    expect(await screen.findByTestId(`ai-office-policy-${key}-error`)).toHaveTextContent(max);
    await waitFor(() => expect(screen.getByTestId(field)).toHaveFocus());
    expect(screen.getByTestId(field)).toHaveAttribute('aria-invalid', 'true');
    expect(putCalls()).toHaveLength(0);
    change(field, '20');
    expect(screen.queryByTestId(`ai-office-policy-${key}-error`)).toBeNull();
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
  });

  it('asks before unsaved edits are left, and not once they are saved', async () => {
    mockApi();
    const onDirtyChange = vi.fn();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} onDirtyChange={onDirtyChange} />);
    await screen.findByTestId('ai-office-policy-editor');
    const leave = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(leave()).toBe(false);

    change('ai-office-policy-org-rate', '70');
    expect(leave()).toBe(true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByTestId('ai-office-policy-save'));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(leave()).toBe(false);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a user taken out and chosen again is no unsaved edit', async () => {
    mockApi({ ...DEFAULT_POLICY, userAccess: 'selected', selectedUserIds: [USER_1, 'other-user'] });
    const onDirtyChange = vi.fn();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} onDirtyChange={onDirtyChange} />);
    fireEvent.click(await screen.findByTestId(`ai-office-policy-user-${USER_1}`));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId(`ai-office-policy-user-${USER_1}`));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('saves the exact putPolicySchema payload', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('ai-office-policy-enabled'), { target: { value: 'true' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-writemode'), { target: { value: 'readonly' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-writeapproval'), {
      target: { value: 'allow_auto' },
    });
    fireEvent.change(screen.getByTestId('ai-office-policy-monthly-budget'), { target: { value: '25.00' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-ssn'), { target: { value: 'block' } });
    fireEvent.click(screen.getByTestId('ai-office-policy-dlp-add-rule'));
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-name-0'), { target: { value: 'Project codes' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-pattern-0'), { target: { value: 'PRJ-\\d{4}' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-action-0'), { target: { value: 'block' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-brand-name'), { target: { value: 'Lantern IT' } });
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true)
    );
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(String(putCall![0])).toBe(`/client-ai/admin/orgs/${ORG_ID}/policy`);
    const body = JSON.parse(String(putCall![1]!.body));
    expect(body).toEqual({
      enabled: true,
      userAccess: 'all',
      selectedUserIds: [],
      writeMode: 'readonly',
      writeApproval: 'allow_auto',
      dlpConfig: {
        builtins: {
          creditCard: 'redact',
          ssn: 'block',
          iban: 'redact',
          apiKey: 'redact',
          email: 'off',
          phone: 'off',
        },
        customRules: [
          { id: expect.any(String), name: 'Project codes', pattern: 'PRJ-\\d{4}', action: 'block' },
        ],
      },
      dailyBudgetCents: null,
      monthlyBudgetCents: 2500,
      perUserMessagesPerMinute: 10,
      orgMessagesPerHour: 500,
      retentionDays: null,
      branding: { displayName: 'Lantern IT', logoUrl: null },
    });
  });

  it('no longer edits allowed models; points to the office_chat assignment instead', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());
    expect(screen.queryByTestId(/^ai-office-policy-model-/)).toBeNull();
    expect(await screen.findByTestId('model-defaults-link-office_chat')).toBeTruthy();
    expect(screen.getByTestId('model-defaults-link-org').getAttribute('href')).toBe(`/settings/organizations/${ORG_ID}#ai`);
    // The link leads to one model default, not an allow-list.
    expect(screen.getByText('AI model')).toBeTruthy();
    expect(screen.queryByText('Allowed models')).toBeNull();
  });

  it('does not send allowedModels on save, even when the loaded policy carries some', async () => {
    mockApi({ ...DEFAULT_POLICY, allowedModels: ['legacy-model'] });
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put![1]!.body))).not.toHaveProperty('allowedModels');
  });

  it('sends selectedUserIds when access is "selected"', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('ai-office-policy-useraccess'), { target: { value: 'selected' } });
    fireEvent.click(screen.getByTestId(`ai-office-policy-user-${USER_1}`));
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true)
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body)
    );
    expect(body.userAccess).toBe('selected');
    expect(body.selectedUserIds).toEqual([USER_1]);
  });

  it('blocks save and toasts when a custom rule pattern does not compile', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-office-policy-dlp-add-rule'));
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-name-0'), { target: { value: 'Broken' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-pattern-0'), { target: { value: '(' } });
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    );
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('live regex test box shows match counts and compile errors', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-office-policy-dlp-add-rule'));
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-pattern-0'), { target: { value: 'PRJ-\\d{4}' } });
    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-sample'), {
      target: { value: 'PRJ-0001 and PRJ-0002 but not PRJ-1' },
    });
    expect(screen.getByTestId('ai-office-policy-dlp-rule-result-0').textContent).toContain('2 matches');

    fireEvent.change(screen.getByTestId('ai-office-policy-dlp-rule-pattern-0'), { target: { value: '(' } });
    expect(screen.getByTestId('ai-office-policy-dlp-rule-result-0').textContent).toContain('Pattern error');
  });

  describe('with organizations:read only', () => {
    const grant = (...actions: string[]) => { auth.state = { user: { permissions: actions.map((action) => ({ resource: 'organizations', action })) } }; };
    afterEach(() => { auth.state = {}; });

    it('shows the policy, says that it cannot be changed, and offers nothing that changes it', async () => {
      grant('read');
      mockApi({ ...DEFAULT_POLICY, userAccess: 'selected', dlpConfig: { customRules: [{ id: 'r1', name: 'Codes', pattern: 'X', action: 'block' }] } });
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      const editor = await screen.findByTestId('ai-office-policy-editor');
      await screen.findByText('a@contoso.com');
      expect(screen.getByTestId('settings-read-only')).toHaveTextContent('You can view these settings but not change them.');
      for (const id of ['save', 'dlp-add-rule', 'dlp-rule-remove-0']) expect(screen.queryByTestId(`ai-office-policy-${id}`)).toBeNull();
      // The locked fields look locked, as on the settings pages.
      expect(editor).toHaveClass('locked-fields');
      // The sample is no part of the policy: it only tries the rules.
      const open = [...editor.querySelectorAll('input, select, textarea')].filter((el) => !(el as HTMLInputElement).disabled);
      expect(open).toEqual([screen.getByTestId('ai-office-policy-dlp-sample')]);
    });

    it('with organizations:write it can be changed, without the note', async () => {
      grant('read', 'write');
      mockApi();
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      expect(await screen.findByTestId('ai-office-policy-save')).toBeEnabled();
      expect(screen.queryByTestId('settings-read-only')).toBeNull();
    });
  });

  it('the action and the bin of each custom rule say which rule', async () => {
    mockApi();
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('ai-office-policy-dlp-add-rule'));
    fireEvent.click(screen.getByTestId('ai-office-policy-dlp-add-rule'));
    change('ai-office-policy-dlp-rule-name-0', 'Project codes');
    expect(screen.getByRole('group', { name: 'Project codes' })).toContainElement(screen.getByTestId('ai-office-policy-dlp-rule-pattern-0'));
    expect(screen.getByRole('combobox', { name: 'Action: Project codes' })).toBe(screen.getByTestId('ai-office-policy-dlp-rule-action-0'));
    expect(screen.getByRole('button', { name: 'Remove rule: Project codes' })).toBe(screen.getByTestId('ai-office-policy-dlp-rule-remove-0'));
    // Not named yet: its number.
    expect(screen.getByRole('combobox', { name: 'Action: Rule 2' })).toBe(screen.getByTestId('ai-office-policy-dlp-rule-action-1'));
  });

  it('defaults the writeApproval control to "ask" and loads a stored value', async () => {
    mockApi({ ...DEFAULT_POLICY, writeApproval: 'allow_auto' });
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());
    expect((screen.getByTestId('ai-office-policy-writeapproval') as HTMLSelectElement).value).toBe(
      'allow_auto'
    );
  });

  it('defaults writeApproval to "ask" when the policy omits it (default-deny)', async () => {
    mockApi(DEFAULT_POLICY); // no writeApproval field
    render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-policy-editor')).toBeInTheDocument());
    expect((screen.getByTestId('ai-office-policy-writeapproval') as HTMLSelectElement).value).toBe(
      'ask'
    );
    // And the saved payload carries 'ask'.
    fireEvent.click(screen.getByTestId('ai-office-policy-save'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true)
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body)
    );
    expect(body.writeApproval).toBe('ask');
  });

  it('testPattern counts matches and reports compile errors', () => {
    expect(testPattern('\\d+', 'a1 b22')).toEqual({ ok: true, matches: 2 });
    expect(testPattern('([', 'x').ok).toBe(false);
  });

  describe('client transcript retention preview (#4342 W4)', () => {
    beforeEach(() => { preview = { eligible: 3, capped: false, enforced: false }; });

    it('previews the stored window and says nothing is removed while enforcement is off', async () => {
      mockApi({ ...DEFAULT_POLICY, retentionDays: 30 });
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      const el = await screen.findByTestId('ai-office-policy-retention-preview', {}, { timeout: 2000 });
      await waitFor(() => expect(el).toHaveTextContent(/3 conversations/));
      expect(el).toHaveTextContent(/Nothing is removed yet/);
      expect(previewUrls()).toEqual([`/client-ai/admin/orgs/${ORG_ID}/policy/transcript-retention-preview?days=30`]);
    });

    it('uses the next-nightly-run copy once enforcement is on, and previews the typed window', async () => {
      preview = { eligible: 1, capped: false, enforced: true };
      mockApi({ ...DEFAULT_POLICY, retentionDays: 30 });
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      fireEvent.change(await screen.findByTestId('ai-office-policy-retention'), { target: { value: '45' } });
      await waitFor(() => expect(previewUrls()).toContain(`/client-ai/admin/orgs/${ORG_ID}/policy/transcript-retention-preview?days=45`));
      await waitFor(() => expect(screen.getByTestId('ai-office-policy-retention-preview')).toHaveTextContent(/next nightly run/));
    });

    it('does not preview a blank (keep forever) window', async () => {
      mockApi();
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      await screen.findByTestId('ai-office-policy-retention');
      await new Promise((r) => setTimeout(r, 600));
      expect(previewUrls()).toEqual([]);
      expect(screen.queryByTestId('ai-office-policy-retention-preview')).toBeNull();
    });

    it('names its scope and links to the technician window on the org AI settings', async () => {
      mockApi();
      render(<PolicyEditor orgId={ORG_ID} onBack={vi.fn()} />);
      const link = await screen.findByTestId('ai-office-policy-retention-technician-link');
      expect(link).toHaveAttribute('href', `/settings/organizations/${ORG_ID}#ai`);
      expect(screen.getByTestId('ai-office-policy-retention-scope')).toHaveTextContent(/client AI/i);
    });
  });
});
