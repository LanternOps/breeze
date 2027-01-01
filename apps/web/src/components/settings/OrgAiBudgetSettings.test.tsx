import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, within, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const authState: { canManagePartnerWide: boolean } = { canManagePartnerWide: true };
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { canManagePartnerWide: authState.canManagePartnerWide } }),
}));

const ownerScopeState: { isPartnerScope: boolean } = { isPartnerScope: true };
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: ownerScopeState.isPartnerScope,
    defaultOwnerScope: 'organization' as const,
  }),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import { showToast } from '../shared/Toast';

import OrgAiBudgetSettings from './OrgAiBudgetSettings';

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/**
 * Scope every query to this render's own container rather than the shared
 * `screen` — same ordering hazard documented in AiUsagePage.test.tsx (#4601).
 */
function renderTab() {
  const { container, ...utils } = render(<OrgAiBudgetSettings orgId="org-1" />);
  return { container, ...utils, ...within(container) };
}

function mockEffective(aiBudgets: Record<string, unknown>, locked: string[] = []) {
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/orgs/organizations/org-1/effective-settings' && !init) {
      return Promise.resolve(jsonRes({ effective: { aiBudgets }, locked }));
    }
    return Promise.resolve(jsonRes({ success: true }));
  });
}

/** The budget PUT this component issued, parsed. */
function budgetPut() {
  const call = fetchWithAuth.mock.calls.find(
    ([, init]) => (init as RequestInit | undefined)?.method === 'PUT',
  );
  expect(call, 'expected a PUT /ai/budget call').toBeDefined();
  return {
    url: call![0] as string,
    body: JSON.parse((call![1] as RequestInit).body as string) as Record<string, unknown>,
  };
}

const DEFAULT_BUDGET = {
  enabled: true,
  monthlyBudgetCents: null,
  dailyBudgetCents: null,
  maxTurnsPerSession: 50,
  messagesPerMinutePerUser: 20,
  messagesPerHourPerOrg: 200,
  approvalMode: 'per_step',
  alertThresholdPercents: [50, 80, 95],
};

beforeEach(() => {
  fetchWithAuth.mockReset();
  authState.canManagePartnerWide = true;
  ownerScopeState.isPartnerScope = true;
});

describe('OrgAiBudgetSettings — partner locks', () => {
  it('disables a partner-locked field and links to the partner AI budgets tab', async () => {
    mockEffective({ ...DEFAULT_BUDGET, monthlyBudgetCents: 9900 }, ['aiBudgets.monthlyBudgetCents']);
    const { findByTestId, getByTestId } = renderTab();

    const monthly = (await findByTestId('org-ai-budget-monthly')) as HTMLInputElement;
    expect(monthly.disabled).toBe(true);
    // The partner value is shown as the effective value, not a blank box.
    expect(monthly.value).toBe('99.00');

    const note = getByTestId('org-ai-budget-locked-monthlyBudgetCents');
    expect(note.textContent).toContain('Managed by partner');
    const link = within(note).getByRole('link');
    expect(link.getAttribute('href')).toBe('/settings/partner#ai-budgets');
  });

  it('omits the partner link for a user who cannot manage partner-wide policies', async () => {
    authState.canManagePartnerWide = false;
    mockEffective({ ...DEFAULT_BUDGET, monthlyBudgetCents: 9900 }, ['aiBudgets.monthlyBudgetCents']);
    const { findByTestId } = renderTab();

    const note = await findByTestId('org-ai-budget-locked-monthlyBudgetCents');
    expect(note.textContent).toContain('Managed by partner');
    expect(within(note).queryByRole('link')).toBeNull();
  });

  it('disables Save when every field is partner-locked', async () => {
    mockEffective(
      { ...DEFAULT_BUDGET },
      [
        'aiBudgets.enabled', 'aiBudgets.monthlyBudgetCents', 'aiBudgets.dailyBudgetCents',
        'aiBudgets.maxTurnsPerSession', 'aiBudgets.messagesPerMinutePerUser',
        'aiBudgets.messagesPerHourPerOrg', 'aiBudgets.approvalMode', 'aiBudgets.alertThresholdPercents',
        'aiBudgets.toolRateLimitMultiplier',
      ],
    );
    const { findByTestId } = renderTab();

    const save = (await findByTestId('org-ai-budget-save')) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });
});

