import type { ComponentProps } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ExecutionDetails from './ExecutionDetails';
import type { ScriptExecution } from './ExecutionHistory';
import type { Permission } from '@/stores/auth';

const withScriptsExecute: Permission[] = [{ resource: 'scripts', action: 'execute' }];

function baseExecution(overrides: Partial<ScriptExecution> = {}): ScriptExecution {
  return {
    id: 'exec-1',
    scriptId: 'script-1',
    scriptName: 'Inventory Sync',
    deviceId: 'device-1',
    deviceHostname: 'workstation-01',
    status: 'completed',
    startedAt: '2026-09-01T10:00:00.000Z',
    completedAt: '2026-09-01T10:00:05.000Z',
    exitCode: 0,
    stdout: 'ok',
    ...overrides
  };
}

function renderExecution(
  overrides: Partial<ScriptExecution> = {},
  extraProps: Partial<ComponentProps<typeof ExecutionDetails>> = {}
) {
  return render(
    <ExecutionDetails
      execution={baseExecution(overrides)}
      isOpen={true}
      onClose={() => {}}
      {...extraProps}
    />
  );
}

describe('ExecutionDetails custom-field write summary', () => {
  it('shows applied and rejected custom-field writes', async () => {
    renderExecution({
      stdout: 'ok',
      customFieldResult: {
        applied: ['ram_slot_type'],
        rejected: [{ key: 'asset_tag', reason: 'not_script_writable' }]
      }
    });

    expect(await screen.findByTestId('exec-custom-fields-applied')).toHaveTextContent('ram_slot_type');
    expect(screen.getByTestId('exec-custom-fields-rejected')).toHaveTextContent('asset_tag');
    // The raw reason code is translated, not shown verbatim -- see the
    // 'falls back to the raw code' test below for the untranslated case.
    expect(screen.getByTestId('exec-custom-fields-rejected')).toHaveTextContent('Field is not script-writable');
  });

  it('renders nothing when customFieldResult is null', () => {
    renderExecution({ customFieldResult: null });

    expect(screen.queryByTestId('exec-custom-fields-applied')).not.toBeInTheDocument();
    expect(screen.queryByTestId('exec-custom-fields-rejected')).not.toBeInTheDocument();
  });

  it('renders the rejected list even when nothing was applied', () => {
    renderExecution({
      customFieldResult: {
        applied: [],
        rejected: [{ key: 'asset_tag', reason: 'unknown_field' }]
      }
    });

    expect(screen.getByTestId('exec-custom-fields-applied')).toBeInTheDocument();
    expect(screen.getByTestId('exec-custom-fields-rejected')).toHaveTextContent('asset_tag');
    expect(screen.getByTestId('exec-custom-fields-rejected')).toHaveTextContent('No custom field with this key');
  });

  it('falls back to the raw reason code for a reason with no translation', () => {
    renderExecution({
      customFieldResult: {
        applied: [],
        // Not one of the known CustomFieldWriteRejection values -- exercises
        // the t(key, { defaultValue }) fallback so a future backend-added
        // reason renders as something rather than an empty string.
        rejected: [{ key: 'asset_tag', reason: 'some_future_reason' }]
      }
    });

    expect(screen.getByTestId('exec-custom-fields-rejected')).toHaveTextContent('some_future_reason');
  });

  it('does not crash when the API payload is missing the applied/rejected arrays', () => {
    renderExecution({
      // Cast past the type: this simulates a malformed/partial API response,
      // which the component must tolerate rather than throw during render.
      customFieldResult: { applied: ['ram_slot_type'] } as unknown as ScriptExecution['customFieldResult']
    });

    expect(screen.getByTestId('exec-custom-fields-applied')).toHaveTextContent('ram_slot_type');
    expect(screen.queryByTestId('exec-custom-fields-rejected')).not.toBeInTheDocument();
  });
});

