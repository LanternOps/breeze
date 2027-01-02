import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AutomationTab from './AutomationTab';
import { FeatureReadOnlyContext } from './featureEditing';
import { fetchWithAuth } from '../../../stores/auth';
import { applyLocale, i18n } from '@/lib/i18n';

const saveMock = vi.fn();
const removeMock = vi.fn();
const clearErrorMock = vi.fn();
// The hook's last save failure, set per test (refusal rendering).
const hookError: { error?: string; errorDetail?: { status: number; code?: string; body?: unknown } } = {};

vi.mock('@/hooks/useDefaultTimezone', () => ({ useDefaultTimezone: () => 'America/Denver' }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: hookError.error,
    errorDetail: hookError.errorDetail,
    clearError: clearErrorMock,
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const CATALOG = [
  { id: 'cat-1', name: 'Google Chrome', vendor: 'Google' },
  { id: 'cat-2', name: 'Firefox', vendor: 'Mozilla' },
];

// A new automation starts with an empty Run Script action, which the tab
// refuses to save (#13623). Tests that exercise something else make it valid.
function fillCommandAction() {
  fireEvent.change(screen.getByDisplayValue('Run Script'), { target: { value: 'execute_command' } });
  fireEvent.change(screen.getByPlaceholderText(/systemctl restart nginx/i), {
    target: { value: 'whoami' },
  });
}

function renderTab() {
  return render(
    <AutomationTab
      policyId="policy-1"
      existingLink={undefined}
      linkedPolicyId={null}
      onLinkChanged={vi.fn()}
    />,
  );
}

describe('AutomationTab — deploy_software action', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('updates mounted action options when the locale changes', async () => {
    renderTab();
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);
    expect(screen.getByRole('option', { name: 'Deploy Software' })).toBeInTheDocument();

    await act(async () => {
      await applyLocale('pt-BR');
    });

    expect(screen.getByRole('option', { name: 'Implantar software' })).toBeInTheDocument();
  });

  it('gives the Action Type select the shared 36px control height, not the 32px one that clips its text', () => {
    renderTab();
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);

    const actionTypeSelect = screen.getByDisplayValue('Run Script');
    expect(actionTypeSelect.className).toContain('h-9');
    expect(actionTypeSelect.className).not.toContain('h-8');
  });

  it('renders a catalog picker + helper text and emits { type:"deploy_software", catalogId }', async () => {
    renderTab();

    // Create + expand a new automation (the empty-state button auto-expands it).
    // Both the header and empty-state share the "Add Automation" label; either works.
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);

    // Switch the (single, default) action to Deploy Software.
    const actionTypeSelect = screen.getByDisplayValue('Run Script');
    fireEvent.change(actionTypeSelect, { target: { value: 'deploy_software' } });

    // Helper text + catalog picker label appear.
    expect(
      screen.getByText(/Installs the latest version of the selected software/i),
    ).toBeTruthy();
    expect(screen.getByText('Software')).toBeTruthy();

    // The catalog endpoint is the same one the Software Catalog page uses.
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/software/catalog?limit=100'),
    );

    // Open the picker dropdown and select an entry. findByText: the picker
    // shows "Loading..." until the catalog fetch resolves — the waitFor above
    // only proves the fetch was CALLED, not that the state update flushed.
    fireEvent.click(await screen.findByText('Select software...'));
    fireEvent.click(await screen.findByText('Google Chrome'));

    // Persist and assert the emitted action shape.
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const payload = saveMock.mock.calls[0][1];
    const action = payload.inlineSettings.items[0].actions[0];
    expect(action).toEqual({ type: 'deploy_software', catalogId: 'cat-1' });
  });
});