describe('OrgAiBudgetSettings — inherited values are never pinned', () => {
  it('shows a "Default (…)" placeholder instead of pre-filling an inherited value', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId, getByTestId } = renderTab();

    const maxTurns = (await findByTestId('org-ai-budget-max-turns')) as HTMLInputElement;
    expect(maxTurns.value).toBe('');
    expect(maxTurns.placeholder).toBe('Default (50)');

    const perMinute = getByTestId('org-ai-budget-messages-minute') as HTMLInputElement;
    expect(perMinute.value).toBe('');
    expect(perMinute.placeholder).toBe('Default (20)');
  });

  it('pre-fills a value the org row has already set', async () => {
    mockEffective({ ...DEFAULT_BUDGET, maxTurnsPerSession: 12, monthlyBudgetCents: 2500 });
    const { findByTestId, getByTestId } = renderTab();

    expect(((await findByTestId('org-ai-budget-max-turns')) as HTMLInputElement).value).toBe('12');
    expect((getByTestId('org-ai-budget-monthly') as HTMLInputElement).value).toBe('25.00');
  });

  it('sends ONLY the fields the user touched', async () => {
    mockEffective({ ...DEFAULT_BUDGET, maxTurnsPerSession: 12 });
    const { findByTestId, getByTestId } = renderTab();

    const monthly = (await findByTestId('org-ai-budget-monthly')) as HTMLInputElement;
    fireEvent.change(monthly, { target: { value: '25' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ monthlyBudgetCents: 2500 }));
    // maxTurnsPerSession was rendered with the org's own 12 and left alone —
    // re-sending it would be harmless, but every OTHER field was showing an
    // inherited default and sending those is exactly the #5592 pinning bug.
    expect(budgetPut().body).not.toHaveProperty('maxTurnsPerSession');
    expect(budgetPut().body).not.toHaveProperty('approvalMode');
    expect(budgetPut().body).not.toHaveProperty('alertThresholdPercents');
  });

  it('sends nothing but still reports success when the user saves without editing', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId } = renderTab();

    fireEvent.click(await findByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({}));
  });

  it('clears a value back to inherited by sending null', async () => {
    mockEffective({ ...DEFAULT_BUDGET, monthlyBudgetCents: 2500 });
    const { findByTestId, getByTestId } = renderTab();

    const monthly = (await findByTestId('org-ai-budget-monthly')) as HTMLInputElement;
    fireEvent.change(monthly, { target: { value: '' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ monthlyBudgetCents: null }));
  });

  it('sends a newly typed alert threshold ladder', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId, getByTestId } = renderTab();

    const input = await findByTestId('org-ai-budget-thresholds-input');
    fireEvent.change(input, { target: { value: '60, 90' } });
    fireEvent.blur(input);
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ alertThresholdPercents: [60, 90] }));
  });

  it('sends the edited alert threshold ladder, and null when it is cleared', async () => {
    mockEffective({ ...DEFAULT_BUDGET, alertThresholdPercents: [60, 90] });
    const { findByTestId, getByTestId } = renderTab();

    const input = await findByTestId('org-ai-budget-thresholds-input');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ alertThresholdPercents: null }));
  });

  it('disables Save while the threshold ladder text does not parse', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId, getByTestId } = renderTab();

    const input = await findByTestId('org-ai-budget-thresholds-input');
    const save = getByTestId('org-ai-budget-save') as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '95' } });
    fireEvent.blur(input);
    expect(save.disabled).toBe(false);
  });
});

