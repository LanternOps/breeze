/**
 * #14360: a flow's filter target (TargetSection, through the form) must have
 * complete conditions before Save or Save and enable sends it. A refused save
 * names the condition and sends nothing; a stored flow whose filter is left
 * exactly as it was opened still saves.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFlowForm, recognizeFlowForm, type FilterConditionGroup, type FlowFormValues } from '@breeze/shared';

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
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string) => r === 'automations' }),
}));
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const st = { user: { canManagePartnerWide: false } };
    return sel ? sel(st) : st;
  },
  getJwtClaims: () => ({ scope: 'organization', partnerId: 'p1', orgId: 'org-1' }),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: unknown) => unknown) => {
    const st = { organizations: [], currentOrgId: 'org-1' };
    return sel ? sel(st) : st;
  },
}));
// The form hands the page a target exactly as TargetSection's picker built it.
const pending = vi.hoisted(() => ({ filter: null as FilterConditionGroup | null }));
vi.mock('./FlowFormView', () => ({
  FlowFormView: ({ values, onChange }: { values: FlowFormValues; onChange: (v: FlowFormValues) => void }) => (
    <div>
      <button
        type="button"
        data-testid="stub-set-filter"
        onClick={() => onChange({ ...values, target: { kind: 'target', target: { type: 'filter', filter: pending.filter ?? undefined } } })}
      >
        set filter
      </button>
      <button type="button" data-testid="stub-rename" onClick={() => onChange({ ...values, name: `${values.name}!` })}>rename</button>
    </div>
  ),
}));
vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange, hideNoIssues }: { text: string; onChange: (t: string) => void; hideNoIssues?: boolean }) => (
    <>
      <textarea data-testid="stub-doc" value={text} onChange={(e) => onChange(e.target.value)} />
      <span data-testid="stub-doc-hide-no-issues">{String(Boolean(hideNoIssues))}</span>
    </>
  ),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../FlowEnableDialog', () => ({ FlowEnableDialog: () => <div data-testid="mock-enable" /> }));

import { ActionError } from '@/lib/runAction';
import FlowEditorPage from './FlowEditorPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const SCRIPT = '33333333-3333-4333-8333-333333333333';
const BLANK: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] };
const base: FlowFormValues = {
  name: 'Nightly cleanup',
  triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
  quietPeriodMinutes: 60,
  target: { kind: 'target', target: { type: 'all' } },
  actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
  onFailure: { mode: 'stop' },
};
const validation = { valid: true, effectiveTier: 3, steps: [], issues: [] };

/** Keys in the order Postgres jsonb returns them (shorter first, then bytewise), as a stored row comes back. */
function jsonbOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(jsonbOrder) as T;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(keys.map((k) => [k, jsonbOrder((value as Record<string, unknown>)[k])])) as T;
  }
  return value;
}

function flow(definition: unknown) {
  return {
    id: ID, slug: 'nightly_cleanup', name: 'Nightly cleanup', description: null, ownerScope: 'organization',
    orgId: 'org-1', partnerId: null, status: 'draft', effectiveTier: 3, triggerType: 'schedule',
    definitionVersion: 3, updatedAt: '2026-11-21T00:00:00.000Z', createdAt: '2026-11-21T00:00:00.000Z',
    createdByUserId: 'u1', aiSessionId: null, enabledPublicationSeq: null, enabledAt: null, enabledByUserId: null,
    pausedReason: null, preApprovalEligibility: {}, preApprovedStepIds: [], webhook: null, usage: null,
    convertedFrom: null, lastAdmissionRefusal: null, definition,
  };
}

/** The filter the saved document targets, read back the way the form reads it. */
function sentFilter(document: unknown) {
  const recognized = recognizeFlowForm(document);
  if (!recognized.formShaped) throw new Error('saved document is not form-shaped');
  const target = recognized.values.target;
  return target.kind === 'target' ? target.target : target;
}

async function openWithFilter(filter: FilterConditionGroup | null, stored: FlowFormValues = base) {
  pending.filter = filter;
  api.getFlow.mockResolvedValue({ flow: flow(compileFlowForm(stored)), validation });
  render(<FlowEditorPage flowId={ID} />);
  fireEvent.click(await screen.findByTestId('stub-set-filter'));
}

async function expectRefused(message: RegExp) {
  for (const button of ['flow-editor-save', 'flow-editor-save-enable']) {
    fireEvent.click(screen.getByTestId(button));
    expect(await screen.findByTestId('flow-editor-target-filter-incomplete')).toHaveTextContent(message);
  }
  await new Promise((r) => setTimeout(r, 0));
  expect(api.updateFlowDraft).not.toHaveBeenCalled();
  expect(api.createFlowDraft).not.toHaveBeenCalled();
}

