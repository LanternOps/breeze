/**
 * user_risk_scores is under forced row-level security, so a DELETE that runs
 * without the system context matches no rows and reports success. When the
 * system context helper is missing, the sweep must fail, not run contextless.
 */
import { describe, expect, it, vi } from 'vitest';

const { dbExecuteMock, capturedProcessor } = vi.hoisted(() => ({
  dbExecuteMock: vi.fn(async () => ({ rowCount: 0 })),
  capturedProcessor: { current: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {
    constructor(_name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      capturedProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));
vi.mock('../db', () => ({
  db: { execute: (...args: unknown[]) => dbExecuteMock(...(args as [])) },
  // The helper is missing (a broken or partial module load).
  withSystemDbAccessContext: undefined,
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { createUserRiskRetentionWorker } from './userRiskRetention';

describe('user risk retention without the system context helper', () => {
  it('fails instead of deleting without a system context', async () => {
    createUserRiskRetentionWorker();
    await expect(capturedProcessor.current!({ data: {} })).rejects.toThrow(/withSystemDbAccessContext is not available/);
    expect(dbExecuteMock).not.toHaveBeenCalled();
  });
});