// Issue #3361: the schedule trigger shipped its own 9-entry hardcoded timezone
// list (the same defect #2856 fixed for sites/orgs/partners), so an automation
// could not be scheduled in e.g. Asia/Dubai. Asserted on the OUTCOME — the
// chosen zone reaching the save payload — not on TimezoneSelect's internals.
describe('AutomationTab — schedule timezone picker', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  // The timezone control only exists under the (default) "schedule" trigger,
  // and the empty-state button both creates and expands the automation.
  const addAutomation = () => {
    renderTab();
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);
  };

  it('offers zones that were absent from the old hardcoded list', () => {
    addAutomation();
    fireEvent.click(screen.getByTestId('automation-0-trigger-0-timezone-trigger'));
    fireEvent.change(screen.getByTestId('automation-0-trigger-0-timezone-search'), {
      target: { value: 'dubai' },
    });
    expect(screen.getByTestId('automation-0-trigger-0-timezone-option-Asia/Dubai')).toBeTruthy();
  });

  it('saves a zone picked from the full IANA list', async () => {
    addAutomation();
    fireEvent.click(screen.getByTestId('automation-0-trigger-0-timezone-trigger'));
    fireEvent.change(screen.getByTestId('automation-0-trigger-0-timezone-search'), {
      target: { value: 'sao paulo' },
    });
    fireEvent.click(screen.getByTestId('automation-0-trigger-0-timezone-option-America/Sao_Paulo'));
    fillCommandAction();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const payload = saveMock.mock.calls[0][1];
    expect(payload.inlineSettings.items[0].triggers[0].timezone).toBe('America/Sao_Paulo');
  });

  // The picker belongs to a schedule trigger. Pinned because it is now a
  // mounted combobox rather than an inert <select>: leaking it into an event
  // trigger or the manual (empty) state would put a focusable popup in a form
  // where the timezone is meaningless.
  it('renders no timezone picker for event triggers or a manual automation', () => {
    addAutomation();
    expect(screen.getByTestId('automation-0-trigger-0-timezone-trigger')).toBeTruthy();

    // Removing the only trigger asks first, then leaves the automation manual.
    fireEvent.click(screen.getByTestId('automation-0-trigger-0-remove'));
    fireEvent.click(screen.getByTestId('automation-0-remove-last-confirm'));
    expect(screen.queryByTestId('automation-0-trigger-0-timezone-trigger')).toBeNull();
    expect(screen.getByTestId('automation-0-empty')).toBeTruthy();

    fireEvent.click(screen.getByTestId('automation-0-add-event'));
    expect(screen.queryByTestId('automation-0-trigger-0-timezone-trigger')).toBeNull();
    expect(screen.getByTestId('automation-0-trigger-0-event')).toBeTruthy();
  });

  /**
   * #3990 — the row's delete control used to be a <button> NESTED inside the
   * row's expand <button>.
   *
   * Three things were wrong and only one of them was cosmetic: invalid HTML
   * React flags as a hydration hazard; a click on delete bubbling to the expand
   * handler so removing a row also toggled it; and nested interactive controls
   * that keyboard and screen-reader users cannot reach reliably.
   *
   * The bubbling was masked by an `e.stopPropagation()` in the delete handler,
   * which made the symptom invisible while leaving the invalid markup — so this
   * asserts the STRUCTURE, not just the behaviour. A test that only clicked
   * delete and checked the row vanished would pass with the nesting restored
   * and stopPropagation back in place.
   */
  it('renders the expand and delete controls as siblings, not nested', () => {
    addAutomation();

    const del = screen.getAllByRole('button', { name: /^Delete:/i })[0];
    // Walk up from the PARENT. `del.closest('button')` matches the delete
    // button itself, so it can never fail — that version of this assertion
    // passed with the nesting fully restored.
    expect(del.parentElement?.closest('button')).toBeNull();
  });

  /**
   * Deleting a COLLAPSED row must not disturb the expanded one.
   *
   * The sequence matters, and an earlier version of this test got it wrong in a
   * way that made it a false positive: it expanded row 0 implicitly, added a
   * second row, deleted row 0, and counted the survivors. That passes with the
   * nesting restored — `deleteItem` shifts `expandedIndex` from 1 to 0 when the
   * row below is removed, and a LEAKED row-0 expand handler also sets 0, so the
   * two outcomes are indistinguishable. It only went red in the control because
   * the old markup had no `aria-expanded` for the query to find, i.e. for the
   * wrong reason entirely.
   *
   * Expanding row 0 and deleting the COLLAPSED row 1 separates them: with
   * correct code `expandedIndex` stays 0 and row 0 keeps its form mounted; with
   * bubbling, the delete click first toggles row 1 open (setting the index to
   * 1), and `deleteItem(1)` then clears it to null — so the survivor collapses.
   */
  it('deleting a collapsed row leaves the expanded row expanded', () => {
    addAutomation();                                   // row 0, auto-expanded
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]); // row 1, now expanded

    // Put the expansion back on row 0, leaving row 1 collapsed.
    const expandControls = screen.getAllByRole('button', { expanded: false });
    fireEvent.click(expandControls[0]);
    expect(screen.getAllByRole('button', { expanded: true }).length).toBe(1);

    // Delete the COLLAPSED row (row 1) — its delete button is the second one.
    const deletes = screen.getAllByRole('button', { name: /^Delete:/i });
    expect(deletes.length).toBe(2);
    fireEvent.click(deletes[1]);

    // One row left, still expanded, and its form is still mounted.
    expect(screen.getAllByRole('button', { name: /^Delete:/i }).length).toBe(1);
    expect(screen.getAllByRole('button', { expanded: true }).length).toBe(1);
    expect(screen.getByTestId('automation-0-trigger-0-timezone-trigger')).toBeTruthy();
  });

  it('starts in the default zone and leaves it intact when untouched', async () => {
    addAutomation();
    expect(screen.getByTestId('automation-0-trigger-0-timezone-trigger').textContent).toContain('America/Denver');
    fillCommandAction();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const payload = saveMock.mock.calls[0][1];
    expect(payload.inlineSettings.items[0].triggers[0].timezone).toBe('America/Denver');
  });
});

