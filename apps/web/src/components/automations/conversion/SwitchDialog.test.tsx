/**
 * Tool Catalog W06 (#5221) Task C2 — the switch dialog (plan Decisions 3, 4, 5).
 *
 * Every authority the flow gains is accepted affirmatively: nothing pre-ticked,
 * each pre-approval needs a maxTargets, a widened scope and the delegator
 * lifecycle need their own ticks, and Switch is never offered before the shadow
 * is 10 minutes old.
 */
import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowConversionDto, FlowConversionPreviewDto } from '@breeze/shared';

const api = vi.hoisted(() => ({ switchConversion: vi.fn() }));
vi.mock('./conversionApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conversionApi')>()),
  switchConversion: api.switchConversion,
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<object>()), fetchWithAuth }));

import { ActionError } from '@/lib/runAction';
import { SwitchDialog } from './SwitchDialog';
import { resetFlowLookups } from '../../flows/flowLookups';

const NOW = Date.parse('2027-01-20T12:00:00Z');
const DAY = 86_400_000;

function conversion(over: Partial<FlowConversionDto> = {}, shadowAgeMs = 8 * DAY): FlowConversionDto {
  return {
    id: 'c-1',
    automationId: 'a-1',
    flowId: 'f-1',
    state: 'shadow',
    fidelity: 'exact',
    findings: [],
    createdAt: new Date(NOW - shadowAgeMs).toISOString(),
    switchAt: null,
    revertAt: null,
    shadow: { runs: 5, divergences: 0, startedAt: new Date(NOW - shadowAgeMs).toISOString(), lastAt: null, lastDivergence: null },
    switchBlockedBy: null,
    ...over,
  };
}

function preview(over: Partial<FlowConversionPreviewDto> = {}): FlowConversionPreviewDto {
  return {
    automationId: 'a-1',
    fidelity: 'exact',
    findings: [],
    document: null,
    preApprovalCandidates: [{ stepId: 'a0_run_script', currentTargetCount: 12 }],
    generatedScripts: [],
    sourceDigest: 'd'.repeat(64),
    documentDigest: 'e'.repeat(64),
    targetCount: 12,
    estimatedMonthlyRuns: 30,
    ...over,
  };
}

function renderDialog(props: Partial<Parameters<typeof SwitchDialog>[0]> = {}) {
  const onSwitched = vi.fn();
  const onStale = vi.fn();
  render(
    <SwitchDialog
      open
      jobName="Nightly cleanup"
      partnerWide={false}
      isWebhook={false}
      conversion={conversion()}
      preview={preview()}
      steps={[]}
      flowVersion={3}
      onClose={vi.fn()}
      onSwitched={onSwitched}
      onStale={onStale}
      now={() => NOW}
      {...props}
    />,
  );
  return { onSwitched, onStale };
}

const confirm = () => screen.getByTestId('conversion-switch-confirm') as HTMLButtonElement;
const tick = (id: string) => fireEvent.click(screen.getByTestId(id));

beforeEach(() => {
  api.switchConversion.mockReset().mockResolvedValue({ conversion: conversion({ state: 'switched' }) });
});