describe('OrgAiBudgetSettings — request shape', () => {
  it('pins the PUT to the org being edited, never the ambient switcher scope', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId, getByTestId } = renderTab();

    const enabled = (await findByTestId('org-ai-budget-enabled')) as HTMLSelectElement;
    fireEvent.change(enabled, { target: { value: 'false' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().url).toBe('/ai/budget?orgId=org-1'));
    expect(budgetPut().body).toEqual({ enabled: false });
  });

  it('renders nothing actionable and issues no request without an org', async () => {
    fetchWithAuth.mockImplementation(() => Promise.resolve(jsonRes({})));
    const { queryByTestId } = render(<OrgAiBudgetSettings orgId={null} />);

    await waitFor(() => expect(queryByTestId('org-ai-budget-save')).toBeNull());
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});

describe('OrgAiBudgetSettings — a failed read is never a usable form', () => {
  it('blocks the form when effective settings cannot be read', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/orgs/organizations/org-1/effective-settings') {
        return Promise.resolve(jsonRes({ error: 'nope' }, 500));
      }
      return Promise.resolve(jsonRes({ success: true }));
    });
    const { findByTestId, queryByTestId } = renderTab();

    await findByTestId('org-ai-budget-unavailable');
    // Rendering the form here would show every partner-LOCKED field as
    // editable (locked would still be []) and every value as inherited.
    expect(queryByTestId('org-ai-budget-save')).toBeNull();
    expect(queryByTestId('org-ai-budget-monthly')).toBeNull();
  });

  // #13578 — an organization user without organizations:read gets only the
  // session timeout; that is no budget to edit, not a budget of all defaults.
  it('blocks the form when the answer carries no aiBudgets', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/orgs/organizations/org-1/effective-settings') {
        return Promise.resolve(jsonRes({ effective: { security: { sessionTimeout: 45 } } }));
      }
      return Promise.resolve(jsonRes({ success: true }));
    });
    const { findByTestId, queryByTestId } = renderTab();

    await findByTestId('org-ai-budget-unavailable');
    expect(queryByTestId('org-ai-budget-save')).toBeNull();
  });
});

describe('OrgAiBudgetSettings — save failures are surfaced', () => {
  it('reports a rejected save and leaves the edit in place', async () => {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/orgs/organizations/org-1/effective-settings' && !init) {
        return Promise.resolve(jsonRes({ effective: { aiBudgets: DEFAULT_BUDGET }, locked: [] }));
      }
      return Promise.resolve(jsonRes({ error: 'Field is managed by your partner' }, 403));
    });
    const { findByTestId, getByTestId } = renderTab();

    const monthly = (await findByTestId('org-ai-budget-monthly')) as HTMLInputElement;
    fireEvent.change(monthly, { target: { value: '25' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Field is managed by your partner' }),
      ),
    );
    // The form is still editable and still holds what the user typed — a
    // failed save must not look like a successful one.
    expect((getByTestId('org-ai-budget-monthly') as HTMLInputElement).value).toBe('25');
  });
});

describe('OrgAiBudgetSettings — per-tool rate-limit multiplier (#6476)', () => {
  it('renders empty with a "Default (1)" placeholder when inherited', async () => {
    mockEffective({ ...DEFAULT_BUDGET, toolRateLimitMultiplier: 1 });
    const { findByTestId } = renderTab();

    const input = (await findByTestId('org-ai-budget-tool-rate-limit-multiplier')) as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('Default (1)');
    expect(input.min).toBe('1');
    expect(input.max).toBe('10');
  });

  it('sends the multiplier when the user sets it', async () => {
    mockEffective({ ...DEFAULT_BUDGET, toolRateLimitMultiplier: 1 });
    const { findByTestId, getByTestId } = renderTab();

    const input = (await findByTestId('org-ai-budget-tool-rate-limit-multiplier')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ toolRateLimitMultiplier: 3 }));
  });

  it('is disabled and never sent when the partner locks it', async () => {
    mockEffective({ ...DEFAULT_BUDGET, toolRateLimitMultiplier: 2 }, ['aiBudgets.toolRateLimitMultiplier']);
    const { findByTestId, getByTestId } = renderTab();

    const input = (await findByTestId('org-ai-budget-tool-rate-limit-multiplier')) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('2');
    expect(getByTestId('org-ai-budget-locked-toolRateLimitMultiplier').textContent).toContain('Managed by partner');
  });

  it('highlights the field and shows its readable message on an out-of-range 400 (sweep E2)', async () => {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/orgs/organizations/org-1/effective-settings' && !init) {
        return Promise.resolve(jsonRes({ effective: { aiBudgets: { ...DEFAULT_BUDGET, toolRateLimitMultiplier: 1 } }, locked: [] }));
      }
      return Promise.resolve(jsonRes({
        error: 'toolRateLimitMultiplier: Too big: expected number to be <=10',
        details: {
          formErrors: [],
          fieldErrors: { toolRateLimitMultiplier: ['Too big: expected number to be <=10'] },
        },
      }, 400));
    });
    const { findByTestId, getByTestId } = renderTab();

    const input = (await findByTestId('org-ai-budget-tool-rate-limit-multiplier')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '15' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));

    // The field itself is marked invalid and carries its own readable text —
    // not the raw `toolRateLimitMultiplier: …` key.
    await waitFor(() => expect(input.getAttribute('aria-invalid')).toBe('true'));
    expect(input.className).toContain('border-destructive');
    expect(getByTestId('org-ai-budget-error-toolRateLimitMultiplier').textContent).toBe(
      'Too big: expected number to be <=10',
    );

    // sweep F8: the toast must not lead with the raw field-path key either.
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Too big: expected number to be <=10' }),
      ),
    );
    expect(
      (vi.mocked(showToast).mock.calls as Array<[{ message: string }]>).some(([arg]) =>
        arg.message.startsWith('toolRateLimitMultiplier:'),
      ),
    ).toBe(false);

    // Editing the field again clears the highlight.
    fireEvent.change(input, { target: { value: '5' } });
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });
});