// #5080: `featurePolicyId` means a standalone entity id (update ring, backup
// profile, ...) — Automation is inline settings, so it must never carry the
// parent CONFIG policy's own id.
describe('AutomationTab — featurePolicyId payload (#5080)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends featurePolicyId: null even when a parent config policy is linked', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId="parent-1"
        onLinkChanged={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const payload = saveMock.mock.calls[0][1];
    expect(payload.featurePolicyId).toBeNull();
  });
});

describe('AutomationTab — what a failed step does', () => {
  // The words mirror executeAutomationActionsInOrder on the server: "stop" and
  // "notify" both skip the rest on that device, only "continue" goes on.
  it('says for each choice whether the remaining steps run', () => {
    render(
      <AutomationTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: /add automation/i })[0]!);
    const choice = (value: string) =>
      document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!.closest('label')!.textContent;

    expect(choice('stop')).toMatch(/remaining steps do not run on that device/i);
    expect(choice('continue')).toMatch(/remaining steps still run on that device/i);
    expect(choice('notify')).toMatch(/stop and notify/i);
    expect(choice('notify')).toMatch(/remaining steps do not run on that device/i);
    expect(choice('notify')).toMatch(/without such a step, nobody is notified/i);
    expect(choice('notify')).not.toMatch(/continue/i);

    // True for all three, so said once above them.
    const meaning = screen.getByTestId('automation-failed-step-meaning');
    expect(meaning).toHaveTextContent(/only a step that cannot be started or sent counts as failed/i);
    expect(meaning).toHaveTextContent(/skipped for a maintenance window, an unsupported system or an already current version does not/i);
    // This tab offers no offline option, so only these skips are named: no general word about skipping.
    expect(meaning).not.toHaveTextContent(/a skipped step/i);
    expect(meaning).toHaveTextContent(/afterwards stops nothing and notifies nobody/i);
  });
});

describe('AutomationTab — read-only viewer (#12469)', () => {
  it('a read-only viewer can read an automation\'s actions (#12469)', () => {
    render(
      <FeatureReadOnlyContext.Provider value>
        <AutomationTab
          policyId="policy-1"
          existingLink={{
            id: 'link-1',
            featureType: 'automation',
            featurePolicyId: null,
            inlineSettings: {
              items: [{
                name: 'Nightly cleanup', enabled: true, triggerType: 'schedule',
                cronExpression: '0 2 * * *', timezone: 'UTC', eventType: '',
                actions: [{ type: 'run_script' }], onFailure: 'stop',
              }],
            },
          }}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />
      </FeatureReadOnlyContext.Provider>,
    );
    // Collapsed by default for an editor; a read-only viewer cannot press the
    // (disabled) toggle, so the details render without it.
    expect(screen.getByDisplayValue('Run Script')).toBeTruthy();
    expect(screen.getByDisplayValue('Nightly cleanup')).toBeTruthy();
  });

  it('an editor still sees a saved automation collapsed', () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{
              name: 'Nightly cleanup', enabled: true, triggerType: 'schedule',
              cronExpression: '0 2 * * *', timezone: 'UTC', eventType: '',
              actions: [{ type: 'run_script' }], onFailure: 'stop',
            }],
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    expect(screen.queryByDisplayValue('Run Script')).toBeNull();
  });
});

