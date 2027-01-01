/**
 * Flows completion W01e (#12438) Task E2: the manual flow editor shell.
 *
 * Pinned: a form-shaped document opens in the form and a non-form one opens
 * read-only on the Document tab; saves send expectedVersion and never a PUT
 * for an unchanged document (a PUT bumps the draft and invalidates a minted
 * webhook secret, Decision P17); a 409 keeps the unsaved document; Save and
 * enable re-fetches the flow so the dialog gets real pre-approval
 * eligibility; webhook flows are saved here and enabled on the flow page
 * (Decision P21).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  // The real classifier, so the inline-versus-toast split under test is the shipped one.
  isDraftInlineFailure: (await vi.importActual<typeof import('../api')>('../api')).isDraftInlineFailure,
}));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn().mockResolvedValue('soft') }));
vi.mock('@/lib/navigation', () => nav);
const gate = vi.hoisted(() => ({ value: { enabled: true, loaded: true } }));
vi.mock('../../../stores/featuresStore', () => ({ useFlowsGate: () => gate.value }));
const perms = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'automations' && (a === 'read' || (a === 'write' && perms.write)) }),
}));
const authState = vi.hoisted(() => ({ user: { canManagePartnerWide: false } as { canManagePartnerWide?: boolean } }));
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => (sel ? sel(authState) : authState),
  getJwtClaims: () => ({ scope: authState.user.canManagePartnerWide ? 'partner' : 'organization', partnerId: 'p1', orgId: null }),
  fetchWithAuth: vi.fn(),
}));
const jwt = vi.hoisted(() => ({ value: { status: 'unresolved' } as unknown }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => jwt.value }));
const orgs = vi.hoisted(() => ({
  value: { organizations: [], currentOrgId: 'org-1', organizationsLoaded: true, error: null, fetchOrganizations: vi.fn() } as {
    organizations: Array<{ id: string; name: string }>; currentOrgId: string | null; organizationsLoaded: boolean; error: string | null;
    fetchOrganizations: ReturnType<typeof vi.fn>;
  },
}));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: unknown) => unknown) => (sel ? sel(orgs.value) : orgs.value),
}));
vi.mock('./FlowFormView', () => ({
  FlowFormView: ({ values, onChange, readOnly, orgId }: { values: FlowFormValues; onChange: (v: FlowFormValues) => void; readOnly?: boolean; orgId?: string }) => (
    <div data-testid="mock-form" data-readonly={String(!!readOnly)} data-org={orgId ?? ''} data-target={JSON.stringify(values.target)}>
      <span data-testid="mock-form-name">{values.name}</span>
      <button type="button" data-testid="mock-form-rename" onClick={() => onChange({ ...values, name: `${values.name}!` })}>rename</button>
      <button type="button" data-testid="mock-form-pick-all" onClick={() => onChange({ ...values, target: { kind: 'target', target: { type: 'all' } } })}>all devices</button>
      <button type="button" data-testid="mock-form-pick-device" onClick={() => onChange({ ...values, target: { kind: 'target', target: { type: 'devices', deviceIds: ['66666666-6666-4666-8666-666666666666'] } } })}>one device</button>
      <button type="button" data-testid="mock-form-bad-cron" onClick={() => onChange({ ...values, triggers: [{ kind: 'schedule', cron: 'nope', timezone: 'UTC' }] })}>bad cron</button>
    </div>
  ),
}));
const zone = vi.hoisted(() => ({ value: 'Europe/Paris' }));
vi.mock('../../../hooks/useDefaultTimezone', () => ({ useDefaultTimezone: () => zone.value }));
vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange, parseError }: { text: string; onChange: (t: string) => void; parseError: string | null }) => (
    <div>
      <textarea data-testid="mock-doc" value={text} onChange={(e) => onChange(e.target.value)} />
      {parseError && <p data-testid="flow-editor-parse-error">{parseError}</p>}
    </div>
  ),
}));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../shared/Toast', () => toast);
vi.mock('../FlowEnableDialog', () => ({
  FlowEnableDialog: ({ flow, onEnabled, onClose }: { flow: { preApprovalEligibility: unknown }; onEnabled: (r: unknown) => void; onClose: () => void }) => (
    <div data-testid="mock-enable" data-eligibility={JSON.stringify(flow.preApprovalEligibility)}>
      <button type="button" data-testid="mock-enable-close" onClick={onClose}>close</button>
      <button type="button" data-testid="mock-enable-ok" onClick={() => onEnabled({ ok: true, webhookSecretInvalidated: false })}>ok</button>
      <button type="button" data-testid="mock-enable-cleared" onClick={() => onEnabled({ ok: true, webhookSecretInvalidated: true })}>cleared</button>
    </div>
  ),
}));

import { ActionError } from '@/lib/runAction';
import FlowEditorPage from './FlowEditorPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const SCRIPT = '33333333-3333-4333-8333-333333333333';
const values: FlowFormValues = {
  name: 'Nightly cleanup',
  triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
  quietPeriodMinutes: 60,
  target: { kind: 'target', target: { type: 'all' } },
  actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
  onFailure: { mode: 'stop' },
};
const validation = { valid: true, effectiveTier: 3, steps: [{ id: 'a0_run_script', tool: 'run_script_on_targets', source: 'builtin', tier: 3, approval: 'default' }], issues: [] };

function flow(overrides: Record<string, unknown> = {}, definition: unknown = compileFlowForm(values)) {
  return {
    id: ID, slug: 'nightly_cleanup', name: 'Nightly cleanup', description: null, ownerScope: 'organization',
    orgId: 'org-1', partnerId: null, status: 'draft', effectiveTier: 3, triggerType: 'schedule',
    definitionVersion: 3, updatedAt: '2026-11-21T00:00:00.000Z', createdAt: '2026-11-21T00:00:00.000Z',
    createdByUserId: 'u1', aiSessionId: null, enabledPublicationSeq: null, enabledAt: null, enabledByUserId: null,
    pausedReason: null, preApprovalEligibility: {}, preApprovedStepIds: [], webhook: null, usage: null,
    convertedFrom: null, lastAdmissionRefusal: null, definition, ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  gate.value = { enabled: true, loaded: true };
  perms.write = true;
  authState.user = { canManagePartnerWide: false };
  jwt.value = { status: 'unresolved' };
  orgs.value = { organizations: [], currentOrgId: 'org-1', organizationsLoaded: true, error: null, fetchOrganizations: vi.fn() };
  api.validateFlowDraftDocument.mockResolvedValue(validation);
  api.getFlow.mockResolvedValue({ flow: flow(), validation });
});

describe('FlowEditorPage: a flow that could not be read', () => {
  it.each([
    ['a server fault', new ActionError('boom', 500)],
    ['a network error', new TypeError('Failed to fetch')],
  ])('%s offers a Retry that reads the flow again', async (_name, failure) => {
    api.getFlow.mockRejectedValueOnce(failure);
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-error')).toHaveTextContent('Could not load flows.');
    fireEvent.click(screen.getByTestId('flow-error-action'));
    expect(await screen.findByTestId('mock-form-name')).toHaveTextContent('Nightly cleanup');
    expect(screen.queryByTestId('flow-error')).toBeNull();
    expect(api.getFlow).toHaveBeenCalledTimes(2);
  });

  it('a refusal says that access is missing, without Retry', async () => {
    api.getFlow.mockRejectedValue(new ActionError('no', 403));
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-forbidden-retry')).toBeNull();
    expect(screen.queryByTestId('flow-error')).toBeNull();
  });

  it('a missing flow is not found, with a way back', async () => {
    api.getFlow.mockRejectedValue(new ActionError('gone', 404));
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-not-found')).toBeInTheDocument();
    expect(screen.getByTestId('flow-not-found-home')).toHaveAttribute('href', '/flows');
  });
});

describe('FlowEditorPage', () => {
  it('a form-shaped draft opens in the form', async () => {
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('mock-form-name')).toHaveTextContent('Nightly cleanup');
    expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'false');
    expect(screen.queryByTestId('flow-editor-not-form-shaped')).toBeNull();
    expect(screen.getByTestId('flow-editor-tab-form')).toHaveAttribute('aria-selected', 'true');
  });

  it('a non-form document opens read-only with the Document tab active', async () => {
    const doc = { ...compileFlowForm(values), limits: { monthlyRuns: 5 } };
    api.getFlow.mockResolvedValue({ flow: flow({}, doc), validation });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('mock-doc')).toBeInTheDocument();
    expect(screen.getByTestId('flow-editor-tab-document')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
    expect(await screen.findByTestId('flow-editor-not-form-shaped')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-form')).toBeNull();
    expect(screen.getByTestId('flow-steps')).toBeInTheDocument();
  });

  it.each([
    ['takes the partner zone that is read after the form opened', false, 'America/Denver'],
    ['keeps what the person already edited', true, 'Europe/Paris'],
  ])('a new flow %s (#15049)', async (_name, editFirst, expected) => {
    const page = render(<FlowEditorPage />);
    await screen.findByTestId('mock-form-pick-all');
    if (editFirst) fireEvent.click(screen.getByTestId('mock-form-rename'));
    zone.value = 'America/Denver';
    try {
      page.rerender(<FlowEditorPage />);
      fireEvent.click(screen.getByRole('tab', { name: /document/i }));
      expect((await screen.findByTestId<HTMLTextAreaElement>('mock-doc')).value).toContain(expected);
    } finally {
      zone.value = 'Europe/Paris';
    }
  });

  it('Save on a new flow creates and navigates to edit', async () => {
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all')); // a new flow starts with no devices chosen
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.createFlowDraft).toHaveBeenCalledTimes(1));
    const body = api.createFlowDraft.mock.calls[0][0];
    expect(body.document.name).toBe('!');
    expect(body.orgId).toBe('org-1');
    expect(body.ownerScope).toBeUndefined();
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${ID}/edit`));
  });

  it('a new flow starts with no devices chosen: Save and Save and enable are held, on the Form tab, and nothing is created (#14538 review)', async () => {
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    // The Devices section is on the Form tab: the hold brings the person there.
    expect(screen.getByTestId('flow-editor-tab-form')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await new Promise((r) => setTimeout(r, 20));
    expect(api.createFlowDraft).not.toHaveBeenCalled();
  });

  it('a second Save while leaving for the edit page creates nothing more', async () => {
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    nav.navigateTo.mockReturnValue(new Promise(() => {})); // the page fetch never finishes in this test
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all')); // a new flow starts with no devices chosen
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${ID}/edit`));
    expect(screen.getByTestId('flow-editor-save')).toBeDisabled();
    expect(screen.getByTestId('flow-editor-save-enable')).toBeDisabled();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    await new Promise((r) => setTimeout(r, 0));
    expect(api.createFlowDraft).toHaveBeenCalledTimes(1);
  });

  it('Save on an existing flow sends expectedVersion and holds the returned version and document', async () => {
    const renamed = compileFlowForm({ ...values, name: 'Nightly cleanup!' });
    api.updateFlowDraft.mockResolvedValue({ flow: flow({ definitionVersion: 4 }, renamed), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.updateFlowDraft.mock.calls[0][1].expectedVersion).toBe(3);
    // A second Save with nothing changed since sends no PUT (the baseline moved to the saved document).
    fireEvent.click(await screen.findByTestId('flow-editor-save'));
    await screen.findByTestId('flow-editor-saved');
    expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    // And the next change saves against version 4.
    fireEvent.click(screen.getByTestId('mock-form-rename'));
    api.updateFlowDraft.mockResolvedValue({ flow: flow({ definitionVersion: 5 }, compileFlowForm({ ...values, name: 'Nightly cleanup!!' })), validation });
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(2));
    expect(api.updateFlowDraft.mock.calls[1][1].expectedVersion).toBe(4);
  });

  describe('version 2 documents and trigger ids (#13841)', () => {
    const v1Doc = () => {
      const { triggers: _t, quietPeriodMinutes: _q, version: _v, ...rest } = compileFlowForm(values) as unknown as Record<string, unknown>;
      return { ...rest, version: 1, trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' } };
    };
    const mintIds = (doc: unknown) => {
      const d = doc as { triggers: Array<Record<string, unknown>> };
      return { ...d, triggers: d.triggers.map((tr, i) => ({ ...tr, id: `77777777-7777-4777-8777-00000000000${i}` })) };
    };

    it('a stored v1 flow saved after a form edit is written as version 2 with a one-item trigger list and no id', async () => {
      api.getFlow.mockResolvedValue({ flow: flow({}, v1Doc()), validation });
      api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, mintIds(body.document)), validation }));
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId('mock-form-rename'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
      const sent = api.updateFlowDraft.mock.calls[0][1].document;
      expect(sent.version).toBe(2);
      expect(sent.name).toBe('Nightly cleanup!');
      expect(sent.triggers).toEqual([{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }]);
      expect(sent.quietPeriodMinutes).toBe(0);
      expect(sent.trigger).toBeUndefined();
      expect(sent.steps).toEqual((compileFlowForm(values) as { steps: unknown }).steps);
    });

    it('a stored v2 flow saved after an unrelated edit keeps its trigger ids, filter, webhook fields and quiet period', async () => {
      const stored = ({
        ...(compileFlowForm(values) as Record<string, unknown>),
        quietPeriodMinutes: 90,
        triggers: [
          { id: '66666666-6666-4666-8666-66666666660a', kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
          { id: '66666666-6666-4666-8666-66666666660b', kind: 'event', eventType: 'device.online', filter: { siteName: 'HQ', count: 3, on: false } },
          { id: '66666666-6666-4666-8666-66666666660c', kind: 'webhook', auth: 'token', devicePath: 'body.devices' },
        ],
      }) as { triggers: unknown };
      api.getFlow.mockResolvedValue({ flow: flow({}, stored), validation });
      api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, body.document), validation }));
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId('mock-form-rename'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
      const sent = api.updateFlowDraft.mock.calls[0][1].document;
      expect(sent.triggers).toEqual(stored.triggers);
      expect(sent.quietPeriodMinutes).toBe(90);
    });

    it('a trigger the list marks invalid holds Save from the form and says why; nothing is sent', async () => {
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId('mock-form-bad-cron'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      expect(await screen.findByTestId('flow-editor-triggers-invalid')).toBeInTheDocument();
      await new Promise((r) => setTimeout(r, 20));
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
      // The next edit clears the notice.
      fireEvent.click(screen.getByTestId('mock-form-rename'));
      expect(screen.queryByTestId('flow-editor-triggers-invalid')).toBeNull();
    });

    it('a stored v1 flow saved with no edit sends no PUT', async () => {
      api.getFlow.mockResolvedValue({ flow: flow({}, v1Doc()), validation });
      render(<FlowEditorPage flowId={ID} />);
      await screen.findByTestId('mock-form');
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await screen.findByTestId('flow-editor-unchanged');
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
    });

    it('after a save whose response carries minted trigger ids, Save again sends no second PUT', async () => {
      api.getFlow.mockResolvedValue({ flow: flow({}, v1Doc()), validation });
      api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, mintIds(body.document)), validation }));
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId('mock-form-rename'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
      await screen.findByTestId('flow-editor-saved');
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await new Promise((r) => setTimeout(r, 20));
      expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    });

    it('a new flow is created as version 2 with a trigger list and a 60 minute quiet period', async () => {
      api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
      render(<FlowEditorPage />);
      fireEvent.click(await screen.findByTestId('mock-form-pick-all')); // a new flow starts with no devices chosen
      fireEvent.click(await screen.findByTestId('mock-form-rename'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await waitFor(() => expect(api.createFlowDraft).toHaveBeenCalledTimes(1));
      const doc = api.createFlowDraft.mock.calls[0][0].document;
      expect(doc.version).toBe(2);
      expect(doc.triggers).toEqual([expect.objectContaining({ kind: 'schedule', cron: '0 2 * * *' })]);
      expect(doc.quietPeriodMinutes).toBe(60);
    });

    it('switching a new flow from partner-wide to organization drops the webhook resolver', async () => {
      authState.user = { canManagePartnerWide: true };
      api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
      render(<FlowEditorPage />);
      fireEvent.click(await screen.findByTestId('flow-editor-owner-partner'));
      fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
      const doc = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
      doc.name = 'Hook';
      doc.steps[0].input.scriptId = SCRIPT;
      doc.steps[0].input.target = { type: 'all' };
      doc.triggers = [{ kind: 'webhook', auth: 'hmac', devicePath: 'body.device', orgResolver: { path: 'body.org', kind: 'breeze_org_id' } }];
      fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
      fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
      expect(await screen.findByTestId('mock-form-name')).toHaveTextContent('Hook');
      fireEvent.click(screen.getByTestId('flow-editor-owner-org'));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      await waitFor(() => expect(api.createFlowDraft).toHaveBeenCalledTimes(1));
      expect(api.createFlowDraft.mock.calls[0][0].document.triggers).toEqual([{ kind: 'webhook', auth: 'hmac', devicePath: 'body.device' }]);
    });
  });

  it('an enabled flow is read-only and Disable and edit confirms what is cancelled', async () => {
    api.getFlow.mockResolvedValueOnce({ flow: flow({ status: 'enabled' }), validation });
    api.getFlow.mockResolvedValueOnce({ flow: flow({ status: 'disabled' }), validation });
    api.disableFlow.mockResolvedValue({ ok: true, cancelledRuns: 0 });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-enabled-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
    expect(screen.queryByTestId('flow-editor-save')).toBeNull();
    // Opening the editor on an enabled flow never disables it (spec §3.1).
    expect(api.disableFlow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('flow-editor-disable-and-edit'));
    expect(await screen.findByText(/cancels queued and waiting runs/i)).toBeInTheDocument();
    expect(api.disableFlow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('flow-editor-disable-confirm'));
    await waitFor(() => expect(api.disableFlow).toHaveBeenCalledWith(ID));
    await waitFor(() => expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'false'));
    expect(screen.getByTestId('flow-editor-save')).toBeInTheDocument();
  });

  describe('a failed Disable and edit', () => {
    async function openConfirm() {
      api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled' }), validation });
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId('flow-editor-disable-and-edit'));
      fireEvent.click(await screen.findByTestId('flow-editor-disable-confirm'));
    }

    it('keeps the editor read-only, saves nothing, and lets the person retry (ActionError already toasted)', async () => {
      api.disableFlow.mockRejectedValueOnce(new ActionError('boom', 500, undefined, {}));
      await openConfirm();
      await waitFor(() => expect(api.disableFlow).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('flow-editor-disable-confirm')).toBeNull());
      expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
      expect(screen.queryByTestId('flow-editor-save')).toBeNull();
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
      expect(api.createFlowDraft).not.toHaveBeenCalled();
      expect(toast.showToast).not.toHaveBeenCalled(); // runAction already toasted it
      // Try again: the button is still offered and a second confirm disables.
      api.disableFlow.mockResolvedValueOnce({ ok: true, cancelledRuns: 0 });
      api.getFlow.mockResolvedValue({ flow: flow({ status: 'disabled' }), validation });
      fireEvent.click(screen.getByTestId('flow-editor-disable-and-edit'));
      fireEvent.click(await screen.findByTestId('flow-editor-disable-confirm'));
      await waitFor(() => expect(api.disableFlow).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'false'));
    });

    it('toasts a non-ActionError failure and stays read-only', async () => {
      api.disableFlow.mockRejectedValueOnce(new Error('network down'));
      await openConfirm();
      await waitFor(() => expect(toast.showToast).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
    });

    it('a 401 is quiet: no extra toast, still read-only', async () => {
      api.disableFlow.mockRejectedValueOnce(new ActionError('unauthorized', 401, undefined, {}));
      await openConfirm();
      await waitFor(() => expect(screen.queryByTestId('flow-editor-disable-confirm')).toBeNull());
      expect(toast.showToast).not.toHaveBeenCalled();
      expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
    });
  });

  describe('validation on a pristine new flow', () => {
    const invalid = { valid: false, effectiveTier: null, steps: [], issues: [{ code: 'too_small', severity: 'error', message: 'Too small: expected string to have >=1 characters' }] };

    it('a pristine new flow shows no validation issues', async () => {
      api.validateFlowDraftDocument.mockResolvedValue(invalid);
      render(<FlowEditorPage />);
      await screen.findByTestId('mock-form');
      await waitFor(() => expect(api.validateFlowDraftDocument).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByTestId('flow-issue-too_small')).toBeNull();
      expect(screen.queryByText(/Too small/)).toBeNull();
    });

    it('issues appear after the first edit', async () => {
      api.validateFlowDraftDocument.mockResolvedValue(invalid);
      render(<FlowEditorPage />);
      fireEvent.click(await screen.findByTestId('mock-form-rename'));
      expect(await screen.findByTestId('flow-issue-too_small', {}, { timeout: 2000 })).toBeInTheDocument();
    });

    it('Save on an invalid pristine form shows the issues and does not call the API', async () => {
      api.validateFlowDraftDocument.mockResolvedValue(invalid);
      render(<FlowEditorPage />);
      await screen.findByTestId('mock-form');
      await waitFor(() => expect(api.validateFlowDraftDocument).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      fireEvent.click(screen.getByTestId('flow-editor-save'));
      expect(await screen.findByTestId('flow-issue-too_small')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
      await new Promise((r) => setTimeout(r, 0));
      expect(api.createFlowDraft).not.toHaveBeenCalled();
    });
  });

  it('cancelling Disable and edit leaves the flow enabled and read-only', async () => {
    api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled' }), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-disable-and-edit'));
    await screen.findByText(/cancels queued and waiting runs/i);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('flow-editor-disable-confirm')).toBeNull());
    expect(api.disableFlow).not.toHaveBeenCalled();
    expect(screen.getByTestId('flow-editor-enabled-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
  });

  it('Disable and edit is not offered to a viewer who may not change the flow', async () => {
    // Without automations.write.
    perms.write = false;
    api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled' }), validation });
    const first = render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-enabled-readonly')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-disable-and-edit')).toBeNull();
    first.unmount();

    // An org-scoped viewer on an enabled partner-wide flow.
    perms.write = true;
    jwt.value = { status: 'resolved', claims: { scope: 'organization', partnerId: null, orgId: 'org-1' } };
    api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled', ownerScope: 'partner', orgId: null, partnerId: 'p1' }), validation });
    const second = render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-enabled-readonly')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-disable-and-edit')).toBeNull();
    second.unmount();

    // A partner viewer who may not manage partner-wide state.
    jwt.value = { status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } };
    authState.user = { canManagePartnerWide: false };
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-enabled-readonly')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-disable-and-edit')).toBeNull();
  });

  it('saving a shadow draft warns that evidence resets', async () => {
    api.getFlow.mockResolvedValue({ flow: flow({ convertedFrom: { automationId: 'a1', name: 'Job', conversionId: 'c1', state: 'shadow' } }), validation });
    api.updateFlowDraft.mockResolvedValue({ flow: flow({ definitionVersion: 4 }, compileFlowForm({ ...values, name: 'Nightly cleanup!' })), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-shadow-confirm')).toBeInTheDocument();
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('flow-editor-shadow-confirm'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
  });

  it('a 409 keeps the unsaved document and offers reload', async () => {
    api.updateFlowDraft.mockRejectedValue(new ActionError('conflict', 409, undefined, { error: 'version_conflict' }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-conflict')).toBeInTheDocument();
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Nightly cleanup!');
    expect(api.getFlow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('flow-editor-reload'));
    await waitFor(() => expect(api.getFlow).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('mock-form-name')).toHaveTextContent(/^Nightly cleanup$/));
  });

  it('a 422 shows the returned validation inline', async () => {
    const bad = { valid: false, effectiveTier: null, steps: [], issues: [{ code: 'tool_not_found', severity: 'error', message: 'Script not found' }] };
    api.updateFlowDraft.mockRejectedValue(new ActionError('invalid', 422, undefined, { error: 'invalid', validation: bad }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-save-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('flow-issue-tool_not_found')).toBeInTheDocument();
  });

  it('the owner selector shows only for partner-wide-capable users and only on create', async () => {
    const { unmount } = render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    expect(screen.queryByTestId('flow-editor-owner')).toBeNull();
    unmount();

    authState.user = { canManagePartnerWide: true };
    api.createFlowDraft.mockResolvedValue({ flow: flow({ ownerScope: 'partner' }), validation });
    const second = render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-editor-owner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
    fireEvent.click(screen.getByTestId('mock-form-pick-all'));
    fireEvent.click(screen.getByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.createFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.createFlowDraft.mock.calls[0][0].ownerScope).toBe('partner');
    expect(api.createFlowDraft.mock.calls[0][0].orgId).toBeUndefined();
    second.unmount();

    render(<FlowEditorPage flowId={ID} />);
    await screen.findByTestId('mock-form');
    expect(screen.queryByTestId('flow-editor-owner')).toBeNull();
  });

  it('switching the owner to all organizations drops a group target the new owner cannot keep, leaving it unset (never all devices); Save is held', async () => {
    authState.user = { canManagePartnerWide: true };
    api.createFlowDraft.mockResolvedValue({ flow: flow({ ownerScope: 'partner' }), validation });
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('flow-editor-owner-org'));
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const doc = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
    doc.name = 'Grouped';
    doc.steps[0].input.scriptId = SCRIPT;
    doc.steps[0].input.target = { type: 'groups', groupIds: ['44444444-4444-4444-8444-444444444444'] };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
    expect(await screen.findByTestId('mock-form-name')).toHaveTextContent('Grouped');
    fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const unsetDoc = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
    expect(unsetDoc.steps[0].input).not.toHaveProperty('target');
    fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
    fireEvent.click(await screen.findByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(api.createFlowDraft).not.toHaveBeenCalled();
  });

  it('switching the owner to all organizations unsets a device target and keeps all devices or a filter (#14538 review)', async () => {
    authState.user = { canManagePartnerWide: true };
    const filter = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } };
    for (const [stored, expected] of [
      [{ type: 'devices', deviceIds: ['66666666-6666-4666-8666-666666666666'] }, undefined],
      [{ type: 'all' }, { type: 'all' }],
      [filter, filter],
    ] as const) {
      const { unmount } = render(<FlowEditorPage />);
      fireEvent.click(await screen.findByTestId('flow-editor-owner-org'));
      fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
      const doc = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
      doc.name = 'Owned';
      doc.steps[0].input.scriptId = SCRIPT;
      doc.steps[0].input.target = stored;
      fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
      fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
      await screen.findByTestId('mock-form');
      fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
      expect(screen.queryByTestId('target-owner-change') !== null).toBe(expected === undefined);
      if (expected === undefined) fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
      fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
      const after = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
      expect(after.steps[0].input.target).toEqual(expected);
      unmount();
      window.location.hash = '';
    }
  });

  it('switching the owner back to one organization asks too, and drops the groups of the partner', async () => {
    authState.user = { canManagePartnerWide: true };
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('flow-editor-owner-partner'));
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const read = () => JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
    const doc = read();
    doc.name = 'Grouped';
    doc.steps[0].input.scriptId = SCRIPT;
    doc.steps[0].input.target = { type: 'groups', groupIds: ['44444444-4444-4444-8444-444444444444'] };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    fireEvent.click(screen.getByTestId('flow-editor-owner-org'));
    expect(read().steps[0].input.target).toBeDefined();
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(screen.getByTestId('flow-editor-owner-org')).toBeChecked();
    expect(read().steps[0].input).not.toHaveProperty('target');
  });

  it('the tab follows the hash', async () => {
    window.location.hash = 'document';
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('mock-doc')).toBeInTheDocument();
    act(() => {
      window.location.hash = 'form';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('mock-form')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    expect(window.location.hash).toBe('#document');
  });

  it('a Document-tab edit that the form cannot express locks the form instead of dropping it', async () => {
    api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, body.document), validation }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    const doc = JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
    doc.steps[0].timeoutSec = 600;
    const typed = JSON.stringify(doc, null, 4);
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: typed } });
    fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
    expect(await screen.findByTestId('flow-editor-not-form-shaped')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.updateFlowDraft.mock.calls[0][1].document.steps[0].timeoutSec).toBe(600);
  });

  it('saving from the Document tab sends the typed document whole, fields the form cannot show included', async () => {
    api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, body.document), validation }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    const typed = { ...compileFlowForm(values), limits: { monthlyRuns: 7 }, notices: { channelId: '55555555-5555-4555-8555-555555555555' } };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(typed) } });
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.updateFlowDraft.mock.calls[0][1].document).toEqual(typed);
  });

  it('a 422 without a machine token still says the save failed', async () => {
    api.updateFlowDraft.mockRejectedValue(new ActionError('Request failed (422)', 422, undefined, {}));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-save-error')).toHaveTextContent('Request failed (422)');
  });

  it('an owner refusal shows the server message inline', async () => {
    api.createFlowDraft.mockRejectedValue(new ActionError('owner_invalid', 400, undefined, { error: 'owner_invalid', message: 'Organization context required' }));
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all')); // a new flow starts with no devices chosen
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-error-owner_invalid')).toHaveTextContent('Organization context required');
  });

  it('a save after the flow was enabled elsewhere says so inline', async () => {
    api.updateFlowDraft.mockRejectedValue(new ActionError('flow_not_draft', 409, undefined, { error: 'flow_not_draft' }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-error-flow_not_draft')).toBeInTheDocument();
  });

  it('a failed validate hides the loaded issues instead of showing them as current', async () => {
    const stale = { ...validation, valid: false, issues: [{ code: 'tool_not_found', severity: 'error', message: 'old' }] };
    api.getFlow.mockResolvedValue({ flow: flow(), validation: stale });
    api.validateFlowDraftDocument.mockRejectedValue(new ActionError('Organization not found', 400, 'owner_invalid', { error: 'owner_invalid' }));
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-issue-tool_not_found')).toBeInTheDocument();
    expect(await screen.findByTestId('flow-editor-validate-error', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.queryByTestId('flow-issue-tool_not_found')).toBeNull();
  });

  it('a JSON parse error blocks save', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-tab-document'));
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: '{ nope' } });
    expect(screen.getByTestId('flow-editor-parse-error')).toBeInTheDocument();
    expect(screen.getByTestId('flow-editor-save')).toBeDisabled();
  });

  it('Save and enable with no change sends no PUT', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-save-enable'));
    expect(await screen.findByTestId('mock-enable')).toBeInTheDocument();
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
  });

  it('Save and enable re-fetches the flow before opening the enable dialog', async () => {
    const eligibility = { a0_run_script: { eligible: true } };
    api.updateFlowDraft.mockResolvedValue({ flow: flow({ definitionVersion: 4 }, compileFlowForm({ ...values, name: 'Nightly cleanup!' })), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    api.getFlow.mockResolvedValue({ flow: flow({ definitionVersion: 4, preApprovalEligibility: eligibility }, compileFlowForm({ ...values, name: 'Nightly cleanup!' })), validation });
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    const dialog = await screen.findByTestId('mock-enable');
    expect(api.updateFlowDraft).toHaveBeenCalledTimes(1);
    expect(api.getFlow).toHaveBeenCalledTimes(2);
    expect(JSON.parse(dialog.getAttribute('data-eligibility') ?? 'null')).toEqual(eligibility);
  });

  it('Save and enable on a new flow creates it once; closing the dialog and saving again updates it', async () => {
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, body.document), validation }));
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all'));
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    fireEvent.click(await screen.findByTestId('mock-enable-close'));
    await waitFor(() => expect(screen.getByTestId('mock-form-name')).toHaveTextContent(/^Nightly cleanup$/));
    fireEvent.click(screen.getByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.createFlowDraft).toHaveBeenCalledTimes(1);
    expect(api.updateFlowDraft.mock.calls[0][0]).toBe(ID);
  });

  it('a successful enable navigates to the flow', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-save-enable'));
    fireEvent.click(await screen.findByTestId('mock-enable-ok'));
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${ID}`));
  });

  it('an enable result that reports a cleared webhook secret stays on the editor with the notice and a link to the webhook tab', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-save-enable'));
    fireEvent.click(await screen.findByTestId('mock-enable-cleared'));
    const notice = await screen.findByTestId('flow-editor-webhook-secret-invalidated');
    expect(notice.querySelector('a')).toHaveAttribute('href', `/flows/${ID}#webhook`);
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it('a webhook flow offers Save only and links to the webhook tab after saving', async () => {
    const hook = compileFlowForm({ ...values, triggers: [{ kind: 'webhook', auth: 'hmac' }] });
    api.getFlow.mockResolvedValue({ flow: flow({ triggerType: 'webhook' }, hook), validation });
    api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4, triggerType: 'webhook' }, body.document), validation }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    expect(screen.queryByTestId('flow-editor-save-enable')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    const next = await screen.findByTestId('flow-editor-webhook-next');
    expect(next.querySelector('a')).toHaveAttribute('href', `/flows/${ID}#webhook`);
  });

  it('an org-scoped viewer gets a read-only editor for a partner-wide flow', async () => {
    jwt.value = { status: 'resolved', claims: { scope: 'organization', partnerId: null, orgId: 'org-1' } };
    api.getFlow.mockResolvedValue({ flow: flow({ ownerScope: 'partner', orgId: null, partnerId: 'p1' }), validation });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('mock-form')).toHaveAttribute('data-readonly', 'true');
    expect(screen.queryByTestId('flow-editor-save')).toBeNull();
  });

  it('a partner viewer who may manage partner-wide state can edit a partner-wide flow', async () => {
    jwt.value = { status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } };
    authState.user = { canManagePartnerWide: true };
    api.getFlow.mockResolvedValue({ flow: flow({ ownerScope: 'partner', orgId: null, partnerId: 'p1' }), validation });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('mock-form')).toHaveAttribute('data-readonly', 'false');
  });

  it('states the run limits next to Save', async () => {
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-limits')).toHaveTextContent(/500/);
  });
});

describe('FlowEditorPage: webhook warning in Disable and edit (#12598)', () => {
  it('warns that re-enabling clears the webhook secret when the trigger is a webhook', async () => {
    const hook = compileFlowForm({ ...values, triggers: [{ kind: 'webhook', auth: 'hmac' }] });
    api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled', triggerType: 'webhook' }, hook), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-disable-and-edit'));
    const note = await screen.findByTestId('flow-editor-disable-webhook-note');
    expect(note).toHaveTextContent(/clears the webhook secret/i);
    expect(note).toHaveTextContent(/new secret/i);
    // The existing message is still there, and nothing was disabled by opening the dialog.
    expect(screen.getByText(/cancels queued and waiting runs/i)).toBeInTheDocument();
    expect(api.disableFlow).not.toHaveBeenCalled();
  });

  it('says nothing about a webhook secret for a flow with any other trigger', async () => {
    api.getFlow.mockResolvedValue({ flow: flow({ status: 'enabled' }), validation });
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-editor-disable-and-edit'));
    await screen.findByText(/cancels queued and waiting runs/i);
    expect(screen.queryByTestId('flow-editor-disable-webhook-note')).toBeNull();
  });
});

describe('FlowEditorPage: a flow shadowing a job (#12497 part 3)', () => {
  const converted = (state: 'shadow' | 'switched' | 'reverted') => ({ automationId: 'a1', name: 'Job', conversionId: 'c1', state });

  it('offers Save only and says the flow goes live from the job\'s Switch', async () => {
    api.getFlow.mockResolvedValue({ flow: flow({ convertedFrom: converted('shadow') }), validation });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-shadow-line')).toHaveTextContent(/Switch/);
    expect(screen.getByTestId('flow-editor-save')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-save-enable')).toBeNull();
  });

  it.each(['switched', 'reverted'] as const)('a %s conversion keeps Save and enable and shows no shadow line', async (state) => {
    api.getFlow.mockResolvedValue({ flow: flow({ convertedFrom: converted(state) }), validation });
    render(<FlowEditorPage flowId={ID} />);
    expect(await screen.findByTestId('flow-editor-save-enable')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-editor-shadow-line')).toBeNull();
  });
});

describe('FlowEditorPage: leaving with unsaved edits', () => {
  const confirm = vi.fn();
  beforeEach(() => {
    confirm.mockReset().mockReturnValue(false);
    vi.stubGlobal('confirm', confirm);
  });
  afterEach(() => vi.unstubAllGlobals());

  const closeTab = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const back = () => !document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
  const link = () => !fireEvent.click(screen.getByTestId('flow-editor-back'));
  const ways = { 'a link': link, Back: back };

  it.each(Object.entries(ways))('%s asks first, and staying keeps the edit', async (_way, leave) => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    expect(leave()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toMatch(/unsaved changes/i);
    expect(screen.getByTestId('mock-form-name')).toHaveTextContent('Nightly cleanup!');
  });

  it('closing the tab is held by the browser', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    expect(closeTab()).toBe(true);
  });

  it('text that is no document yet is unsaved work too', async () => {
    render(<FlowEditorPage flowId={ID} />);
    await screen.findByTestId('mock-form');
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: '{ "name": ' } });
    expect(closeTab()).toBe(true);
  });

  it('says nothing without a change, for a stored flow and for a new one', async () => {
    const { unmount } = render(<FlowEditorPage flowId={ID} />);
    await screen.findByTestId('mock-form');
    expect([closeTab(), back()]).toEqual([false, false]);
    unmount();
    render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    expect([closeTab(), back()]).toEqual([false, false]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('says nothing after a save', async () => {
    api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: flow({ definitionVersion: 4 }, body.document), validation }));
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('mock-form-rename'));
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await screen.findByTestId('flow-editor-saved');
    expect([closeTab(), back()]).toEqual([false, false]);
  });

  it('a new flow warns while it is edited, and has let go when its save goes to the edit page', async () => {
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    let heldOnLeave: boolean | null = null;
    nav.navigateTo.mockImplementation(async () => { heldOnLeave = back(); return 'soft'; });
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all'));
    fireEvent.click(screen.getByTestId('mock-form-rename'));
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${ID}/edit`));
    expect(heldOnLeave).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('a new flow cannot be edited while its create is on the way, so no edit is lost to the edit page', async () => {
    api.createFlowDraft.mockReturnValue(new Promise(() => {}));
    render(<FlowEditorPage />);
    fireEvent.click(await screen.findByTestId('mock-form-pick-all'));
    fireEvent.click(screen.getByTestId('mock-form-rename'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(screen.getByTestId('mock-form')).toHaveAttribute('data-readonly', 'true'));
  });
});

describe('FlowEditorPage: a new flow with all organizations in view', () => {
  const two = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
  const inAllOrgs = (organizations = two, over: Partial<typeof orgs.value> = {}) => {
    orgs.value = { ...orgs.value, currentOrgId: null, organizations, ...over };
  };
  const fill = async () => {
    fireEvent.click(await screen.findByTestId('mock-form-pick-all'));
    fireEvent.click(screen.getByTestId('mock-form-rename'));
  };
  const choose = (id: string) => fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: id } });
  const save = () => fireEvent.click(screen.getByTestId('flow-editor-save'));

  it('asks for the organization and sends the choice, in the checks too', async () => {
    inAllOrgs();
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    render(<FlowEditorPage />);
    await fill();
    expect(screen.getByLabelText('Organization')).toBe(screen.getByTestId('flow-editor-org'));
    choose('org-2');
    expect(screen.getByTestId('mock-form')).toHaveAttribute('data-org', 'org-2');
    await waitFor(() => expect(api.validateFlowDraftDocument).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-2' })));
    save();
    await waitFor(() => expect(api.createFlowDraft).toHaveBeenCalledTimes(1));
    expect(api.createFlowDraft.mock.calls[0]![0]).toMatchObject({ orgId: 'org-2' });
  });

  it('holds Save, and says why, until one is chosen', async () => {
    inAllOrgs();
    render(<FlowEditorPage />);
    await fill();
    save();
    expect(await screen.findByTestId('flow-editor-org-unset')).toHaveTextContent(/choose the organization/i);
    await waitFor(() => expect(screen.getByTestId('flow-editor-org')).toHaveFocus());
    expect(api.createFlowDraft).not.toHaveBeenCalled();
    choose('org-1');
    expect(screen.queryByTestId('flow-editor-org-unset')).toBeNull();
  });

  it('takes the only organization there is', async () => {
    inAllOrgs([two[0]!]);
    api.createFlowDraft.mockResolvedValue({ flow: flow(), validation });
    render(<FlowEditorPage />);
    await fill();
    expect(screen.getByTestId('flow-editor-org')).toHaveValue('org-1');
    save();
    await waitFor(() => expect(api.createFlowDraft.mock.calls[0]?.[0]).toMatchObject({ orgId: 'org-1' }));
  });

  it('one who may make a flow for all is asked, and nothing is chosen for them', async () => {
    inAllOrgs();
    authState.user = { canManagePartnerWide: true };
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-editor-owner-partner')).not.toBeChecked();
    expect(screen.getByTestId('flow-editor-owner-org')).not.toBeChecked();
    expect(screen.queryByTestId('flow-editor-org')).toBeNull();
    fireEvent.click(screen.getByLabelText('One organization'));
    expect(screen.getByTestId('flow-editor-org')).toBeInTheDocument();
  });

  it('another organization drops the devices of the one before', async () => {
    inAllOrgs();
    render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    choose('org-1');
    fireEvent.click(screen.getByTestId('mock-form-pick-device'));
    choose('org-2');
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(screen.getByTestId('mock-form')).toHaveAttribute('data-target', JSON.stringify({ kind: 'unset' }));
  });

  it.each([
    ['another organization', () => choose('org-2'), false],
    ['all organizations', () => fireEvent.click(screen.getByTestId('flow-editor-owner-partner')), true],
  ])('choosing %s keeps what was typed in the document', async (_owner, change, mayOwnAll) => {
    inAllOrgs();
    authState.user = { canManagePartnerWide: mayOwnAll };
    render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    if (mayOwnAll) fireEvent.click(screen.getByTestId('flow-editor-owner-org'));
    choose('org-1');
    fireEvent.click(screen.getByTestId('mock-form-pick-device'));
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const document = () => JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify({ ...document(), name: 'Typed here' }) } });
    change();
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(document().name).toBe('Typed here');
    expect(document().steps[0].input).not.toHaveProperty('target');
  });

  it('says so when the organizations could not be read, with Retry', async () => {
    inAllOrgs([], { organizationsLoaded: false, error: 'boom' });
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-editor-org-failed')).toHaveTextContent(/couldn't load your organizations/i);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(orgs.value.fetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it('asks nothing of a viewer who belongs to one organization, nor while one is in view, nor for a stored flow', async () => {
    const { unmount } = render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    expect(screen.queryByTestId('flow-editor-org')).toBeNull();
    unmount();
    inAllOrgs();
    const stored = render(<FlowEditorPage flowId={ID} />);
    await screen.findByTestId('mock-form');
    expect(screen.queryByTestId('flow-editor-org')).toBeNull();
    stored.unmount();
    jwt.value = { status: 'resolved', claims: { scope: 'organization', partnerId: 'p1', orgId: 'org-1' } };
    render(<FlowEditorPage />);
    await screen.findByTestId('mock-form');
    expect(screen.queryByTestId('flow-editor-org')).toBeNull();
  });
});
