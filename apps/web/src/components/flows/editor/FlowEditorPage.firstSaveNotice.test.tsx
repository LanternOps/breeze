/**
 * #13824: the flow editor stores a version 1 flow as version 2 at the first
 * save. Before that save it says, in one line, what the save adds: the event
 * run limit (only for a flow an event starts) and Run now.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFlowForm, type FlowFormValues } from '@breeze/shared';

const api = vi.hoisted(() => ({
  getFlow: vi.fn(),
  createFlowDraft: vi.fn(),
  updateFlowDraft: vi.fn(),
  disableFlow: vi.fn(),
  validateFlowDraftDocument: vi.fn(),
}));
vi.mock('../api', async () => ({
  ...api,
  isDraftInlineFailure: (await vi.importActual<typeof import('../api')>('../api')).isDraftInlineFailure,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn().mockResolvedValue('soft') }));
vi.mock('../../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../../stores/auth', () => {
  const state = { user: { canManagePartnerWide: false } };
  return {
    registerOrgIdProvider: vi.fn(),
    useAuthStore: (sel?: (s: unknown) => unknown) => (sel ? sel(state) : state),
    getJwtClaims: () => ({ scope: 'organization', partnerId: 'p1', orgId: null }),
    fetchWithAuth: vi.fn(),
  };
});
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));
vi.mock('../../../stores/orgStore', () => {
  const state = { organizations: [], currentOrgId: 'org-1', organizationsLoaded: true, error: null, fetchOrganizations: vi.fn() };
  return { useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { subscribe: vi.fn() }) };
});
const EVENT = { kind: 'event' as const, eventType: 'device.online' as const, filter: {} };
vi.mock('./FlowFormView', () => ({
  FlowFormView: ({ values, onChange }: { values: FlowFormValues; onChange: (v: FlowFormValues) => void }) => (
    <div data-testid="mock-form">
      <span data-testid="mock-form-name">{values.name}</span>
      <button type="button" data-testid="rename" onClick={() => onChange({ ...values, name: `${values.name}!` })}>rename</button>
      <button type="button" data-testid="unrename" onClick={() => onChange({ ...values, name: values.name.replace(/!$/, '') })}>rename back</button>
      <button type="button" data-testid="add-event" onClick={() => onChange({ ...values, triggers: [...values.triggers, EVENT] as FlowFormValues['triggers'] })}>add event</button>
    </div>
  ),
}));
vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange }: { text: string; onChange: (t: string) => void }) => (
    <textarea data-testid="mock-doc" value={text} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('../FlowEnableDialog', () => ({ FlowEnableDialog: () => <div data-testid="mock-enable" /> }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { ActionError } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
import FlowEditorPage from './FlowEditorPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const values: FlowFormValues = {
  name: 'Cleanup',
  triggers: [],
  quietPeriodMinutes: 60,
  target: { kind: 'target', target: { type: 'all' } },
  actions: [{ type: 'run_script', scriptId: '33333333-3333-4333-8333-333333333333', whenOffline: 'queue' }],
  onFailure: { mode: 'stop' },
};
const validation = { valid: true, effectiveTier: 3, steps: [], issues: [] };

const TRIGGERS = {
  event: { type: 'event', event: 'device.online', filter: {} },
  schedule: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
  manual: { type: 'manual' },
  webhook: { type: 'webhook', auth: 'token' },
};
function v1(trigger: keyof typeof TRIGGERS) {
  const { triggers: _t, quietPeriodMinutes: _q, version: _v, ...rest } = compileFlowForm(values) as unknown as Record<string, unknown>;
  return { ...rest, version: 1, trigger: TRIGGERS[trigger] };
}
const v2Event = () => compileFlowForm({ ...values, triggers: [EVENT] as FlowFormValues['triggers'] });

function stored(definition: unknown, overrides: Record<string, unknown> = {}) {
  return {
    flow: {
      id: ID, slug: 'cleanup', name: 'Cleanup', description: null, ownerScope: 'organization', orgId: 'org-1', partnerId: null,
      status: 'draft', effectiveTier: 3, triggerType: 'event', definitionVersion: 3, preApprovalEligibility: {}, preApprovedStepIds: [],
      webhook: null, usage: null, convertedFrom: null, definition, ...overrides,
    },
    validation,
  };
}
const converted = (state: 'shadow' | 'switched' | 'reverted') => ({ convertedFrom: { automationId: 'a1', name: 'Job', conversionId: 'c1', state } });
const SHADOW = converted('shadow');

const notice = () => screen.getByTestId('flow-editor-first-save');
const inQuestion = () => screen.queryByTestId('flow-editor-first-save-in-question');
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
async function open(definition: unknown, overrides?: Record<string, unknown>) {
  api.getFlow.mockResolvedValue(stored(definition, overrides));
  render(<FlowEditorPage flowId={ID} />);
  await screen.findByTestId('mock-form');
}

beforeEach(() => {
  vi.resetAllMocks();
  window.location.hash = '';
  api.validateFlowDraftDocument.mockResolvedValue(validation);
  api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => stored(body.document, { definitionVersion: 4 }));
});

describe('FlowEditorPage: what the first save of a version 1 flow adds (#13824)', () => {
  it('names the event limit and Run now once there is something to save, does not hold Save, and never shows again', async () => {
    await open(v1('event'));
    expect(notice()).toBeEmptyDOMElement(); // an unchanged document is not saved, so nothing is added
    click('rename');
    expect(notice()).toHaveTextContent(/at most 60 runs a minute for each organization/);
    expect(notice()).toHaveTextContent(/Run now becomes available/);

    click('flow-editor-save');
    await screen.findByTestId('flow-editor-saved');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    expect(api.updateFlowDraft.mock.calls[0][1].document.version).toBe(2);
    expect(notice()).toBeEmptyDOMElement();
    click('rename');
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Cleanup!!');
    expect(notice()).toBeEmptyDOMElement();
  });

  it.each(['draft', 'disabled'])('Save on an unchanged flow (%s) says that nothing changed, not that it was saved', async (status) => {
    await open(v1('event'), { status });
    click('flow-editor-save');
    expect(await screen.findByTestId('flow-editor-unchanged')).toHaveTextContent('Nothing changed, so there was nothing to save.');
    expect(screen.queryByTestId('flow-editor-saved')).toBeNull();
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
    click('rename');
    click('flow-editor-save');
    expect(await screen.findByTestId('flow-editor-saved')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-unchanged')).toBeNull();
  });

  it('does not say again that nothing changed after an edit was taken back', async () => {
    await open(v1('event'));
    const region = screen.getByTestId('flow-editor-unchanged-region');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    click('flow-editor-save');
    await screen.findByTestId('flow-editor-unchanged');
    click('rename');
    expect(region).toBeEmptyDOMElement();
    click('unrename');
    expect(region).toBeEmptyDOMElement();
  });

  it('Save and enable on an unchanged flow does not say that it was saved when the dialog cannot open', async () => {
    await open(v1('event'));
    api.getFlow.mockRejectedValue(new Error('offline'));
    click('flow-editor-save-enable');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The enable dialog could not open. Try again.' }));
    expect(screen.queryByTestId('flow-editor-saved')).toBeNull();
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
  });

  it('is a status region that was there before its text, so a screen reader reads it', async () => {
    await open(v1('event'));
    const region = notice();
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    click('rename');
    expect(notice()).toBe(region);
    expect(region).toHaveTextContent(/at most 60 runs a minute/);
    expect(region).not.toHaveClass('sr-only');
    // The next edit leaves the text alone: a replaced node would be read again.
    const text = region.firstChild;
    click('rename');
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Cleanup!!');
    expect(region.firstChild).toBe(text);
  });

  it('Save and enable stores version 2 without another question, and the notice goes', async () => {
    await open(v1('event'));
    click('rename');
    api.getFlow.mockResolvedValue(stored(v2Event(), { definitionVersion: 4 }));
    click('flow-editor-save-enable');
    expect(await screen.findByTestId('mock-enable')).toBeInTheDocument();
    expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    expect(api.updateFlowDraft.mock.calls[0][1].document.version).toBe(2);
    expect(notice()).toBeEmptyDOMElement();
  });

  it.each(['schedule', 'webhook'] as const)('names no limit for a %s flow, which no event starts', async (trigger) => {
    await open(v1(trigger));
    click('rename');
    expect(notice()).toHaveTextContent(/Run now becomes available/);
    expect(notice()).not.toHaveTextContent(/60|minute/);
    // An event trigger added in the same edit is held to the limit too.
    click('add-event');
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
  });

  it('does not offer Run now as new to a manual flow, which has it already', async () => {
    await open(v1('manual'));
    click('rename');
    expect(notice()).toBeEmptyDOMElement();
    click('add-event');
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
    expect(notice()).not.toHaveTextContent(/Run now/);
  });

  it('stays when the edit is taken back, because Save still stores version 2', async () => {
    await open(v1('event'));
    click('rename');
    click('unrename');
    expect(notice()).toHaveTextContent(/at most 60/);
    click('flow-editor-save');
    await screen.findByTestId('flow-editor-saved');
    expect(api.updateFlowDraft.mock.calls[0][1].document).toMatchObject({ version: 2, name: 'Cleanup' });
  });

  it('never shows for a version 2 flow', async () => {
    await open(v2Event());
    click('rename');
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Cleanup!');
    expect(notice()).toBeEmptyDOMElement();
  });

  it('never shows for a new flow', async () => {
    render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    click('add-event');
    expect(notice()).toBeEmptyDOMElement();
  });

  it('on the Document tab it follows the version that is typed', async () => {
    await open(v1('event'));
    click('flow-editor-tab-document');
    const type = (doc: unknown) => fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    type({ ...v1('event'), name: 'Still version 1' });
    expect(notice()).toBeEmptyDOMElement();
    type({ ...(v2Event() as object), name: 'Now version 2' });
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
    type({ ...(v2Event() as object), triggers: [null, 'x'] });
    expect(notice()).not.toHaveTextContent(/60/);
  });

  it('on the Document tab it stays as it was while the JSON does not parse', async () => {
    await open(v1('event'));
    click('flow-editor-tab-document');
    const type = (value: string) => fireEvent.change(screen.getByTestId('mock-doc'), { target: { value } });
    type('{');
    expect(notice()).toBeEmptyDOMElement(); // the last document was the stored one
    type(JSON.stringify(v2Event()));
    const text = notice().firstChild;
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
    type(JSON.stringify(v2Event()).slice(0, -1));
    expect(notice().firstChild).toBe(text);
    type(JSON.stringify(v2Event()));
    expect(notice().firstChild).toBe(text);
    // A document for which nothing is said takes it away, and broken JSON after that does not bring it back.
    type(JSON.stringify(v1('event')));
    expect(notice()).toBeEmptyDOMElement();
    type('{');
    expect(notice()).toBeEmptyDOMElement();
  });

  it('says nothing for a flow moved back to its job, which neither events nor a person can start', async () => {
    await open(v1('event'), converted('reverted'));
    click('rename');
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Cleanup!');
    expect(notice()).toBeEmptyDOMElement();
  });

  it('shows for a flow that was switched over from its job', async () => {
    await open(v1('event'), converted('switched'));
    click('rename');
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
  });

  it('stays after a save that fails', async () => {
    await open(v1('event'));
    api.updateFlowDraft.mockRejectedValueOnce(new ActionError('boom', 500));
    click('rename');
    click('flow-editor-save');
    await waitFor(() => expect(screen.getByTestId('flow-editor-save')).toBeEnabled());
    expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
  });

  it.each([
    ['version 2: says nothing any more', v2Event, null],
    ['version 1 with a schedule: names only what that one adds', () => v1('schedule'), /^(?!.*60).*Run now becomes available/],
  ] as const)('a conflict and a reload that loads %s', async (_name, reloaded, expected) => {
    await open(v1('event'));
    api.updateFlowDraft.mockRejectedValueOnce(new ActionError('conflict', 409, undefined, { error: 'version_conflict' }));
    click('rename');
    click('flow-editor-save');
    await screen.findByTestId('flow-editor-conflict');
    api.getFlow.mockResolvedValue(stored(reloaded(), { definitionVersion: 9 }));
    click('flow-editor-reload');
    await waitFor(() => expect(screen.queryByTestId('flow-editor-conflict')).toBeNull());
    expect(notice()).toBeEmptyDOMElement();
    click('rename');
    if (expected) expect(notice()).toHaveTextContent(expected);
    else expect(notice()).toBeEmptyDOMElement();
  });

  describe('a flow whose save asks a question already', () => {
    it('shows it in that question, not beside Save too, and asks once', async () => {
      await open(v1('event'), SHADOW);
      click('rename');
      // Read when it appears, seen in the question.
      expect(notice()).toHaveClass('sr-only');
      expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
      click('flow-editor-save');
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByTestId('flow-editor-first-save-in-question')).toHaveTextContent(/at most 60 runs a minute.*Run now becomes available/);
      expect(dialog).toHaveTextContent(/resets the comparison/);
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
      click('flow-editor-shadow-confirm');
      expect(notice()).toHaveClass('sr-only'); // not a second time while that save runs
      await screen.findByTestId('flow-editor-saved');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
      expect(notice()).toBeEmptyDOMElement();
    });

    it('a question that was cancelled shows it again at the next Save', async () => {
      await open(v1('event'), SHADOW);
      click('rename');
      click('flow-editor-save');
      fireEvent.click(within(await screen.findByRole('dialog')).getByText('Cancel'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      click('flow-editor-save');
      await screen.findByRole('dialog');
      expect(inQuestion()).toHaveTextContent(/at most 60 runs a minute/);
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
    });

    it('shows it beside Save once the question was answered and that save failed', async () => {
      await open(v1('event'), SHADOW);
      api.updateFlowDraft.mockRejectedValueOnce(new ActionError('boom', 500));
      click('rename');
      click('flow-editor-save');
      fireEvent.click(await screen.findByTestId('flow-editor-shadow-confirm'));
      await waitFor(() => expect(screen.getByTestId('flow-editor-save')).toBeEnabled());
      expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
      expect(notice()).toHaveTextContent(/at most 60 runs a minute/);
      expect(notice()).not.toHaveClass('sr-only');
    });

    it('a version 2 flow gets the question as it was', async () => {
      await open(v2Event(), SHADOW);
      click('rename');
      click('flow-editor-save');
      expect(await screen.findByRole('dialog')).toHaveTextContent(/resets the comparison/);
      expect(inQuestion()).toBeNull();
      expect(notice()).toBeEmptyDOMElement();
    });
  });
});