describe('AutomationTab — event type list (#12700)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  const renderWithEvent = (eventType: string) =>
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [
              {
                name: 'On event',
                enabled: true,
                triggerType: 'event',
                eventType,
                actions: [{ type: 'send_notification', notificationChannelId: 'channel-1' }],
                onFailure: 'stop',
              },
            ],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );

  const expandRow = () => {
    const collapsed = screen.queryAllByRole('button', { expanded: false });
    if (collapsed.length > 0) fireEvent.click(collapsed[0]);
  };

  const eventSelect = () =>
    screen
      .getAllByRole('combobox')
      .find((el) => within(el).queryByRole('option', { name: 'Device enrolled' })) as HTMLSelectElement;

  it('offers Device enrolled', () => {
    renderWithEvent('device.enrolled');
    expandRow();
    expect(eventSelect().value).toBe('device.enrolled');
  });

  it('keeps a stored event type the list lacks selectable and holds the save until another is chosen', async () => {
    renderWithEvent('script.completed');
    expandRow();
    expect(eventSelect().value).toBe('script.completed');
    expect(within(eventSelect()).getByRole('option', { name: 'script.completed' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('adds no extra option for a type the list already offers', () => {
    renderWithEvent('device.offline');
    expandRow();
    expect(within(eventSelect()).getAllByRole('option', { name: 'Device Offline' })).toHaveLength(1);
  });

  // #12710: nothing publishes these two, so an automation on either never runs.
  it('does not offer event types that nothing publishes', () => {
    renderWithEvent('device.offline');
    expandRow();
    const values = within(eventSelect()).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(values).toEqual(
      expect.arrayContaining(['device.offline', 'device.online', 'device.enrolled', 'alert.triggered', 'alert.resolved']),
    );
    expect(values).not.toContain('compliance.failed');
    expect(values).not.toContain('patch.available');
  });

  it('keeps a stored compliance.failed visible and holds the save until another event is chosen', async () => {
    renderWithEvent('compliance.failed');
    expandRow();
    expect(eventSelect().value).toBe('compliance.failed');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saveMock).not.toHaveBeenCalled();
    fireEvent.change(eventSelect(), { target: { value: 'device.online' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][1].inlineSettings.items[0].triggers[0].eventType).toBe('device.online');
  });
});

describe('AutomationTab — save refused for device-acting automations', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  afterEach(() => {
    hookError.error = undefined;
    hookError.errorDetail = undefined;
  });

  it('explains a missing devices:execute permission instead of the raw error', () => {
    hookError.error = 'Automations that run scripts or commands ... requires the devices:execute permission.';
    hookError.errorDetail = { status: 403, code: 'AUTOMATION_EXECUTE_REQUIRED' };
    renderTab();
    const alert = screen.getByTestId('automation-execute-required');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toMatch(/devices:execute/);
    expect(alert.textContent).toMatch(/rename, disable or remove/);
    expect(screen.queryByText(hookError.error)).toBeNull();
  });

  it('shows the server message for an MFA refusal, as the sibling tabs do', () => {
    hookError.error = 'MFA required';
    hookError.errorDetail = { status: 403, code: 'MFA_REQUIRED' };
    renderTab();
    expect(screen.getByText('MFA required')).toBeInTheDocument();
    expect(screen.queryByTestId('automation-execute-required')).toBeNull();
  });

  it('shows no permission message without that refusal', () => {
    renderTab();
    expect(screen.queryByTestId('automation-execute-required')).toBeNull();
  });

  // #13622: Reset to parent reverts to the parent's automations, so a refused
  // revert must not say "you can still remove them".
  it('explains a refused Reset to parent with its own copy', async () => {
    hookError.error = 'This policy has automations that run scripts...';
    hookError.errorDetail = { status: 403, code: 'AUTOMATION_EXECUTE_REQUIRED' };
    removeMock.mockResolvedValue(false);
    const command = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{ id: 'link-1', featureType: 'automation', featurePolicyId: null, inlineSettings: { items: [] } } as any}
        parentLink={{ id: 'parent-link', featureType: 'automation', featurePolicyId: null, inlineSettings: { items: [{ name: 'Nightly', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions: [command] }] } } as any}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /reset to parent/i }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /reset/i }));
    await waitFor(() => expect(removeMock).toHaveBeenCalledWith('link-1', { toParent: true }));
    await waitFor(() =>
      expect(screen.getByTestId('automation-execute-required').textContent).toBe(
        i18n.t('policies:configurationPolicies.featureTabs.automationTab.revertExecuteRequired'),
      ),
    );
  });
});