describe('SwitchDialog', () => {
  it('delegator lifecycle acknowledgement is required', () => {
    renderDialog({ preview: preview({ preApprovalCandidates: [] }) });
    expect(confirm().disabled).toBe(true);
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(false);
  });

  it('switch disabled until the gate or acknowledgement, never before 10 min', () => {
    // Younger than 10 minutes: nothing unlocks it, even when the server gate is silent.
    const { unmount } = render(
      <SwitchDialog
        open jobName="J" partnerWide={false} isWebhook={false} conversion={conversion({}, 5 * 60_000)}
        preview={preview({ preApprovalCandidates: [] })} steps={[]} flowVersion={3} onClose={vi.fn()} onSwitched={vi.fn()} now={() => NOW}
      />,
    );
    expect(screen.getByTestId('conversion-switch-too-new')).toBeTruthy();
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(true);
    expect(screen.queryByTestId('conversion-switch-acknowledge')).toBeNull();
    unmount();

    // Old enough but the evidence gate is unmet: the acknowledgement unlocks it.
    renderDialog({
      conversion: conversion({ switchBlockedBy: 'shadow_too_short' }, 2 * DAY),
      preview: preview({ preApprovalCandidates: [] }),
    });
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(true);
    tick('conversion-switch-acknowledge');
    expect(confirm().disabled).toBe(false);
  });

  it('a hard gate (source changed) cannot be acknowledged', () => {
    renderDialog({ conversion: conversion({ switchBlockedBy: 'source_changed' }), preview: preview({ preApprovalCandidates: [] }) });
    expect(screen.getByTestId('conversion-switch-blocked-source_changed')).toBeTruthy();
    expect(screen.queryByTestId('conversion-switch-acknowledge')).toBeNull();
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(true);
  });

  it('the acknowledgement is sent only when it was needed and ticked', async () => {
    renderDialog({
      conversion: conversion({ switchBlockedBy: 'shadow_divergent' }),
      preview: preview({ preApprovalCandidates: [] }),
    });
    tick('conversion-switch-acknowledge');
    tick('conversion-switch-accept-delegator');
    fireEvent.click(confirm());
    await waitFor(() => expect(api.switchConversion).toHaveBeenCalled());
    expect(api.switchConversion.mock.calls[0]![1]).toMatchObject({ acknowledgeDivergence: true, acceptDelegatorLifecycle: true });
  });

  it('pre-approvals are unticked by default and need maxTargets', async () => {
    const { onSwitched } = renderDialog();
    const box = screen.getByTestId('conversion-switch-preapprove-a0_run_script') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.queryByTestId('conversion-switch-maxtargets-a0_run_script')).toBeNull();

    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(false); // no pre-approval: allowed, each run waits for approval

    tick('conversion-switch-preapprove-a0_run_script');
    const input = screen.getByTestId('conversion-switch-maxtargets-a0_run_script');
    expect(confirm().disabled).toBe(true); // ticked without a maxTargets
    for (const bad of ['0', '501', '2.5', 'x']) {
      fireEvent.change(input, { target: { value: bad } });
      expect(confirm().disabled).toBe(true);
    }
    expect(screen.getByText(/frozen|exact devices/i)).toBeTruthy();
    expect(screen.getByText(/worked out fresh on each run/i)).toBeTruthy();
    fireEvent.change(input, { target: { value: '40' } });
    expect(confirm().disabled).toBe(false);

    fireEvent.click(confirm());
    await waitFor(() => expect(onSwitched).toHaveBeenCalled());
    expect(api.switchConversion).toHaveBeenCalledWith('c-1', {
      expectedFlowVersion: 3,
      preApprovals: [{ stepId: 'a0_run_script', maxTargets: 40 }],
      acceptScopeWidening: false,
      acceptDelegatorLifecycle: true,
      acknowledgeDivergence: false,
    });
  });

  it('a partner-wide Job discloses the per-org multiplication', () => {
    renderDialog({ partnerWide: true });
    tick('conversion-switch-preapprove-a0_run_script');
    expect(screen.getByTestId('conversion-switch-perorg')).toBeTruthy();
  });

  it('scope widening checkbox appears with site_ceiling_removed', async () => {
    const { unmount } = render(
      <SwitchDialog
        open jobName="J" partnerWide={false} isWebhook={false} conversion={conversion()}
        preview={preview({ preApprovalCandidates: [] })} steps={[]} flowVersion={3} onClose={vi.fn()} onSwitched={vi.fn()} now={() => NOW}
      />,
    );
    expect(screen.queryByTestId('conversion-switch-accept-scope')).toBeNull();
    unmount();

    renderDialog({
      conversion: conversion({
        fidelity: 'needs_review',
        findings: [{ code: 'site_ceiling_removed', severity: 'review', actionIndex: null, detail: '' }],
      }),
      preview: preview({ preApprovalCandidates: [] }),
    });
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(true);
    tick('conversion-switch-accept-scope');
    expect(confirm().disabled).toBe(false);
    fireEvent.click(confirm());
    await waitFor(() => expect(api.switchConversion).toHaveBeenCalled());
    expect(api.switchConversion.mock.calls[0]![1]).toMatchObject({ acceptScopeWidening: true });
  });

  it('generated scripts are shown with their body and must be accepted', () => {
    renderDialog({
      preview: preview({
        preApprovalCandidates: [],
        generatedScripts: [{ stepId: 'a0_run_script', name: 'Moved from Job "J" — command 1', language: 'bash', body: 'df -h /' }],
      }),
    });
    expect(screen.getByTestId('conversion-switch-scripts').textContent).toContain('df -h /');
    tick('conversion-switch-accept-delegator');
    expect(confirm().disabled).toBe(true);
    tick('conversion-switch-accept-scripts');
    expect(confirm().disabled).toBe(false);
  });

  it('a webhook Job states the URL and body change and that webhook runs always wait', () => {
    renderDialog({ isWebhook: true });
    expect(screen.getByTestId('conversion-switch-webhook').textContent).toMatch(/X-Breeze-Webhook-Token/);
    expect(screen.getByTestId('conversion-switch-webhook-approval')).toBeTruthy();
  });

  it('a switch 422 renders inline with localized copy', async () => {
    api.switchConversion.mockRejectedValue(new ActionError('x', 422, undefined, { error: 'scope_widening_not_accepted' }));
    const { onSwitched } = renderDialog({ preview: preview({ preApprovalCandidates: [] }) });
    tick('conversion-switch-accept-delegator');
    fireEvent.click(confirm());
    const err = await screen.findByTestId('conversion-switch-error-scope_widening_not_accepted');
    expect(err.textContent).toMatch(/wider device scope/i);
    expect(onSwitched).not.toHaveBeenCalled();
  });

  it('an unmapped refusal shows the server message inline (it is not toasted)', async () => {
    api.switchConversion.mockRejectedValue(new ActionError('Permission denied', 403, undefined, { error: 'Permission denied' }));
    renderDialog({ preview: preview({ preApprovalCandidates: [] }) });
    tick('conversion-switch-accept-delegator');
    fireEvent.click(confirm());
    const err = await screen.findByTestId('conversion-switch-error');
    expect(err.textContent).toContain('Permission denied');
  });

  it('the 10-minute floor lifts by itself while the dialog is open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let clock = NOW;
      render(
        <SwitchDialog
          open jobName="J" partnerWide={false} isWebhook={false} conversion={conversion({}, 9 * 60_000)}
          preview={preview({ preApprovalCandidates: [] })} steps={[]} flowVersion={3} onClose={vi.fn()} onSwitched={vi.fn()} now={() => clock}
        />,
      );
      tick('conversion-switch-accept-delegator');
      expect(confirm().disabled).toBe(true);
      clock = NOW + 61_000;
      await vi.advanceTimersByTimeAsync(61_000);
      await waitFor(() => expect(confirm().disabled).toBe(false));
      expect(screen.queryByTestId('conversion-switch-too-new')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 409 automation_disabled renders inline and asks the caller to reload', async () => {
    api.switchConversion.mockRejectedValue(new ActionError('x', 409, undefined, { error: 'automation_disabled' }));
    const { onStale } = renderDialog({ preview: preview({ preApprovalCandidates: [] }) });
    tick('conversion-switch-accept-delegator');
    fireEvent.click(confirm());
    const err = await screen.findByTestId('conversion-switch-error-automation_disabled');
    expect(err.textContent).toMatch(/turn the job on/i);
    expect(onStale).toHaveBeenCalled();
  });
});