describe('ExecutionDetails "Run again" (#4885)', () => {
  it('does not render a Run again button when no handler is supplied', () => {
    renderExecution();

    expect(screen.queryByTestId('execution-run-again')).not.toBeInTheDocument();
  });

  it('invokes onRunAgain with the full execution record when clicked', () => {
    const onRunAgain = vi.fn();
    const execution = baseExecution({ parameters: { target: 'C:\\Temp' } });
    renderExecution({ parameters: { target: 'C:\\Temp' } }, { onRunAgain });

    fireEvent.click(screen.getByTestId('execution-run-again'));

    expect(onRunAgain).toHaveBeenCalledTimes(1);
    expect(onRunAgain).toHaveBeenCalledWith(expect.objectContaining({
      id: execution.id,
      scriptId: execution.scriptId,
      deviceId: execution.deviceId,
      parameters: { target: 'C:\\Temp' },
    }));
  });
});

describe('ExecutionDetails run context (#4888)', () => {
  it('names the system context for a run recorded as system', () => {
    renderExecution({ runAs: 'system' });

    expect(screen.getByTestId('run-context-chip')).toHaveTextContent('System');
  });

  it('names the target session for a run recorded as user with a session', () => {
    renderExecution({ runAs: 'user', targetSessionId: 3 });

    expect(screen.getByTestId('run-context-chip')).toHaveTextContent('session 3');
  });

  it('renders "not recorded" -- never "System" -- for a null runAs', () => {
    renderExecution({ runAs: null });

    const chip = screen.getByTestId('run-context-chip');
    expect(chip).toHaveTextContent('Not recorded');
    // This is the assertion that matters: a null runAs must never be
    // rendered as a plausible-but-invented "System", since the column is
    // nullable specifically because pre-#4888 rows genuinely don't know.
    expect(chip).not.toHaveTextContent('System');
  });
});

// The list/detail endpoints never return `duration` -- only startedAt/
// completedAt are on the wire -- so this panel must derive it, same as
// ExecutionHistory's table column.
describe('ExecutionDetails duration (no `duration` field on the wire)', () => {
  it('computes the Duration field from startedAt/completedAt when `duration` is absent', () => {
    renderExecution({
      startedAt: '2026-09-01T10:00:00.000Z',
      completedAt: '2026-09-01T10:01:00.000Z',
      duration: undefined,
    });

    const durationLabel = screen.getByText('Duration');
    expect(durationLabel.parentElement).toHaveTextContent('1m 0s');
  });

  it('shows a placeholder rather than "-" for a pending execution with no started/completed timestamps', () => {
    renderExecution({
      status: 'pending',
      startedAt: null,
      completedAt: undefined,
      duration: undefined,
    });

    const durationLabel = screen.getByText('Duration');
    expect(durationLabel.parentElement).toHaveTextContent('—');
  });
});

// #4767 — this mirrors ExecutionHistory's own Stop wiring (same
// CANCELLABLE_STATUSES/DEFAULT_GRACE_SECONDS constants, deliberately kept
// local rather than shared — see the file header comment), so it needs its
// own regression coverage rather than relying on ExecutionHistory's tests to
// stand in for it.
describe('ExecutionDetails Stop affordance', () => {
  it.each(['pending', 'queued', 'running'] as const)('offers Stop on %s', (status) => {
    renderExecution({ status }, { onCancel: vi.fn(), permissions: withScriptsExecute });
    expect(screen.getByTestId('cancel-execution')).toBeInTheDocument();
  });

  it.each(['completed', 'failed', 'timeout', 'cancelled'] as const)('has no Stop button on %s', (status) => {
    renderExecution({ status }, { onCancel: vi.fn(), permissions: withScriptsExecute });
    expect(screen.queryByTestId('cancel-execution')).toBeNull();
  });

  it('hides Stop without scripts:execute', () => {
    renderExecution({ status: 'running' }, { onCancel: vi.fn(), permissions: [] });
    expect(screen.queryByTestId('cancel-execution')).toBeNull();
  });

  it('shows a disabled Stopping… button while cancelling', () => {
    renderExecution({ status: 'cancelling' }, { onCancel: vi.fn(), permissions: withScriptsExecute });
    expect(screen.getByTestId('cancel-execution')).toBeDisabled();
  });

  it('Force stop sends graceSeconds 0', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn().mockResolvedValue(undefined);
    renderExecution({ status: 'running' }, { onCancel, permissions: withScriptsExecute });

    await user.click(screen.getByTestId('cancel-execution'));
    await user.click(screen.getByTestId('confirm-force-stop'));

    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'exec-1' }), 0);
  });

  it('the primary Stop confirm sends the default 5s grace', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn().mockResolvedValue(undefined);
    renderExecution({ status: 'running' }, { onCancel, permissions: withScriptsExecute });

    await user.click(screen.getByTestId('cancel-execution'));
    await user.click(screen.getByTestId('confirm-stop'));

    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'exec-1' }), 5);
  });
});