// #13623: a freshly added automation carries a Run Script action with no script,
// which the API rejects. The tab must say so inline and not send the request.
describe('AutomationTab — incomplete action validation (#13623)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  const addAutomation = () => {
    renderTab();
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);
  };

  it('shows an inline error and does not save while Run Script has no script', async () => {
    addAutomation();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText('Script is required')).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it.each([
    ['send_notification', 'Notification Channel is required'],
    ['create_alert', 'Message is required'],
    ['execute_command', 'Command is required'],
    ['deploy_software', 'Software is required'],
  ])('flags an empty %s action', async (type, message) => {
    addAutomation();
    fireEvent.change(screen.getByDisplayValue('Run Script'), { target: { value: type } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only command as empty', async () => {
    addAutomation();
    fireEvent.change(screen.getByDisplayValue('Run Script'), { target: { value: 'execute_command' } });
    fireEvent.change(screen.getByPlaceholderText(/systemctl restart nginx/i), {
      target: { value: '   ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText('Command is required')).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('blocks on a second automation with an incomplete action and expands it', async () => {
    addAutomation();
    fillCommandAction();
    fireEvent.click(screen.getAllByRole('button', { name: /Add Automation/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText('Script is required')).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('does not block a stored restart_service command or an API-alias field', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{
              name: 'Stored', enabled: true, triggerType: 'manual', cronExpression: '',
              timezone: 'UTC', eventType: '', onFailure: 'stop',
              actions: [
                { type: 'execute_command', kind: 'restart_service' },
                { type: 'run_script', script_id: 'script-1' },
              ],
            }],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
  });

  it('saves once the required field is filled', async () => {
    addAutomation();
    fillCommandAction();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(screen.queryByText('Command is required')).not.toBeInTheDocument();
  });
});

describe('AutomationTab — trigger list save payload (#13824)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
  });

  const TRIGGER_ID = '11111111-1111-4111-8111-111111111111';
  const command = { type: 'execute_command', command: 'whoami' };

  it('sends triggers and quietPeriodMinutes, keeps stored ids, and drops the legacy fields', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{
              name: 'Nightly', enabled: true,
              triggers: [{ id: TRIGGER_ID, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
              quietPeriodMinutes: 30, actions: [command], onFailure: 'stop',
            }],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    fireEvent.change(screen.getByTestId('automation-0-trigger-0-cron'), { target: { value: '0 3 * * *' } });
    fireEvent.click(screen.getByTestId('automation-0-add-event'));
    fireEvent.change(screen.getByTestId('automation-0-quiet-period'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const item = saveMock.mock.calls[0][1].inlineSettings.items[0];
    expect(item.triggers).toEqual([
      { id: TRIGGER_ID, kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' },
      { kind: 'event', eventType: 'device.offline' },
    ]);
    expect(item.quietPeriodMinutes).toBe(15);
    for (const legacy of ['triggerType', 'cronExpression', 'timezone', 'eventType']) {
      expect(item).not.toHaveProperty(legacy);
    }
  });

  it('shows an existing automation its 0 and saves it unchanged, also with a second trigger; a new one starts with 60', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{
              name: 'Hourly', enabled: true,
              triggers: [{ id: TRIGGER_ID, kind: 'schedule', cron: '0 * * * *', timezone: 'UTC' }],
              quietPeriodMinutes: 0, actions: [command], onFailure: 'stop',
            }],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.getByTestId('automation-0-quiet-period')).toHaveValue(0);
    fireEvent.click(screen.getByTestId('automation-0-add-event'));
    expect(screen.getByTestId('automation-0-quiet-period')).toHaveValue(0);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [saved] = saveMock.mock.calls[0][1].inlineSettings.items;
    expect(saved.quietPeriodMinutes).toBe(0);
    expect(saved.triggers).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /^Add Automation$/i }));
    expect(screen.getByTestId('automation-1-quiet-period')).toHaveValue(60);
  });

  it('derives the list from legacy fields on load and writes triggers on save (manual stays empty)', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [
              { name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'Asia/Dubai', eventType: '', actions: [command], onFailure: 'stop' },
              { name: 'B', enabled: true, triggerType: 'manual', cronExpression: '', timezone: 'UTC', eventType: '', actions: [command], onFailure: 'stop' },
            ],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [a, b] = saveMock.mock.calls[0][1].inlineSettings.items;
    expect(a.triggers).toEqual([{ kind: 'schedule', cron: '0 2 * * *', timezone: 'Asia/Dubai' }]);
    expect(a.quietPeriodMinutes).toBe(60);
    expect(a).not.toHaveProperty('triggerType');
    expect(b.triggers).toEqual([]);
  });

  it('loads a legacy event item as one event trigger and saves it in the new shape', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{ name: 'E', enabled: true, triggerType: 'event', cronExpression: '', timezone: 'UTC', eventType: 'device.online', actions: [command], onFailure: 'stop' }],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [e] = saveMock.mock.calls[0][1].inlineSettings.items;
    expect(e.triggers).toEqual([{ kind: 'event', eventType: 'device.online' }]);
    expect(e).not.toHaveProperty('eventType');
  });

  it('holds the save when a trigger is invalid', async () => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1',
          featureType: 'automation',
          featurePolicyId: null,
          inlineSettings: {
            items: [{ name: 'A', enabled: true, triggers: [{ id: TRIGGER_ID, kind: 'schedule', cron: 'daily', timezone: 'UTC' }], quietPeriodMinutes: 60, actions: [command], onFailure: 'stop' }],
          },
        } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await new Promise((r) => setTimeout(r, 20));
    expect(saveMock).not.toHaveBeenCalled();
  });
});

