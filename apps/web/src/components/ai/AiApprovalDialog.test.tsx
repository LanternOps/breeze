import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AiApprovalDialog from './AiApprovalDialog';

const decideIntentApproval = vi.fn();
// Partial mock: the real CeremonyError class must stay exported, since the
// component discriminates a failed WebAuthn ceremony from a failed POST with
// `err instanceof CeremonyError`.
vi.mock('@/lib/intentApprovals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/intentApprovals')>();
  return { ...actual, decideIntentApproval: (...args: unknown[]) => decideIntentApproval(...args) };
});

import { CeremonyError } from '@/lib/intentApprovals';
import { ActionError } from '@/lib/runAction';

/** What @simplewebauthn/browser@13 really throws when the user dismisses the
 *  Touch ID sheet: `WebAuthnError extends Error`, never a DOMException. */
function cancelledCeremony(): CeremonyError {
  return new CeremonyError(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
}

// CRITICAL-3 (whole-branch review): the web chat "Approve" button was a
// silent no-op for Tier-3 durable intents — the sessions-approve route only
// ever flipped ai_tool_executions while the chat flow actually blocked on
// action_intents.status. Intent-backed executions are therefore never decided
// through the legacy sessions-approve path. Current contract:
//   - intentBacked WITHOUT selfApprovalRequestId (four-eyes): no decision
//     buttons at all — a "waiting for an approver" state, since somebody else
//     must decide it on the /approvals surface (mobile push or the queue).
//   - intentBacked WITH selfApprovalRequestId (sole operator): the server
//     fanned the approval row out to the requester, so this card renders
//     inline Verify & Approve / Deny, which POST a WebAuthn L3 proof via
//     decideIntentApproval — satisfying, not bypassing, the decide gate.

const baseProps = {
  toolName: 'execute_command',
  description: 'Execute a command on host-1',
  input: { deviceId: 'device-1' },
  onApprove: vi.fn(),
  onReject: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  decideIntentApproval.mockReset();
});

describe('AiApprovalDialog — standing instruction conflict banner (W06)', () => {
  it('renders the banner with the interpolated instruction text when present', () => {
    render(<AiApprovalDialog {...baseProps} standingInstructionConflict={{ text: "don't reboot PC-01" }} />);

    const banner = screen.getByTestId('approval-standing-instruction-banner');
    expect(banner).toHaveTextContent("Conflicts with a remembered instruction: “don't reboot PC-01”");
  });

  it('renders no banner when there is no conflict', () => {
    render(<AiApprovalDialog {...baseProps} />);

    expect(screen.queryByTestId('approval-standing-instruction-banner')).toBeNull();
  });
});

describe('AiApprovalDialog', () => {
  it('renders Approve/Deny buttons for a non-intent-backed (legacy Tier-2) execution', () => {
    render(<AiApprovalDialog {...baseProps} />);

    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /deny/i })).toBeInTheDocument();
  });

  it('renders a waiting-for-an-approver state instead of a self-approve button when intentBacked', () => {
    render(<AiApprovalDialog {...baseProps} intentBacked />);

    expect(screen.queryByRole('button', { name: /^approve$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^deny$/i })).not.toBeInTheDocument();
    expect(screen.getByText(/waiting for an approver/i)).toBeInTheDocument();
    expect(
      screen.getByText(/needs approval in the approvals area or the breeze mobile app/i),
    ).toBeInTheDocument();
  });

  it('does not render the client-side auto-deny countdown timer when intentBacked', () => {
    render(<AiApprovalDialog {...baseProps} intentBacked />);

    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
  });
});

