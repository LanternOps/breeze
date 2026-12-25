/**
 * #14538 review: a trigger edit that leaves the target unset holds Save and
 * Save and enable, with a message naming the Devices section, and sends
 * nothing. Uses the real form (triggers list and target section) so the hold
 * is pinned from the click that unsets the target to the request not sent.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  FlowDocumentTab: ({ text, onChange }: { text: string; onChange: (t: string) => void }) => (
    <textarea data-testid="stub-doc" value={text} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../FlowEnableDialog', () => ({ FlowEnableDialog: () => <div data-testid="mock-enable" /> }));

import { resetFlowLookups } from '../flowLookups';
import FlowEditorPage from './FlowEditorPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const GROUP = '44444444-4444-4444-8444-444444444444';
const eventFlow: FlowFormValues = {
  name: 'On offline',
  triggers: [{ kind: 'event', eventType: 'device.offline', filter: {} }],
  quietPeriodMinutes: 60,
  target: { kind: 'trigger_device' },
  actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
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
    url.startsWith('/scripts') ? json({ data: [{ id: SCRIPT, name: 'Cleanup' }] }) : json({ data: [{ id: CHANNEL, name: 'Ops', type: 'email' }] }),
  );
  api.validateFlowDraftDocument.mockResolvedValue(validation);
  api.getFlow.mockResolvedValue({ flow: flowDto(compileFlowForm(eventFlow)), validation });
  api.updateFlowDraft.mockImplementation(async (_id: string, body: { document: unknown }) => ({ flow: { ...flowDto(body.document), definitionVersion: 4 }, validation }));
});

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('FlowEditorPage: Save is held while the target is unset', () => {
  for (const [label, addTestId] of [['a schedule', 'flow-form-add-schedule'], ['a webhook', 'flow-form-add-webhook']] as const) {
    it(`adding ${label} to an event flow on the triggering device holds Save and Save and enable; nothing is sent`, async () => {
      render(<FlowEditorPage flowId={ID} />);
      fireEvent.click(await screen.findByTestId(addTestId));
      expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('flow-editor-save'));
      expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
      // A webhook flow offers Save only (it is enabled from its Webhook tab); otherwise Save and enable is held too.
      const saveEnable = screen.queryByTestId('flow-editor-save-enable');
      if (addTestId === 'flow-form-add-webhook') expect(saveEnable).toBeNull();
      else fireEvent.click(saveEnable!);
      await settle();
      expect(api.updateFlowDraft).not.toHaveBeenCalled();
      expect(api.getFlow).toHaveBeenCalledTimes(1); // the load only: Save and enable never reached its re-fetch
      expect(screen.queryByTestId('mock-enable')).toBeNull();
    });
  }

  it('removing the last trigger holds Save; nothing is sent', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-form-trigger-0-remove'));
    fireEvent.click(screen.getByTestId('flow-form-remove-last-confirm'));
    expect(screen.getByTestId('flow-form-target-unset')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    await settle();
    expect(api.updateFlowDraft).not.toHaveBeenCalled();
  });

  it('once the person chooses devices, Save sends the chosen target and the hold message is gone', async () => {
    render(<FlowEditorPage flowId={ID} />);
    fireEvent.click(await screen.findByTestId('flow-form-add-schedule'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-groups'));
    expect(screen.queryByTestId('flow-editor-target-unset')).toBeNull();
    fireEvent.click(screen.getByTestId('mock-target-groups'));
    fireEvent.click(screen.getByTestId('flow-editor-save'));
    await waitFor(() => expect(api.updateFlowDraft).toHaveBeenCalledTimes(1));
    const sent = api.updateFlowDraft.mock.calls[0][1].document as { steps: Array<{ input: Record<string, unknown> }> };
    expect(sent.steps[0]!.input.target).toEqual({ type: 'groups', groupIds: [GROUP] });
  });
});