describe('AutomationTab — run history labels and unknown legacy trigger type (#13839 round 2)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
  });

  const TRIGGER_ID = '11111111-1111-4111-8111-111111111111';
  const ITEM_KEY = '33333333-3333-4333-8333-333333333333';
  const command = { type: 'execute_command', command: 'whoami' };

  const link = (item: Record<string, unknown>) => ({
    id: 'link-1',
    featureType: 'automation',
    featurePolicyId: null,
    inlineSettings: { items: [{ name: 'Nightly', enabled: true, itemKey: ITEM_KEY, actions: [command], onFailure: 'stop', ...item }] },
  }) as never;

  it('labels runs from the saved triggers, not from unsaved edits', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('/automation-runs')
        ? makeJsonResponse({
            data: [{
              id: 'run-1', status: 'success', triggeredBy: 'schedule:2026-01-01', startedAt: '2026-01-01T06:00:00.000Z',
              devicesTargeted: 1, devicesSucceeded: 1, devicesFailed: 0, triggerKind: 'schedule', triggerKey: TRIGGER_ID,
            }],
            pagination: { limit: 50, nextCursor: null },
            triggerCounters: [],
          })
        : makeJsonResponse({ data: CATALOG }),
    );
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={link({ triggers: [{ id: TRIGGER_ID, kind: 'schedule', cron: '15 6 * * *', timezone: 'UTC' }], quietPeriodMinutes: 60 })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    fireEvent.change(screen.getByTestId('automation-0-trigger-0-cron'), { target: { value: '0 3 * * *' } });
    fireEvent.click(screen.getByTestId('automation-item-run-history-0'));
    expect(await screen.findByTestId('run-trigger')).toHaveTextContent('Schedule, daily 06:15');
  });

  it('shows an unknown legacy trigger type as unknown and keeps it on save', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={link({ triggerType: 'alert_rule', cronExpression: '', timezone: 'UTC', eventType: '' })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.getByTestId('automation-0-unknown-trigger')).toHaveTextContent('alert_rule');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [item] = saveMock.mock.calls[0][1].inlineSettings.items;
    expect(item.triggerType).toBe('alert_rule');
    expect(item.triggers).toEqual([]);
  });

  it('flags an unknown legacy type when the API also sends an empty triggers list, and keeps it on save', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={link({ triggerType: 'alert_rule', cronExpression: '', timezone: 'UTC', eventType: '', triggers: [], quietPeriodMinutes: 60 })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.getByTestId('automation-0-unknown-trigger')).toHaveTextContent('alert_rule');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [item] = saveMock.mock.calls[0][1].inlineSettings.items;
    expect(item.triggerType).toBe('alert_rule');
    expect(item.triggers).toEqual([]);
  });

  it('does not flag an item that has triggers as unknown', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={link({ triggerType: 'alert_rule', triggers: [{ id: TRIGGER_ID, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }], quietPeriodMinutes: 60 })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.queryByTestId('automation-0-unknown-trigger')).not.toBeInTheDocument();
  });

  it('does not flag a known legacy type as unknown', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={link({ triggerType: 'manual', cronExpression: '', timezone: 'UTC', eventType: '' })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.queryByTestId('automation-0-unknown-trigger')).not.toBeInTheDocument();
  });
});