describe('intent-backed self-approve (sole operator)', () => {
  // Fresh spies per test — sharing vi.fn() instances across tests makes call
  // counts accumulate and couples the suite to execution order.
  const makeSelfProps = () => ({
    toolName: 'file_operations',
    description: 'Read a file',
    input: {} as Record<string, unknown>,
    onApprove: vi.fn<() => void>(),
    onReject: vi.fn<() => void>(),
  });
  let selfProps: ReturnType<typeof makeSelfProps>;

  beforeEach(() => {
    selfProps = makeSelfProps();
  });

  it('renders Approve/Deny when selfApprovalRequestId is present', () => {
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /deny/i })).toBeInTheDocument();
  });

  it('keeps the buttonless waiting state without selfApprovalRequestId', () => {
    render(<AiApprovalDialog {...selfProps} intentBacked />);
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('approve → decideIntentApproval(approve) → onIntentDecided', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledWith('ap-1', 'approve', undefined, undefined, {
      // #13279: every approve carries its own `reauth_required` copy.
      reauthRequiredMessage: expect.stringMatching(/critical request/i),
    });
    // Does not sit frozen on a disabled "Waiting for verification…" button if
    // the parent's pendingApproval clear lags or never lands.
    expect(screen.queryByText(/waiting for verification/i)).toBeNull();
    expect(screen.getByText(/action approved/i)).toBeInTheDocument();
  });

  it('needs_device → shows the register-device CTA instead of buttons', async () => {
    decideIntentApproval.mockResolvedValue('needs_device');
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByText(/register/i)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('needs_device → Deny still works (deny needs no WebAuthn proof)', async () => {
    // Regression guard: `needs_device` used to be a dead end — the whole
    // button block was gated on idle|deciding, so Deny vanished along with
    // Approve and the user's only exits were registering an authenticator or
    // waiting out the 5-minute expiry. Deny requires no L3 proof (the server
    // gate is `status === 'approved'`-only), so it must survive.
    decideIntentApproval.mockResolvedValueOnce('needs_device');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /register this device/i })).toBeInTheDocument(),
    );
    // Only Approve is gone.
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();

    decideIntentApproval.mockResolvedValueOnce('decided');
    fireEvent.click(screen.getByRole('button', { name: /deny/i }));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenLastCalledWith('ap-1', 'deny', undefined, undefined);
  });

  it('deny → terminal confirmation reads "Action denied", not "Action approved"', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /deny/i }));
    // role="status" so screen-reader users hear the outcome, matching the
    // sibling error path's role="alert".
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent(/action denied/i);
    expect(screen.queryByText(/action approved/i)).toBeNull();
  });

  it('ceremony failure → inline error, buttons stay', async () => {
    decideIntentApproval.mockRejectedValue(cancelledCeremony());
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
    // Localized copy, not the browser-authored DOMException message.
    expect(screen.getByRole('alert')).toHaveTextContent(/verification failed/i);
    expect(screen.queryByText(/cancelled/i)).toBeNull();
  });

  it('POST failure (not a ceremony failure) → the submit-failed line, not "verification failed"', async () => {
    // The two failures are distinguished by WHERE they happened, not by error
    // class: a rejected POST is an ActionError, a dismissed Touch ID prompt is
    // a CeremonyError. Neither is a DOMException.
    decideIntentApproval.mockRejectedValue(new ActionError('server exploded', 500));
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/failed to submit the decision/i);
    expect(screen.queryByText(/verification failed/i)).toBeNull();
  });

  it('409 already decided → terminal state, no doomed retry button', async () => {
    decideIntentApproval.mockRejectedValue(
      new ActionError('Already approved', 409, undefined, { finalStatus: 'approved' }),
    );
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/already decided/i);
    // Retrying could only burn a fresh WebAuthn prompt before the same 409.
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
    expect(onIntentDecided).toHaveBeenCalled();
  });

  it('409 digest_mismatch → distinct "content changed" copy, not "already decided"', async () => {
    // The server overloads 409 for a benign concurrent-decide race AND for the
    // tamper tripwire (arguments changed after fan-out). The card must not
    // surface the security-relevant refusal as the benign message.
    decideIntentApproval.mockRejectedValue(
      new ActionError('digest_mismatch', 409, undefined, { error: 'digest_mismatch' }),
    );
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/details changed/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/already decided/i);
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('410 expired → terminal state with the expiry copy', async () => {
    decideIntentApproval.mockRejectedValue(
      new ActionError('Expired', 410, undefined, { finalStatus: 'expired' }),
    );
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /deny/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/expired/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/removed/i);
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
  });

  it.each([
    [410, 'Expired'],
    [409, 'Already expired'],
  ] as const)('%i naming target_removed → terminal state saying the target was removed', async (status, error) => {
    decideIntentApproval.mockRejectedValue(
      new ActionError(error, status, undefined, {
        error,
        finalStatus: 'expired',
        reason: 'target_removed',
      }),
    );
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /deny/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The device, session or request this approval was for has been removed.',
    );
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
  });

  it('not_sole_approver → terminal state with its own copy, not decideFailed', async () => {
    // #2685: the org gained another eligible approver after this intent was
    // created, so the viewer may no longer self-approve. The POST worked — the
    // answer was no — so the generic failure copy must not appear, and neither
    // button may stay live offering an action that can only be refused again.
    decideIntentApproval.mockResolvedValue('not_sole_approver');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/another approver is now required/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/failed to submit the decision/i);
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
    // The register-a-device CTA is for a recoverable state; this one is not.
    expect(screen.queryByText(/register this device/i)).toBeNull();
    // Still pending — it now waits on somebody else, so the parent must not
    // clear it out from under the explanation.
    expect(onIntentDecided).not.toHaveBeenCalled();
  });

  it('refused → terminal state with the refused copy, never "approved"', async () => {
    // The server accepted the approve but refused to apply it and denied the
    // request. decideIntentApproval has already toasted the reason; the card
    // must settle terminally and must not read as approved.
    decideIntentApproval.mockResolvedValue('refused');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/your approval was blocked/i);
    // The decided-approve state renders "Action approved"; a refusal never does.
    expect(screen.queryByText(/action approved/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
    // Decided (denied), so the parent may clear it — same as a 409/410.
    expect(onIntentDecided).toHaveBeenCalledOnce();
  });

  it('deny → decideIntentApproval(deny) → onIntentDecided', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /deny/i }));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledWith('ap-1', 'deny', undefined, undefined);
  });

  // #5600 — the scope is what tells the decide helper whether a passkey
  // ceremony is required at all. A card that forwards nothing makes every
  // supervised self-approve pay a ceremony the server stopped asking for.
  it('forwards approvalScope to decideIntentApproval', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    const onIntentDecided = vi.fn();
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        approvalScope="supervised"
        onIntentDecided={onIntentDecided}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledWith('ap-1', 'approve', undefined, 'supervised', {
      reauthRequiredMessage: expect.stringMatching(/critical request/i),
    });
  });

  it('disables both buttons while the ceremony is in flight', async () => {
    let resolveDecide: (value: string) => void = () => {};
    decideIntentApproval.mockReturnValue(
      new Promise<string>(resolve => {
        resolveDecide = resolve;
      }),
    );
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /waiting for verification/i })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: /deny/i })).toBeDisabled();

    // Settle the in-flight promise inside act() so the final state update is
    // flushed before the test ends (otherwise React logs an act() warning).
    await act(async () => {
      resolveDecide('decided');
    });
  });

  it('shows an actionable header and no "waiting for an approver" hint when self-deciding', () => {
    render(
      <AiApprovalDialog
        {...selfProps}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    expect(screen.getByText(/your approval is required/i)).toBeInTheDocument();
    expect(screen.queryByText(/waiting for an approver/i)).toBeNull();
    expect(
      screen.queryByText(/needs approval in the approvals area or the breeze mobile app/i),
    ).toBeNull();
  });

  it('a keyed remount after needs_device restores the Approve button', async () => {
    // Companion to the AiChatMessages "remounts the approval card" test: that
    // one proves the parent passes key={executionId}; this one proves keying is
    // the right fix — a fresh instance for the next execution comes back with a
    // usable Approve button instead of inheriting `needs_device` forever.
    decideIntentApproval.mockResolvedValue('needs_device');
    const { rerender } = render(
      <AiApprovalDialog
        {...selfProps}
        key="exec-1"
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /register this device/i })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();

    rerender(
      <AiApprovalDialog
        {...selfProps}
        key="exec-2"
        intentBacked
        selfApprovalRequestId="ap-2"
        onIntentDecided={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /register this device/i })).toBeNull();
  });

  it('renders neither Approve nor Deny in the four-eyes case', () => {
    render(<AiApprovalDialog {...selfProps} intentBacked />);
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
    expect(screen.getByText(/waiting for an approver/i)).toBeInTheDocument();
  });
});