async function saveAndReadDocument() {
  fireEvent.click(screen.getByTestId('flow-editor-save'));
  await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId('flow-editor-target-filter-incomplete')).toBeNull();
  return api.updateFlowDraft.mock.calls[0]![1].document as unknown;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  api.validateFlowDraftDocument.mockResolvedValue(validation);
  api.updateFlowDraft.mockImplementation(async (_id: string, { document }: { document: unknown }) => ({ flow: flow(document), validation }));
});

describe('FlowEditorPage — a filter target needs complete conditions (#14360)', () => {
  it('refuses a blank condition on Save and on Save and enable, and names it', async () => {
    await openWithFilter(BLANK);
    await expectRefused(/"Hostname"/);
  });

  // #14387: "No validation issues." beside the message that refuses the
  // filter read as a contradiction; the panel says nothing while it shows.
  it('does not say "No validation issues." while the filter message shows', async () => {
    await openWithFilter(BLANK);
    expect(screen.getByTestId('flow-issues-none')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-filter-incomplete')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-issues-none')).toBeNull();
    // Nothing to list: no empty "Issues" section either.
    expect(screen.queryByTestId('flow-issues')).toBeNull();
  });

  it('tells the Document tab to say nothing either while the filter message shows', async () => {
    api.getFlow.mockResolvedValue({ flow: flow(compileFlowForm(base)), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    expect(await screen.findByTestId('stub-doc-hide-no-issues')).toHaveTextContent('false');
    const typed = compileFlowForm({ ...base, target: { kind: 'target', target: { type: 'filter', filter: BLANK } } });
    fireEvent.change(screen.getByTestId('stub-doc'), { target: { value: JSON.stringify(typed) } });
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-filter-incomplete')).toBeInTheDocument();
    expect(screen.getByTestId('stub-doc-hide-no-issues')).toHaveTextContent('true');
  });

  it('refuses a blank condition inside a nested group and names it', async () => {
    await openWithFilter({
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { operator: 'OR', conditions: [{ field: 'osVersion', operator: 'equals', value: '' }] },
      ],
    });
    await expectRefused(/"OS Version"/);
  });

  it('refuses an empty nested group', async () => {
    await openWithFilter({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { operator: 'OR', conditions: [] }] });
    await expectRefused(/empty condition group/);
  });

  it('refuses a new flow with a blank condition', async () => {
    pending.filter = BLANK;
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('stub-set-filter'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-filter-incomplete')).toHaveTextContent(/"Hostname"/);
    await new Promise((r) => setTimeout(r, 0));
    expect(api.createFlowDraft).not.toHaveBeenCalled();
  });

  it('accepts a condition whose operator takes no value', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'isNull', value: '' }] };
    await openWithFilter(filter);
    expect(sentFilter(await saveAndReadDocument())).toEqual({ type: 'filter', filter });
  });

  it('accepts a ready-made yes/no condition stored as the text "yes"', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'alerts.critical', operator: 'equals', value: 'yes' }] };
    await openWithFilter(filter);
    expect(sentFilter(await saveAndReadDocument())).toEqual({ type: 'filter', filter });
  });

  it('sends a complete filter exactly as built', async () => {
    const filter: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { operator: 'OR', conditions: [{ field: 'osVersion', operator: 'equals', value: '11' }] },
      ],
    };
    await openWithFilter(filter);
    const document = await saveAndReadDocument();
    expect(document).toEqual(compileFlowForm({ ...base, target: { kind: 'target', target: { type: 'filter', filter } } }));
  });

  it('refuses a blank condition typed on the Document tab', async () => {
    api.getFlow.mockResolvedValue({ flow: flow(compileFlowForm(base)), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    const typed = compileFlowForm({ ...base, target: { kind: 'target', target: { type: 'filter', filter: BLANK } } });
    fireEvent.change(await screen.findByTestId('stub-doc'), { target: { value: JSON.stringify(typed) } });
    await expectRefused(/"Hostname"/);
  });

  /** Opens the stored flow on the Document tab and types `document` in place of its text. */
  async function typeDocument(document: unknown, stored: FlowFormValues = base) {
    api.getFlow.mockResolvedValue({ flow: flow(jsonbOrder(compileFlowForm(stored))), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    fireEvent.change(await screen.findByTestId('stub-doc'), { target: { value: JSON.stringify(document) } });
  }
  const withFilter = (filter: FilterConditionGroup): FlowFormValues => ({ ...base, target: { kind: 'target', target: { type: 'filter', filter } } });

  it('counts a value that is one flow template as complete, on a number, yes/no or date field (the run renders it)', async () => {
    const filter: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hardware.cpuCores', operator: 'greaterThan', value: '{{inputs.cores}}' },
        { field: 'patches.pending', operator: 'equals', value: '{{ inputs.needsPatches }}' },
        { field: 'lastSeenAt', operator: 'after', value: '{{inputs.since}}' },
      ],
    };
    const typed = compileFlowForm(withFilter(filter));
    await typeDocument(typed);
    expect(await saveAndReadDocument()).toEqual(typed);
  });

  it('counts templated range and duration values as complete', async () => {
    const filter: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hardware.cpuCores', operator: 'between', value: { from: '{{inputs.min}}', to: '{{inputs.max}}' } as never },
        { field: 'lastSeenAt', operator: 'withinLast', value: { amount: '{{inputs.days}}', unit: 'days' } as never },
      ],
    };
    const typed = compileFlowForm(withFilter(filter));
    await typeDocument(typed);
    expect(await saveAndReadDocument()).toEqual(typed);
  });

  it('still refuses a templated range with a blank end', async () => {
    await typeDocument(compileFlowForm(withFilter({
      operator: 'AND',
      conditions: [{ field: 'hardware.cpuCores', operator: 'between', value: { from: '{{inputs.min}}', to: '' } as never }],
    })));
    await expectRefused(/"CPU Cores"/);
  });

  it('still refuses a blank condition beside a template value', async () => {
    await typeDocument(compileFlowForm(withFilter({
      operator: 'AND',
      conditions: [
        { field: 'hardware.cpuCores', operator: 'greaterThan', value: '{{inputs.cores}}' },
        { field: 'osVersion', operator: 'equals', value: '' },
      ],
    })));
    await expectRefused(/"OS Version"/);
  });

  it('refuses a number field whose value is a template with text around it', async () => {
    await typeDocument(compileFlowForm(withFilter({
      operator: 'AND',
      conditions: [{ field: 'hardware.cpuCores', operator: 'greaterThan', value: 'about {{inputs.cores}}' }],
    })));
    await expectRefused(/"CPU Cores"/);
  });

  it('exempts a stored blank filter only on the step it was stored on: a copy on another step is refused', async () => {
    const stored = compileFlowForm(withFilter(BLANK));
    const first = stored.steps[0]!;
    const copied = { ...stored, steps: [...stored.steps, { ...first, id: 'a1_run_script' }] };
    await typeDocument(copied, withFilter(BLANK));
    await expectRefused(/"Hostname"/);
  });

  it('refuses a stored blank filter moved onto another step id', async () => {
    const stored = compileFlowForm(withFilter(BLANK));
    const moved = { ...stored, steps: stored.steps.map((st, i) => (i === 0 ? { ...st, id: 'a5_run_script' } : st)) };
    await typeDocument(moved, withFilter(BLANK));
    await expectRefused(/"Hostname"/);
  });

  it('clears the message when Reload replaces the document', async () => {
    api.updateFlowDraft.mockRejectedValue(new ActionError('conflict', 409, undefined, { error: 'version_conflict' }));
    pending.filter = BLANK;
    api.getFlow.mockResolvedValue({ flow: flow(compileFlowForm(base)), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('stub-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-conflict')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('stub-set-filter'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-filter-incomplete')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-reload'));
    await waitFor(() => expect(api.getFlow).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('flow-editor-target-filter-incomplete')).toBeNull());
  });

  it('saves a stored flow whose blank filter is left as it was opened', async () => {
    const stored: FlowFormValues = { ...base, target: { kind: 'target', target: { type: 'filter', filter: BLANK } } };
    // As the API returns it: the jsonb column reorders keys ({ field, value, operator }), while the form rebuilds them in schema order.
    const definition = jsonbOrder(compileFlowForm(stored));
    expect(Object.keys((definition.steps[0]!.input as { target: { filter: { conditions: object[] } } }).target.filter.conditions[0]!)).toEqual(['field', 'value', 'operator']);
    api.getFlow.mockResolvedValue({ flow: flow(definition), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('stub-rename'));
    const document = await saveAndReadDocument();
    expect((document as { name: string }).name).toBe('Nightly cleanup!');
    expect(sentFilter(document)).toEqual({ type: 'filter', filter: BLANK });
  });

  it('refuses a stored flow once its blank filter is edited into another incomplete one', async () => {
    await openWithFilter(
      { operator: 'AND', conditions: [{ field: 'osVersion', operator: 'contains', value: '' }] },
      { ...base, target: { kind: 'target', target: { type: 'filter', filter: BLANK } } },
    );
    await expectRefused(/"OS Version"/);
  });
});
