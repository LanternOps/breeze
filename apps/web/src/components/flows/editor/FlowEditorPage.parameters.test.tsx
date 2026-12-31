/**
 * A parameter name that the form refuses is not in the document: Save must not
 * store the name before it, and the way to the Document tab must not drop it.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFlowForm, type FlowFormValues } from '@breeze/shared';
import { CHANNEL, MockDeviceTargetSelector, SCRIPT } from './formTestUtils';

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
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const st = { user: { canManagePartnerWide: false } };
    return sel ? sel(st) : st;
  },
  getJwtClaims: () => ({ scope: 'organization', partnerId: 'p1', orgId: 'org-1' }),
  fetchWithAuth,
}));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));
vi.mock('../../../stores/orgStore', () => {
  const st = { organizations: [], currentOrgId: 'org-1' };
  const useOrgStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(st) : st), { subscribe: () => () => {}, getState: () => st });
  return { useOrgStore };
});
vi.mock('../../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: MockDeviceTargetSelector }));
vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange, readOnly }: { text: string; onChange: (t: string) => void; readOnly?: boolean }) => (
    <textarea data-testid="stub-doc" readOnly={readOnly} value={text} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../FlowEnableDialog', () => ({ FlowEnableDialog: () => <div data-testid="mock-enable" /> }));

import { resetFlowLookups } from '../flowLookups';
import FlowEditorPage from './FlowEditorPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const eventFlow: FlowFormValues = {
  name: 'On offline',
  triggers: [{ kind: 'event', eventType: 'device.offline', filter: {} }],
  quietPeriodMinutes: 60,
  target: { kind: 'trigger_device' },
  actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue', parameters: { A: '1', B: '2' } }],
  onFailure: { mode: 'stop' },
};
const validation = { valid: true, effectiveTier: 3, steps: [], issues: [] };

function flowDto(definition: unknown) {
  return {
    id: ID, slug: 'on_offline', name: 'On offline', description: null, ownerScope: 'organization',
    orgId: 'org-1', partnerId: null, status: 'draft', effectiveTier: 3, triggerType: 'event',
    definitionVersion: 3, updatedAt: '2026-11-21T00:00:00.000Z', createdAt: '2026-11-21T00:00:00.000Z',
    createdByUserId: 'u1', aiSessionId: null, enabledPublicationSeq: null, enabledAt: null, enabledByUserId: null,
    pausedReason: null, preApprovalEligibility: {}, preApprovedStepIds: [], webhook: null, usage: null,
    convertedFrom: null, lastAdmissionRefusal: null, definition,
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  resetFlowLookups();
  fetchWithAuth.mockImplementation(async (url: string) =>
    url.startsWith('/scripts') ? json({ data: [{ id: SCRIPT, name: 'Cleanup', parameters: [{ name: 'folder', type: 'string', required: true }] }] }) : json({ data: [{ id: CHANNEL, name: 'Ops', type: 'email' }] }),
  );
  api.validateFlowDraftDocument.mockResolvedValue(validation);
  api.getFlow.mockResolvedValue({ flow: flowDto(compileFlowForm(eventFlow)), validation });
  api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: { ...flowDto(body.document), definitionVersion: 4 }, validation }));
});

const names = () => screen.getAllByRole('textbox', { name: 'Parameter name' }) as HTMLInputElement[];
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const sentParameters = () => {
  const { document } = api.updateFlowDraft.mock.lastCall![1] as { document: { steps: Array<{ input: { parameters?: unknown } }> } };
  return document.steps[0]!.input.parameters;
};

describe('FlowEditorPage: a refused parameter name', () => {
  it('holds Save and Save and enable, says so, and saves the corrected name', async () => {
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByLabelText(/^folder/)).toBeRequired();
    type(names()[1]!, 'A');
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(screen.getByTestId('flow-editor-names-held')).toHaveTextContent('A parameter name is refused');
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    expect(api.updateFlowDraft).not.toHaveBeenCalled();

    type(names()[1]!, 'C');
    expect(screen.queryByTestId('flow-editor-names-held')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledOnce());
    expect(sentParameters()).toEqual({ A: '1', C: '2' });
  });

  it('keeps the form open when the Document tab is asked for, with the name as typed', async () => {
    render(<FlowEditorPage flowId={ID} />);
    await screen.findByLabelText(/^folder/);
    type(names()[1]!, 'A');
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    expect(screen.queryByTestId('stub-doc')).toBeNull();
    expect(screen.getByTestId('flow-editor-names-held')).toBeInTheDocument();
    expect(names().map((n) => n.value)).toEqual(['A', 'A']);
    type(names()[1]!, 'C');
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    expect((screen.getByTestId('stub-doc') as HTMLTextAreaElement).value).toContain('"C": "2"');
  });

  it('is still there, and still holds Save, after Back to the Document tab', async () => {
    render(<FlowEditorPage flowId={ID} />);
    await screen.findByLabelText(/^folder/);
    type(names()[1]!, 'A');
    act(() => { window.location.hash = 'document'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByTestId('stub-doc')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
    expect(await screen.findByTestId('flow-editor-names-held')).toBeInTheDocument();
    expect(names().map((n) => n.value)).toEqual(['A', 'A']);
    expect(await screen.findByText('Another parameter already has this name.')).toBeInTheDocument();
  });

  const goTo = (tab: string) => act(async () => { window.location.hash = tab; window.dispatchEvent(new HashChangeEvent('hashchange')); });

  it('makes the document read-only after Back, says why, and typing there does not drop it', async () => {
    render(<FlowEditorPage flowId={ID} />);
    await screen.findByLabelText(/^folder/);
    type(names()[1]!, 'A');
    await goTo('document');
    const doc = screen.getByTestId('stub-doc') as HTMLTextAreaElement;
    const before = doc.value;
    expect(doc.readOnly).toBe(true);
    expect(screen.getByTestId('flow-editor-names-document')).toHaveTextContent('A parameter name on the Form tab is refused.');
    type(doc, `${before} `);
    expect(doc.value).toBe(before);
    await goTo('form');
    expect(names().map((n) => n.value)).toEqual(['A', 'A']);
    type(names()[1]!, 'C');
    await goTo('document');
    expect((screen.getByTestId('stub-doc') as HTMLTextAreaElement).readOnly).toBe(false);
    expect(screen.queryByTestId('flow-editor-names-document')).toBeNull();
  });

  it('is not taken over because the scripts could not be read again', async () => {
    render(<FlowEditorPage flowId={ID} />);
    await screen.findByLabelText(/^folder/);
    type(names()[1]!, 'folder');
    await goTo('document');
    resetFlowLookups();
    fetchWithAuth.mockImplementation(async () => new Response('{}', { status: 500 }));
    await goTo('form');
    expect(await screen.findByTestId('flow-form-lists-failed')).toBeInTheDocument();
    expect(names().map((n) => n.value)).toEqual(['A', 'folder']);
    expect(names()[1]).toHaveAccessibleDescription(/Another parameter already has this name\./);
    // Another row is edited meanwhile: that does not take it over either.
    type(names()[0]!, 'A2');
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
    await goTo('document');
    expect((screen.getByTestId('stub-doc') as HTMLTextAreaElement).value).toContain('"B": "2"');
  });
});

describe('FlowEditorPage: the page itself', () => {
  it('calls a flow a flow, and its tabs move with the arrow keys', async () => {
    const { unmount } = render(<FlowEditorPage />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^New flow$/);
    unmount();
    render(<FlowEditorPage flowId={ID} />);
    const form = await screen.findByRole('tab', { name: 'Form' });
    expect(screen.getByRole('tabpanel', { name: 'Form' })).toContainElement(screen.getByTestId('flow-form-name'));
    fireEvent.keyDown(form, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Document' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#document');
    expect(screen.getByRole('tabpanel', { name: 'Document' })).toContainElement(screen.getByTestId('stub-doc'));
  });
});