// #9534: a supervised self-approve runs no WebAuthn ceremony (#5600), yet the
// button read "Verify & Approve" with a fingerprint icon. It promises a
// verification only when one is actually required: four_eyes (or an unknown
// scope, which decides with the ceremony) and fresh-factor tools.
describe('self-approve button copy matches whether a verification runs (#9534)', () => {
  const props = (toolName = 'file_operations') => ({
    toolName,
    description: 'Read a file',
    input: {} as Record<string, unknown>,
    onApprove: vi.fn<() => void>(),
    onReject: vi.fn<() => void>(),
    intentBacked: true,
    selfApprovalRequestId: 'ap-1',
    onIntentDecided: vi.fn(),
  });

  it('supervised: plain "Approve", no fingerprint icon', () => {
    render(<AiApprovalDialog {...props()} approvalScope="supervised" />);
    const approve = screen.getByTestId('ai-approval-approve');
    expect(approve).toHaveTextContent(/^Approve$/);
    expect(approve.querySelector('[class*="lucide-fingerprint"]')).toBeNull();
  });

  it('supervised: the in-flight label does not claim to wait for a verification', async () => {
    decideIntentApproval.mockReturnValue(new Promise(() => {}));
    render(<AiApprovalDialog {...props()} approvalScope="supervised" />);
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(screen.getByTestId('ai-approval-approve')).toBeDisabled());
    expect(screen.getByTestId('ai-approval-approve')).toHaveTextContent(/approving/i);
    expect(screen.queryByText(/waiting for verification/i)).toBeNull();
  });

  it.each([
    ['four_eyes', 'file_operations'],
    [undefined, 'file_operations'],
    ['supervised', 'diagnose_connectivity'],
  ] as const)('scope %s / %s: "Verify & Approve" with the fingerprint icon', (scope, tool) => {
    render(<AiApprovalDialog {...props(tool)} approvalScope={scope} />);
    const approve = screen.getByTestId('ai-approval-approve');
    expect(approve).toHaveTextContent(/verify & approve/i);
    expect(approve.querySelector('[class*="lucide-fingerprint"]')).not.toBeNull();
  });
});