describe('OrgAiBudgetSettings — approval mode has its own card, not the budget card', () => {
  it('the budget card has no approval-mode control', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { findByTestId, queryByTestId } = renderTab();

    await findByTestId('org-ai-budget-monthly');
    expect(queryByTestId('org-ai-budget-approval-mode')).toBeNull();
    expect(queryByTestId('org-ai-approval-mode')).toBeNull();
  });

  it('the approvals section renders only the approval mode and saves only it', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { container, ...q } = render(<OrgAiBudgetSettings orgId="org-1" section="approvals" />);
    const scoped = within(container);

    const select = (await scoped.findByTestId('org-ai-approval-mode')) as HTMLSelectElement;
    expect(scoped.queryByTestId('org-ai-budget-monthly')).toBeNull();
    expect(scoped.queryByTestId('org-ai-budget-enabled')).toBeNull();
    void q;

    fireEvent.change(select, { target: { value: 'auto_approve' } });
    fireEvent.click(scoped.getByTestId('org-ai-approval-mode-save'));

    await waitFor(() => expect(budgetPut().body).toEqual({ approvalMode: 'auto_approve' }));
  });

  it('a partner-locked approval mode links to the partner AI approvals tab', async () => {
    mockEffective({ ...DEFAULT_BUDGET, approvalMode: 'action_plan' }, ['aiBudgets.approvalMode']);
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" section="approvals" />);
    const scoped = within(container);

    const select = (await scoped.findByTestId('org-ai-approval-mode')) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    const note = scoped.getByTestId('org-ai-budget-locked-approvalMode');
    expect(within(note).getByRole('link').getAttribute('href')).toBe('/settings/partner#ai-approvals');
    expect(within(note).getByRole('link').textContent).toBe('AI Approvals');
    expect((scoped.getByTestId('org-ai-approval-mode-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('an org-set approval mode can go back to Default, sent as null', async () => {
    mockEffective({ ...DEFAULT_BUDGET, approvalMode: 'auto_approve' });
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" section="approvals" />);
    const scoped = within(container);

    const select = (await scoped.findByTestId('org-ai-approval-mode')) as HTMLSelectElement;
    expect(select.value).toBe('auto_approve');
    expect(Array.from(select.options).find((o) => o.value === '')?.disabled).toBe(false);
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(scoped.getByTestId('org-ai-approval-mode-save'));
    await waitFor(() => expect(budgetPut().body).toEqual({ approvalMode: null }));
  });

  it('an inherited approval mode shows Default selected and enabled', async () => {
    mockEffective({ ...DEFAULT_BUDGET });
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" section="approvals" />);
    const scoped = within(container);

    const select = (await scoped.findByTestId('org-ai-approval-mode')) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(Array.from(select.options).find((o) => o.value === '')?.disabled).toBe(false);
  });

  it('shows the readable per-field message when the server rejects the approval mode', async () => {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/orgs/organizations/org-1/effective-settings' && !init) {
        return Promise.resolve(jsonRes({ effective: { aiBudgets: { ...DEFAULT_BUDGET } }, locked: [] }));
      }
      return Promise.resolve(jsonRes({
        error: 'approvalMode: Invalid option',
        details: { formErrors: [], fieldErrors: { approvalMode: ['Invalid option'] } },
      }, 400));
    });
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" section="approvals" />);
    const scoped = within(container);

    const select = (await scoped.findByTestId('org-ai-approval-mode')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'hybrid_plan' } });
    fireEvent.click(scoped.getByTestId('org-ai-approval-mode-save'));

    await waitFor(() => expect(select.getAttribute('aria-invalid')).toBe('true'));
    expect(scoped.getByTestId('org-ai-budget-error-approvalMode').textContent).toBe('Invalid option');
  });
});