describe('AutomationTab — a stored choice outside of the lists', () => {
  const open = (...actions: Record<string, unknown>[]) => {
    render(
      <AutomationTab
        policyId="policy-1"
        existingLink={{
          id: 'link-1', featureType: 'automation', featurePolicyId: null,
          inlineSettings: { items: [{ name: 'Nightly', enabled: true, triggers: [], actions, onFailure: 'stop' }] },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: /Nightly/ })[0]!);
  };
  const picker = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
  const savedAction = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, body] = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: { items: { actions: unknown[] }[] } }];
    return body.inlineSettings.items[0]!.actions[0];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/scripts/s9') return makeJsonResponse({ id: 's9', name: 'Far script' });
      if (url === '/alerts/channels/n9') return makeJsonResponse({ id: 'n9', name: 'On-call' });
      if (url === '/software/catalog/c9') return makeJsonResponse({ data: { id: 'c9', name: 'Far package' } });
      return makeJsonResponse({ data: [], pagination: { page: 1, limit: 100, total: 130 } });
    });
  });

  it.each([
    [{ type: 'run_script', scriptId: 's9' }, 'Far script'],
    [{ type: 'run_script', script_id: 's9' }, 'Far script'],
    [{ type: 'deploy_software', catalogId: 'c9' }, 'Far package'],
    [{ type: 'deploy_software', catalog_id: 'c9' }, 'Far package'],
    [{ type: 'send_notification', notificationChannelId: 'n9' }, 'On-call'],
    [{ type: 'send_notification', channelId: 'n9' }, 'On-call'],
    [{ type: 'send_notification', notification_channel_id: 'n9' }, 'On-call'],
  ])('%j reads as "%s" and is saved as it was', async (action, text) => {
    open(action);
    await waitFor(() => expect(picker()).toHaveTextContent(text));
    expect(await savedAction()).toEqual(action);
  });

  it.each([
    [{ type: 'run_script', script_id: 's9' }, 'Far script', '/scripts?limit=200&includeContent=false&includeSystem=true&search=zulu'],
    [{ type: 'deploy_software', catalog_id: 'c9' }, 'Far package', '/software/catalog?limit=100&search=zulu'],
  ])('%j stays as it is through a search and a change of another field', async (action, text, searchUrl) => {
    open(action);
    await waitFor(() => expect(picker()).toHaveTextContent(text));
    fireEvent.click(picker());
    fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'zulu' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(searchUrl));
    fireEvent.click(picker());
    expect(picker()).toHaveTextContent(text);
    fireEvent.change(screen.getByDisplayValue('Nightly'), { target: { value: 'Weekly' } });
    expect(await savedAction()).toEqual(action);
  });

  it('finds a script by its description on a later page, whatever the case', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://x');
      if (url.pathname !== '/scripts') return makeJsonResponse({ data: [], pagination: { total: 0 } });
      // The server tells upper from lower case, so its search finds nothing.
      if (url.searchParams.has('search')) return makeJsonResponse({ data: [], pagination: { total: 0 } });
      const data = url.searchParams.get('page') === '2'
        ? [{ id: 's101', name: 'Zulu Cleanup', description: 'Frees Disk space' }]
        : Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, name: `Script ${i}` }));
      return makeJsonResponse({ data, pagination: { total: 101 } });
    });
    open({ type: 'run_script', scriptId: '' });
    fireEvent.click(picker());
    await screen.findByText('Script 1');
    fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'frees disk' } });
    expect(await screen.findByText('Zulu Cleanup')).toBeInTheDocument();
  });

  it('a new automation and a schedule without a time are named in the language of the person', async () => {
    await act(() => applyLocale('de-DE'));
    render(<AutomationTab policyId="policy-1" linkedPolicyId={null} onLinkChanged={vi.fn()} existingLink={{
      id: 'l1', featureType: 'automation', featurePolicyId: null,
      inlineSettings: { items: [{ name: 'Nightly', enabled: true, triggers: [{ id: 't1', kind: 'event', eventType: '' }, { id: 't2', kind: 'webhook' }], conditions: [], actions: [] }] },
    } as never} />);
    expect(await screen.findByText(/Kein Ereignis/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Automatisierung hinzufügen' }));
    expect(screen.getByDisplayValue('Automatisierung 2')).toBeInTheDocument();
    await act(() => i18n.changeLanguage('en'));
  });

  it('the chosen script opens its record', async () => {
    open({ type: 'run_script', scriptId: 's9' });
    expect(await screen.findByRole('link', { name: 'Open Far script' })).toHaveAttribute('href', '/scripts/s9');
  });

  it('reads one list and one name once, however many steps use them', async () => {
    const step = { type: 'run_script', scriptId: 's9' };
    open(step, step, step, step, { type: 'run_script', scriptId: 's8' });
    await waitFor(() => expect(screen.getAllByText('Far script')).toHaveLength(4));
    const reads = (url: string) => fetchMock.mock.calls.filter(([input]) => String(input) === url).length;
    expect(reads('/scripts?limit=200&includeContent=false&includeSystem=true')).toBe(1);
    expect(reads('/scripts/s9')).toBe(1);
    expect(reads('/scripts/s8')).toBe(1);

    // Folding and opening the automation again reads nothing new.
    fireEvent.click(screen.getAllByRole('button', { name: /Nightly/ })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: /Nightly/ })[0]!);
    await waitFor(() => expect(screen.getAllByText('Far script')).toHaveLength(4));
    expect(reads('/scripts?limit=200&includeContent=false&includeSystem=true')).toBe(1);
    expect(reads('/scripts/s9')).toBe(1);
  });

  it('a new choice replaces the stored one under every spelling', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ id: 's1', name: 'Near script' }] }));
    open({ type: 'run_script', script_id: 's9' });
    fireEvent.click(picker());
    fireEvent.click(await screen.findByText('Near script'));
    expect(await savedAction()).toEqual({ type: 'run_script', scriptId: 's1' });
  });
});