describe('fresh approver factor (topology diagnose_connectivity, M4-D3)', () => {
  const props = () => ({
    toolName: 'diagnose_connectivity',
    description: 'Run gateway reachability from core-sw-1',
    input: { site_id: 's' } as Record<string, unknown>,
    onApprove: vi.fn<() => void>(),
    onReject: vi.fn<() => void>(),
  });

  it('asks the decide helper for a fresh factor on approve', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    const onIntentDecided = vi.fn();
    render(<AiApprovalDialog {...props()} intentBacked selfApprovalRequestId="ap-1" approvalScope="supervised" onIntentDecided={onIntentDecided} testIdPrefix="topology-proposal" />);
    fireEvent.click(screen.getByTestId('topology-proposal-approve'));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledWith('ap-1', 'approve', undefined, 'supervised', {
      freshFactor: true,
      reauthRequiredMessage: expect.stringMatching(/critical request/i),
    });
  });

  it('fresh_factor_required keeps Approve available for another passkey scan and says why', async () => {
    decideIntentApproval.mockResolvedValue('fresh_factor_required');
    render(<AiApprovalDialog {...props()} intentBacked selfApprovalRequestId="ap-1" approvalScope="supervised" onIntentDecided={vi.fn()} testIdPrefix="topology-proposal" />);
    fireEvent.click(screen.getByTestId('topology-proposal-approve'));
    await waitFor(() => expect(screen.getByTestId('topology-proposal-error')).toHaveTextContent(/fresh passkey/i));
    expect(screen.getByTestId('topology-proposal-approve')).not.toBeDisabled();
    expect(screen.getByTestId('topology-proposal-deny')).toBeInTheDocument();
  });

  it('deny sends no fresh-factor request', async () => {
    decideIntentApproval.mockResolvedValue('decided');
    render(<AiApprovalDialog {...props()} intentBacked selfApprovalRequestId="ap-1" approvalScope="supervised" onIntentDecided={vi.fn()} testIdPrefix="topology-proposal" />);
    fireEvent.click(screen.getByTestId('topology-proposal-deny'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledWith('ap-1', 'deny', undefined, 'supervised'));
  });
});