describe('OrgAiBudgetSettings: clearing clears', () => {
  it.each([
    ['org-ai-budget-enabled', { enabled: false }, 'enabled'],
    ['org-ai-budget-max-turns', { maxTurnsPerSession: 10 }, 'maxTurnsPerSession'],
    ['org-ai-budget-messages-minute', { messagesPerMinutePerUser: 5 }, 'messagesPerMinutePerUser'],
    ['org-ai-budget-messages-hour', { messagesPerHourPerOrg: 60 }, 'messagesPerHourPerOrg'],
    ['org-ai-budget-tool-rate-limit-multiplier', { toolRateLimitMultiplier: 3 }, 'toolRateLimitMultiplier'],
  ])('%s emptied is sent as null', async (testId, stored, field) => {
    mockEffective({ ...DEFAULT_BUDGET, ...stored });
    const { findByTestId, getByTestId } = renderTab();
    fireEvent.change(await findByTestId(testId), { target: { value: '' } });
    fireEvent.click(getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(budgetPut().body).toEqual({ [field]: null }));
  });
});

describe('OrgAiBudgetSettings: tells the page what is unsaved', () => {
  it('a typed cap is unsaved until it is put back or saved, and stays so after a failed save', async () => {
    mockEffective({ ...DEFAULT_BUDGET, monthlyBudgetCents: 9900 });
    const onDirty = vi.fn();
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" onDirty={onDirty} />);
    const page = within(container);
    const monthly = await page.findByTestId('org-ai-budget-monthly');
    expect(onDirty).not.toHaveBeenCalled();
    fireEvent.change(monthly, { target: { value: '120' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(monthly, { target: { value: '99.00' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);

    fireEvent.change(monthly, { target: { value: '120' } });
    fetchWithAuth.mockImplementationOnce(() => Promise.resolve(jsonRes({ error: 'x' }, 500)));
    fireEvent.click(page.getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(page.getByTestId('org-ai-budget-save')).toBeEnabled());
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(page.getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
  });
});

describe('OrgAiBudgetSettings: after a save the form stays', () => {
  /** Answers the first read at once and holds each later one until it is let go. */
  function holdLaterReads(first: Record<string, unknown>) {
    const waiting: ((r: Response) => void)[] = [];
    let reads = 0;
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => {
      if (init) return Promise.resolve(jsonRes({ success: true }));
      reads += 1;
      if (reads === 1) return Promise.resolve(jsonRes({ effective: { aiBudgets: first }, locked: [] }));
      return new Promise<Response>((resolve) => { waiting.push(resolve); });
    });
    return waiting;
  }
  const later = (aiBudgets: Record<string, unknown>, locked: string[] = []) => jsonRes({ effective: { aiBudgets }, locked });

  it.each([
    ['budget', 'org-ai-budget-monthly', '12', 'org-ai-budget-save'],
    ['approvals', 'org-ai-approval-mode', 'action_plan', 'org-ai-approval-mode-save'],
  ] as const)('%s: the pressed Save button keeps the focus while the values are read again', async (section, field, value, save) => {
    const waiting = holdLaterReads(DEFAULT_BUDGET);
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" section={section} />);
    const view = within(container);
    fireEvent.change(await view.findByTestId(field), { target: { value } });
    const button = view.getByTestId(save);
    button.focus();
    fireEvent.click(button);
    // A disabled button gives the focus away in a browser.
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(view.getByTestId(save)).toBe(button);
    expect(button).toHaveFocus();
    waiting[0]!(later({ ...DEFAULT_BUDGET, monthlyBudgetCents: 1200, approvalMode: 'action_plan' }));
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    expect(view.getByTestId(save)).toBe(button);
    expect(button).toHaveFocus();
  });

  it('a second press while it saves sends nothing', async () => {
    const waiting = holdLaterReads(DEFAULT_BUDGET);
    const view = renderTab();
    fireEvent.change(await view.findByTestId('org-ai-budget-monthly'), { target: { value: '12' } });
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    expect(fetchWithAuth.mock.calls.filter(([, init]) => init)).toHaveLength(1);
  });

  it('a value typed while it saves stays, and is sent with the next save', async () => {
    const waiting = holdLaterReads(DEFAULT_BUDGET);
    const view = renderTab();
    fireEvent.change(await view.findByTestId('org-ai-budget-monthly'), { target: { value: '12' } });
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    fireEvent.change(view.getByTestId('org-ai-budget-daily'), { target: { value: '3' } });
    waiting[0]!(later({ ...DEFAULT_BUDGET, monthlyBudgetCents: 1200 }));
    await waitFor(() => expect(view.getByTestId('org-ai-budget-monthly')).toHaveValue(12));
    await waitFor(() => expect(view.getByTestId('org-ai-budget-save')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(view.getByTestId('org-ai-budget-daily')).toHaveValue(3);
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => init);
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(JSON.parse((puts()[1]![1] as RequestInit).body as string)).toEqual({ dailyBudgetCents: 300 });
  });

  it('a saved form stays when it cannot be read again, and holds nothing unsaved', async () => {
    const waiting = holdLaterReads(DEFAULT_BUDGET);
    const onDirty = vi.fn();
    const { container } = render(<OrgAiBudgetSettings orgId="org-1" onDirty={onDirty} />);
    const view = within(container);
    fireEvent.change(await view.findByTestId('org-ai-budget-monthly'), { target: { value: '12' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(view.getByTestId('org-ai-budget-save'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    waiting[0]!(jsonRes({ error: 'x' }, 500));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
    expect(view.getByTestId('org-ai-budget-monthly')).toHaveValue(12);
    expect(view.queryByTestId('org-ai-budget-unavailable')).toBeNull();
  });

  it('a value whose save was refused is sent again with the next save', async () => {
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init ? jsonRes({ error: 'no' }, 400) : later(DEFAULT_BUDGET)));
    const view = renderTab();
    fireEvent.change(await view.findByTestId('org-ai-budget-monthly'), { target: { value: '12' } });
    const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => init);
    for (const count of [1, 2]) {
      fireEvent.click(view.getByTestId('org-ai-budget-save'));
      await waitFor(() => expect(puts()).toHaveLength(count));
      await waitFor(() => expect(view.getByTestId('org-ai-budget-save')).not.toHaveAttribute('aria-disabled', 'true'));
    }
    expect(JSON.parse((puts()[1]![1] as RequestInit).body as string)).toEqual({ monthlyBudgetCents: 1200 });
  });

  it('another organization starts with Loading, and a late answer for the former one is dropped', async () => {
    const answers: Record<string, (r: Response) => void> = {};
    fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((resolve) => { answers[url.split('/')[3]!] = resolve; }));
    const { container, rerender } = render(<OrgAiBudgetSettings orgId="org-1" />);
    const view = within(container);
    await waitFor(() => expect(answers['org-1']).toBeDefined());
    rerender(<OrgAiBudgetSettings orgId="org-2" />);
    await waitFor(() => expect(answers['org-2']).toBeDefined());
    answers['org-2']!(later({ ...DEFAULT_BUDGET, monthlyBudgetCents: 200 }));
    expect(await view.findByTestId('org-ai-budget-monthly')).toHaveValue(2);
    answers['org-1']!(later({ ...DEFAULT_BUDGET, monthlyBudgetCents: 100 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(view.getByTestId('org-ai-budget-monthly')).toHaveValue(2);
  });
});