describe('AutomationTab — the scripts a policy can use', () => {
  const SCRIPTS = [
    { id: 'a', name: 'Script of A', orgId: 'org-a', isSystem: false },
    { id: 'b', name: 'Script of B', orgId: 'org-b', isSystem: false },
    { id: 'all', name: 'For everyone', orgId: null, isSystem: false },
    { id: 'sys', name: 'Built in', orgId: null, isSystem: true },
  ];
  const openPicker = async (orgId: string | null) => {
    render(
      <AutomationTab policyId="policy-1" linkedPolicyId={null} onLinkChanged={vi.fn()} orgId={orgId} existingLink={{
        id: 'l1', featureType: 'automation', featurePolicyId: null,
        inlineSettings: { items: [{ name: 'Nightly', enabled: true, triggers: [], actions: [{ type: 'run_script', scriptId: '' }], onFailure: 'stop' }] },
      }} />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: /Nightly/ })[0]!);
    fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!);
    await screen.findByText('For everyone');
  };
  const listed = () => [...document.querySelectorAll('[data-picker-row] .font-medium')].map((e) => e.textContent);

  // The API as it is for all organizations: `orgId` narrows the list, `includeSystem` adds the built-in ones.
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://x');
      if (url.pathname !== '/scripts') return makeJsonResponse({ data: [], pagination: { total: 0 } });
      const org = url.searchParams.get('orgId');
      const data = SCRIPTS.filter((s) => (s.isSystem ? url.searchParams.get('includeSystem') === 'true' : !org || !s.orgId || s.orgId === org))
        .filter((s) => s.name.includes(url.searchParams.get('search') ?? ''));
      return makeJsonResponse({ data, pagination: { total: data.length } });
    });
  });

  it('for a policy of one organization: its own, those for all and the built-in ones', async () => {
    await openPicker('org-a');
    expect(listed()).toEqual(['Script of A', 'For everyone', 'Built in']);
  });

  it('for a policy of the MSP: none of a single organization', async () => {
    await openPicker(null);
    expect(listed()).toEqual(['For everyone', 'Built in']);
  });
});

describe('AutomationTab — the row of an automation in a narrow window', () => {
  it('wraps, and keeps each schedule in one piece', async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: CATALOG }));
    const link = { id: 'link-1', featureType: 'automation', featurePolicyId: null, inlineSettings: { items: [{
      name: 'Nightly clean-up', enabled: true, conditions: [], actions: [], onFailure: 'stop',
      triggers: [{ kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' }, { kind: 'webhook' }],
    }] } };
    render(<AutomationTab policyId="policy-1" existingLink={link as never} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    const schedule = await screen.findByText('0 3 * * *,');
    expect(schedule).toHaveClass('inline-block');
    expect(schedule.parentElement).toHaveTextContent(/^0 3 \* \* \*, Webhook$/);
    const opener = schedule.closest('button')!;
    expect(opener).toHaveClass('flex-wrap', 'min-w-0');
    expect(opener.parentElement).toHaveClass('flex-wrap');
  });
});