describe('self-approve expiry countdown', () => {
  // The intent behind a sole-operator card still dies at CHAT_EXPIRY_MS (5
  // min). Without a visible timer the user only discovers that by completing a
  // Touch ID prompt and collecting a 410 — so the actionable card shows the
  // countdown, while the passive four-eyes card (nothing to act on, somebody
  // else's deadline) still does not.
  const makeSelfProps = () => ({
    toolName: 'file_operations',
    description: 'Read a file',
    input: {} as Record<string, unknown>,
    onApprove: vi.fn<() => void>(),
    onReject: vi.fn<() => void>(),
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the countdown timer when canSelfDecide', () => {
    render(
      <AiApprovalDialog
        {...makeSelfProps()}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );

    expect(screen.getByRole('timer')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    expect(screen.getByRole('timer')).toHaveTextContent('5:00');
  });

  it('ticks the countdown down as time passes', () => {
    render(
      <AiApprovalDialog
        {...makeSelfProps()}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(65_000);
    });

    expect(screen.getByRole('timer')).toHaveTextContent('3:5');
  });

  it('anchors the countdown to intentExpiresAt when provided (not the mount-relative 5:00)', () => {
    // The intent's real server-side deadline is 90s out — the card must show
    // that, not a fresh 5:00 window, so it cannot silently disagree with the
    // server's actual expiry.
    render(
      <AiApprovalDialog
        {...makeSelfProps()}
        intentBacked
        selfApprovalRequestId="ap-1"
        intentExpiresAt={new Date(Date.now() + 90_000).toISOString()}
        onIntentDecided={vi.fn()}
      />,
    );

    expect(screen.getByRole('timer')).toHaveTextContent('1:30');
  });

  it('does not render the countdown for the four-eyes case', () => {
    render(<AiApprovalDialog {...makeSelfProps()} intentBacked />);

    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('never auto-rejects an intent-backed card when the timer runs out', () => {
    // The client-side auto-deny is a legacy-Tier-2 mechanism. Firing it against
    // a durable intent would POST a self-approval-shaped request the backend
    // correctly refuses, so zero must settle the card locally instead.
    const props = makeSelfProps();
    render(
      <AiApprovalDialog
        {...props}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(5 * 60 * 1000 + 2000);
    });

    expect(props.onReject).not.toHaveBeenCalled();
    expect(props.onApprove).not.toHaveBeenCalled();
    expect(decideIntentApproval).not.toHaveBeenCalled();
  });

  it('settles into the terminal expired state at zero, with no doomed buttons', () => {
    render(
      <AiApprovalDialog
        {...makeSelfProps()}
        intentBacked
        selfApprovalRequestId="ap-1"
        onIntentDecided={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5 * 60 * 1000 + 2000);
    });

    // Same presentation a server 410 produces — the row really is gone.
    // (getAllByRole: the urgent sr-only warning is also role="alert" at 0:00.)
    expect(
      screen.getAllByRole('alert').map(el => el.textContent).join(' '),
    ).toMatch(/expired/i);
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
    expect(screen.getByRole('timer')).toHaveTextContent('0:00');
  });

  it('still auto-rejects a legacy (non-intent) card at zero', () => {
    // Guard against the countdown-widening change accidentally disabling the
    // Tier-2 auto-deny it was originally built for.
    const props = makeSelfProps();
    render(<AiApprovalDialog {...props} />);

    act(() => {
      vi.advanceTimersByTime(5 * 60 * 1000 + 2000);
    });

    expect(props.onReject).toHaveBeenCalled();
  });
});

/**
 * #6475 — org-configured interactive-approval window. `approvalWindowMs`
 * replaces the hard-coded AUTO_DENY_MS as the countdown/progress-bar
 * denominator when the server sends one; absent, the old 5-minute behaviour
 * is unchanged (covered by the suite above, which never sets these props).
 */
describe('org-configured approval window (#6475)', () => {
  const makeLegacyProps = () => ({
    toolName: 'file_operations',
    description: 'Read a file',
    input: {} as Record<string, unknown>,
    onApprove: vi.fn<() => void>(),
    onReject: vi.fn<() => void>(),
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a ~30-minute countdown for a 30-minute approvalWindowMs, and does not auto-deny at 5 minutes', () => {
    const props = makeLegacyProps();
    render(<AiApprovalDialog {...props} approvalWindowMs={30 * 60 * 1000} />);

    expect(screen.getByRole('timer')).toHaveTextContent('30:00');

    // Past the OLD 5-minute mark: must still be counting down, not denied.
    act(() => {
      vi.advanceTimersByTime(5 * 60 * 1000 + 2000);
    });
    expect(props.onReject).not.toHaveBeenCalled();
    expect(screen.getByRole('timer')).toHaveTextContent('24:5');

    // Past the real 30-minute deadline: now it auto-denies.
    act(() => {
      vi.advanceTimersByTime(25 * 60 * 1000);
    });
    expect(props.onReject).toHaveBeenCalled();
  });

  it('anchors to approvalExpiresAt (legacy non-intent path) instead of a fresh window', () => {
    render(
      <AiApprovalDialog
        {...makeLegacyProps()}
        approvalWindowMs={30 * 60 * 1000}
        approvalExpiresAt={new Date(Date.now() + 10 * 60 * 1000).toISOString()}
      />,
    );

    expect(screen.getByRole('timer')).toHaveTextContent('10:00');
  });

  it('keeps the old 5-minute countdown when approvalWindowMs/approvalExpiresAt are absent', () => {
    render(<AiApprovalDialog {...makeLegacyProps()} />);

    expect(screen.getByRole('timer')).toHaveTextContent('5:00');
  });

  it('sizes the progress bar denominator to the configured window, not AUTO_DENY_MS', () => {
    render(<AiApprovalDialog {...makeLegacyProps()} approvalWindowMs={30 * 60 * 1000} />);

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');

    act(() => {
      vi.advanceTimersByTime(15 * 60 * 1000);
    });
    // Halfway through a 30-minute window: ~50%, not ~0% (which is what
    // dividing by the old 5-minute AUTO_DENY_MS would floor to).
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  });
});