describe('ExecutionDetails empty stdout (sweep E5)', () => {
  it('shows "No output" in the open section body, not also "(empty)" in its header', () => {
    // stderr gets real content so its own (unrelated) collapsed "(empty)"
    // marker can't interfere with the assertion below.
    renderExecution({ stdout: undefined, stderr: 'a warning' });

    // The stdout section is `defaultOpen`, so the body's own "No output"
    // message is visible; the header marker used to render at the same time
    // and say the identical thing twice.
    expect(screen.getByText('No output')).toBeInTheDocument();
    expect(screen.queryByText('(empty)')).toBeNull();
  });

  it('still shows the "(empty)" marker on a collapsed empty section', () => {
    // stderr has no content and defaults to collapsed — the header marker is
    // the only signal of emptiness a collapsed section gives, so it must
    // still render there.
    renderExecution({ stdout: 'ok' });

    expect(screen.getByText('(empty)')).toBeInTheDocument();
  });
});

describe('ExecutionDetails purged output (#4342 W2)', () => {
  it('shows the retention note instead of "No output" when outputPurgedAt is set', () => {
    renderExecution({ stdout: undefined, stderr: undefined, outputPurgedAt: '2026-01-01T00:00:00Z' });

    expect(screen.getAllByText(/Output removed after the retention window \([^{}]*\d[^{}]*\)/).length).toBeGreaterThan(0);
    expect(screen.queryByText('No output')).toBeNull();
  });

  it('keeps the existing "No output" copy when outputPurgedAt is null', () => {
    renderExecution({ stdout: undefined, stderr: 'a warning', outputPurgedAt: null });

    expect(screen.getByText('No output')).toBeInTheDocument();
    expect(screen.queryByText(/Output removed after the retention window/)).toBeNull();
  });
});

describe('ExecutionDetails restore-point badge (#4759)', () => {
  it('renders the restore-point badge when the execution carries an outcome', () => {
    renderExecution({
      restorePoint: {
        status: 'created',
        requestId: 'r-1',
        attemptedAt: '2026-09-02T14:03:00Z',
        durationMs: 900,
        message: null,
        existingPointAgeMinutes: null,
        frequencyMinutes: null
      }
    });

    expect(screen.getByTestId('restore-point-badge').textContent).toMatch(
      /restore point creation confirmed/i
    );
  });

  it('shows a requested-but-unreported execution as pending, not as success', () => {
    renderExecution({
      restorePoint: {
        status: 'requested',
        requestId: 'r-2',
        attemptedAt: null,
        durationMs: null,
        message: null,
        existingPointAgeMinutes: null,
        frequencyMinutes: null
      }
    });

    expect(screen.getByTestId('restore-point-badge').textContent).toMatch(/awaiting the device/i);
  });

  it('renders nothing when there is no outcome (null from the API, or absent)', () => {
    const { unmount } = renderExecution({ restorePoint: null });
    expect(screen.queryByTestId('restore-point-badge')).toBeNull();
    unmount();
    renderExecution({});
    expect(screen.queryByTestId('restore-point-badge')).toBeNull();
  });
});

describe('ExecutionDetails queued/pending delivery copy (#9563)', () => {
  const queued: Partial<ScriptExecution> = {
    status: 'queued',
    startedAt: null,
    completedAt: undefined,
    exitCode: undefined,
    stdout: undefined
  };

  it('a queued run on an ONLINE device says it is awaiting pickup, never "device offline"', () => {
    renderExecution({ ...queued, deviceStatus: 'online' });
    expect(screen.getByText('Queued — waiting for the device to pick it up')).toBeInTheDocument();
    expect(screen.getByText(/no active agent session/i)).toBeInTheDocument();
    expect(screen.queryByText(/device offline/i)).toBeNull();
    expect(screen.queryByText(/device is offline/i)).toBeNull();
  });

  it('a queued run with an unknown device status gets the same neutral copy', () => {
    renderExecution({ ...queued });
    expect(screen.getByText('Queued — waiting for the device to pick it up')).toBeInTheDocument();
    expect(screen.queryByText(/device offline/i)).toBeNull();
  });

  it('a queued run on an OFFLINE device keeps a distinct offline message', () => {
    renderExecution({ ...queued, deviceStatus: 'offline' });
    expect(screen.getByText('Queued — device offline')).toBeInTheDocument();
    expect(screen.getByText(/device is offline/i)).toBeInTheDocument();
    expect(screen.queryByText(/no active agent session/i)).toBeNull();
  });

  it('a pending run on an offline device says the device is offline', () => {
    renderExecution({ ...queued, status: 'pending', deviceStatus: 'offline' });
    expect(screen.getByText(/device is offline/i)).toBeInTheDocument();
  });
});

