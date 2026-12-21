import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import {
  REMOVAL_RESULT_SUMMARY_MAX,
  deriveRemovalTargetState,
  removalRunIdFromPayload,
} from './outcomes';

const RUN = '11111111-1111-4111-8111-111111111111';

describe('removalRunIdFromPayload', () => {
  it('reads a uuid removalRunId and ignores anything else', () => {
    expect(removalRunIdFromPayload({ removalRunId: RUN })).toBe(RUN);
    expect(removalRunIdFromPayload({ removalRunId: 'not-a-uuid' })).toBeNull();
    expect(removalRunIdFromPayload({ policyId: RUN })).toBeNull();
    expect(removalRunIdFromPayload(null)).toBeNull();
  });
});

describe('deriveRemovalTargetState', () => {
  it('a success sets the target uninstalled', () => {
    expect(deriveRemovalTargetState([{ status: 'completed', result: { status: 'completed' } }], { expectedCommands: 1 }))
      .toEqual({ status: 'uninstalled', reason: null, terminal: true });
  });

  it('a failure sets failed with the redacted reason', () => {
    const derived = deriveRemovalTargetState(
      [{ status: 'failed', result: { status: 'failed', error: 'msiexec exited with 1603 key AKIAIOSFODNN7EXAMPLE' } }],
      { expectedCommands: 1 },
    );
    expect(derived?.status).toBe('failed');
    expect(derived?.terminal).toBe(true);
    expect(derived?.reason).toContain('1603');
    expect(derived?.reason).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('a completed command whose result says failed is a failure', () => {
    expect(deriveRemovalTargetState(
      [{ status: 'completed', result: { status: 'failed', stderr: 'not found in the registry' } }],
      { expectedCommands: 1 },
    )).toMatchObject({ status: 'failed', reason: 'not found in the registry' });
  });

  it('a delivery-clock timeout is expired, an execution timeout is failed', () => {
    expect(deriveRemovalTargetState(
      [{ status: 'failed', result: { status: 'timeout', clock: 'delivery', error: 'never delivered' } }],
      { expectedCommands: 1 },
    )).toEqual({ status: 'expired', reason: 'never delivered', terminal: true });
    expect(deriveRemovalTargetState(
      [{ status: 'failed', result: { status: 'timeout', error: 'no response' } }],
      { expectedCommands: 1 },
    )).toEqual({ status: 'failed', reason: 'no response', terminal: true });
  });

  it('a cancelled command is cancelled', () => {
    expect(deriveRemovalTargetState(
      [{ status: 'cancelled', result: { status: 'cancelled', error: 'Removal stopped by a technician' } }],
      { expectedCommands: 1 },
    )).toEqual({ status: 'cancelled', reason: 'Removal stopped by a technician', terminal: true });
  });

  it('a claimed command is running and a pending one is queued, neither terminal', () => {
    expect(deriveRemovalTargetState([{ status: 'sent', result: null }], { expectedCommands: 1 }))
      .toEqual({ status: 'running', reason: null, terminal: false });
    expect(deriveRemovalTargetState([{ status: 'pending', result: null }], { expectedCommands: 1 }))
      .toEqual({ status: 'queued', reason: null, terminal: false });
  });

  it('a device with several versions stays open until every uninstall ends', () => {
    expect(deriveRemovalTargetState(
      [{ status: 'completed', result: { status: 'completed' } }, { status: 'sent', result: null }],
      { expectedCommands: 2 },
    )).toEqual({ status: 'running', reason: null, terminal: false });
  });

  it('one failed version fails the device even when the other was removed', () => {
    expect(deriveRemovalTargetState(
      [
        { status: 'completed', result: { status: 'completed' } },
        { status: 'failed', result: { status: 'failed', error: 'exit code 1618' } },
      ],
      { expectedCommands: 2 },
    )).toEqual({ status: 'failed', reason: 'exit code 1618', terminal: true });
  });

  it('a version that was never queued keeps a fully completed device failed', () => {
    expect(deriveRemovalTargetState(
      [{ status: 'completed', result: { status: 'completed' } }],
      { expectedCommands: 2, queueError: '2.0: refused' },
    )).toEqual({ status: 'failed', reason: '2.0: refused', terminal: true });
  });

  it('no command at all leaves the target as it is', () => {
    expect(deriveRemovalTargetState([], { expectedCommands: 1 })).toBeNull();
  });

  it('truncates a long reason', () => {
    const derived = deriveRemovalTargetState(
      [{ status: 'failed', result: { status: 'failed', error: 'x'.repeat(5000) } }],
      { expectedCommands: 1 },
    );
    expect(derived?.reason?.length).toBeLessThanOrEqual(REMOVAL_RESULT_SUMMARY_MAX);
  });
});