describe('SwitchDialog layout and step names', () => {
  const RECALL = '11111111-1111-4111-8111-111111111111';
  const PLACEHOLDER = '33333333-3333-4333-8333-333333333333';
  const script = (id: string, scriptId: string) => ({ id, tool: 'run_script_on_targets', input: { scriptId } });
  const converted = [{ id: 'targets', tool: 'resolve_targets', input: {} }, script('a0_run_script', RECALL), script('a1_command', PLACEHOLDER)];
  /** The steps of the draft flow, which are the ones that the switch publishes. */
  const withSteps = (draft: unknown[] = converted) => ({
    steps: draft as never,
    preview: preview({
      document: {
        version: 1, name: 'n', trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, inputs: [], steps: converted,
      } as never,
      preApprovalCandidates: [{ stepId: 'a0_run_script', currentTargetCount: 12 }, { stepId: 'a1_command', currentTargetCount: 12 }],
      generatedScripts: [{ stepId: 'a1_command', name: 'Moved from Job "Nightly" - command 1', language: 'bash', body: 'true' }],
    }),
  });
  const title = (id: string) => screen.getByTestId(`flow-step-title-${id}`).textContent;

  beforeEach(() => {
    fetchWithAuth.mockReset();
    resetFlowLookups();
  });

  it('leads each pre-approval with its number in the flow and its script, a generated one included', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [{ id: RECALL, name: 'Disable Windows Recall' }] }) });
    renderDialog(withSteps());
    await waitFor(() => expect(title('a0_run_script')).toBe('Action 2: Disable Windows Recall'));
    expect(title('a1_command')).toBe('Action 3: Moved from Job "Nightly" - command 1');
    expect(screen.getByTestId('conversion-switch-step-a0_run_script')).toHaveTextContent('a0_run_script');
  });

  it('names what the draft runs, not what the job would convert to, when the draft was edited', async () => {
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const rows = [{ id: RECALL, name: 'Disable Windows Recall' }, { id: OTHER, name: 'Wipe temp files' }];
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: rows }) });
    renderDialog(withSteps([converted[0], { id: 'wait', tool: 'notify', input: {} }, script('a0_run_script', OTHER), script('a1_command', RECALL)]));
    await waitFor(() => expect(title('a0_run_script')).toBe('Action 3: Wipe temp files'));
    expect(title('a1_command')).toBe('Action 4: Disable Windows Recall');
  });

  it('says the kind when the name cannot be read or the flow does not hold the step', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    renderDialog(withSteps());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(title('a0_run_script')).toBe('Action 2: Run a script on devices');
    cleanup();
    fetchWithAuth.mockClear();
    renderDialog();
    expect(title('a0_run_script')).toBe('Run a script on devices');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('reads no names while it is closed', () => {
    renderDialog({ open: false, ...withSteps() });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('scrolls only the middle: the title, the error and the buttons stay outside it', async () => {
    api.switchConversion.mockRejectedValue(new ActionError('x', 422, undefined, { error: 'permission_missing', missing: [] }));
    renderDialog();
    expect(screen.getByRole('dialog', { name: /Nightly cleanup/ })).toHaveClass('flex', 'flex-col', 'max-h-[90vh]');
    const region = screen.getByRole('region', { name: /Nightly cleanup/ });
    expect(region).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(region).toHaveAttribute('tabindex', '0');
    await waitFor(() => expect(region).toHaveFocus());
    tick('conversion-switch-accept-delegator');
    fireEvent.click(confirm());
    for (const outside of [screen.getByRole('heading', { level: 2 }), await screen.findByTestId('conversion-switch-error'), screen.getByTestId('conversion-switch-footer')]) {
      expect(region).not.toContainElement(outside);
      expect(outside).toHaveClass('shrink-0');
    }
    expect(screen.getByTestId('conversion-switch-footer')).toContainElement(confirm());
  });
});