/**
 * #4888 — the run-context row.
 *
 * Letting an assistant choose `runAs` is a privilege decision: it can launch a
 * script whose saved default is the logged-in user as SYSTEM instead. The rule
 * that makes that acceptable is that the human deciding the approval is TOLD
 * which context the run will use — visibly, not buried in the collapsed
 * parameter JSON, which is where an un-rendered `runAs` would otherwise land.
 *
 * These assert on rendered text, and specifically on text OUTSIDE the
 * `<details>` blob: a card that "contains the word system" only because the
 * raw input JSON happens to spell it is not the control this issue asked for.
 */
describe('AiApprovalDialog — script run context (#4888)', () => {
  const scriptProps = {
    ...baseProps,
    toolName: 'run_script',
    description: 'Run script abcd1234... on 1 device(s)',
    input: { scriptId: 'abcd1234-0000-0000-0000-000000000000', deviceIds: ['d1'] },
  };

  it('names the SYSTEM context for an assistant-chosen system run', () => {
    render(
      <AiApprovalDialog
        {...scriptProps}
        scriptRunContext={{
          effectiveRunAs: 'system',
          scriptDefaultRunAs: 'system',
          chosenByAssistant: true,
          targetSessionId: null,
        }}
      />
    );

    const row = screen.getByTestId('approval-run-context');
    expect(row).toHaveTextContent(/system/i);
    expect(row).toHaveTextContent(/chosen by Breeze AI/i);
  });

  it('calls out an assistant override of the script’s saved default', () => {
    render(
      <AiApprovalDialog
        {...scriptProps}
        scriptRunContext={{
          effectiveRunAs: 'system',
          scriptDefaultRunAs: 'user',
          chosenByAssistant: true,
          targetSessionId: null,
        }}
      />
    );

    const row = screen.getByTestId('approval-run-context');
    // Both halves have to be present: what it WILL run as, and what it
    // normally runs as. Either alone leaves the approver unable to tell an
    // escalation from business as usual.
    expect(row).toHaveTextContent(/system/i);
    expect(row).toHaveTextContent(/overriding the script/i);
    expect(row).toHaveTextContent(/logged-in user/i);
  });

  it('says the context came from the script when the assistant chose nothing', () => {
    render(
      <AiApprovalDialog
        {...scriptProps}
        scriptRunContext={{
          effectiveRunAs: 'user',
          scriptDefaultRunAs: 'user',
          chosenByAssistant: false,
          targetSessionId: null,
        }}
      />
    );

    const row = screen.getByTestId('approval-run-context');
    expect(row).toHaveTextContent(/logged-in user/i);
    expect(row).toHaveTextContent(/saved default/i);
    expect(row).not.toHaveTextContent(/chosen by Breeze AI/i);
  });

  it('names the pinned Windows session for a session-targeted user run', () => {
    render(
      <AiApprovalDialog
        {...scriptProps}
        scriptRunContext={{
          effectiveRunAs: 'user',
          scriptDefaultRunAs: 'system',
          chosenByAssistant: true,
          targetSessionId: 3,
        }}
      />
    );

    expect(screen.getByTestId('approval-run-context')).toHaveTextContent(/session 3/i);
  });

  it('renders no run-context row for a non-script tool', () => {
    render(<AiApprovalDialog {...baseProps} />);

    expect(screen.queryByTestId('approval-run-context')).toBeNull();
  });
});