// #13159 — Execution Details for a run that was cancelled in Breeze before it
// was ever delivered must not read as though it ran and was killed.
describe('ExecutionDetails cancelled runs (#13159)', () => {
  it('cancelled while queued: says it never reached the device, no duration, no exit code', () => {
    renderExecution({
      status: 'cancelled',
      cancelState: 'confirmed',
      cancelPrevStatus: 'queued',
      deviceStatus: 'offline',
      startedAt: '2026-12-04T09:00:00.000Z', // queue time
      completedAt: '2026-12-04T09:00:23.000Z', // cancel time
      exitCode: undefined,
      stdout: undefined,
    });

    expect(screen.getByText('Cancelled before it reached the device — nothing ran')).toBeInTheDocument();
    expect(screen.queryByText('Script was stopped on the device')).not.toBeInTheDocument();
    expect(screen.getByText('Did not run')).toBeInTheDocument();
    expect(screen.queryByText('23s')).not.toBeInTheDocument();
  });

  it('cancelled while running: keeps "stopped on the device" and the real duration/exit code', () => {
    renderExecution({
      status: 'cancelled',
      cancelState: 'confirmed',
      cancelPrevStatus: 'running',
      deviceStatus: 'online',
      startedAt: '2026-12-04T10:00:00.000Z',
      completedAt: '2026-12-04T10:02:05.000Z',
      exitCode: 137,
    });

    expect(screen.getByText('Script was stopped on the device')).toBeInTheDocument();
    expect(screen.queryByText(/before it reached the device/)).not.toBeInTheDocument();
    expect(screen.queryByText('Did not run')).not.toBeInTheDocument();
    expect(screen.getByText('2m 5s')).toBeInTheDocument();
    expect(screen.getByText('137')).toBeInTheDocument();
  });
});

describe('ExecutionDetails output states', () => {
  it('without output, "No output" is for a finished run only', () => {
    const { unmount } = renderExecution({ status: 'completed', stdout: undefined });
    expect(screen.getByText('No output')).toBeInTheDocument();
    unmount();

    renderExecution({ status: 'running', stdout: undefined });
    expect(screen.queryByText('No output')).toBeNull();
    expect(screen.getByTestId('execution-output-waiting')).toBeInTheDocument();
  });

  it('shows output that is already there while the run goes on', () => {
    renderExecution({ status: 'running', stdout: 'half way' });
    expect(screen.getByText('half way')).toBeInTheDocument();
    expect(screen.getByTestId('execution-output-waiting')).toBeInTheDocument();
    expect(screen.queryByText('(empty)')).toBeNull();
  });

  it('says that a read failed also when some output is already there', () => {
    renderExecution({ stdout: 'half way' }, { outputState: 'error' });
    expect(screen.getByText('half way')).toBeInTheDocument();
    expect(screen.getByTestId('execution-output-error')).toBeInTheDocument();
  });

  it('a purged run still says its output was removed', () => {
    renderExecution({ stdout: undefined, outputPurgedAt: '2026-10-01T00:00:00.000Z' });
    expect(screen.getByText(/Output removed after the retention window/)).toBeInTheDocument();
  });

  it('offers Retry on a failed read only where the host can read again', () => {
    const { unmount } = renderExecution({ stdout: undefined }, { outputState: 'error' });
    expect(screen.getByTestId('execution-output-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    unmount();

    const onRetryOutput = vi.fn();
    renderExecution({ stdout: undefined }, { outputState: 'error', onRetryOutput });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryOutput).toHaveBeenCalledTimes(1);
  });
});
