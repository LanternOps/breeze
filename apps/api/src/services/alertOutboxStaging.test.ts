import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  afterCommit: vi.fn(),
  execute: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { execute: m.execute, update: m.update },
  assertInTransaction: vi.fn(),
  hasDbAccessContext: () => true,
  runAfterDbContextCommit: m.afterCommit,
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn() }));
vi.mock('./alertCooldown', () => ({ recordStateTransition: vi.fn(), setCooldown: vi.fn() }));
vi.mock('../jobs/alertCorrelation', () => ({ enqueueAlertCorrelation: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { noteAlertOutboxStaged, trackAlertOutboxStaging } from './alertOutboxStaging';
import { scheduleStagedAlertDispatch } from './subjectAlertOutbox';
import { stageRetiredSubjectResolution } from './hardwareHealth/retirementOutbox';

describe('trackAlertOutboxStaging (#13616)', () => {
  it('reports false when nothing noted, true when something did, and passes the result through', async () => {
    expect(await trackAlertOutboxStaging(async () => 1)).toEqual({ result: 1, staged: false });
    expect(await trackAlertOutboxStaging(async () => {
      await Promise.resolve();
      noteAlertOutboxStaged();
      return 2;
    })).toEqual({ result: 2, staged: true });
  });

  it('a note outside any tracked unit is a no-op', () => {
    expect(() => noteAlertOutboxStaged()).not.toThrow();
  });

  it('keeps concurrent units apart', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const [quiet, busy] = await Promise.all([
      trackAlertOutboxStaging(async () => { await gate; return 'quiet'; }),
      trackAlertOutboxStaging(async () => { noteAlertOutboxStaged(); release(); return 'busy'; }),
    ]);
    expect(quiet.staged).toBe(false);
    expect(busy.staged).toBe(true);
  });

  it('propagates a failure without reporting', async () => {
    await expect(trackAlertOutboxStaging(async () => {
      noteAlertOutboxStaged();
      throw new Error('boom');
    })).rejects.toThrow('boom');
  });
});

describe('outbox writers note their staging (#13616)', () => {
  it('scheduleStagedAlertDispatch (every after-commit hand-off) notes it', async () => {
    const { staged } = await trackAlertOutboxStaging(async () => scheduleStagedAlertDispatch('alert-1'));
    expect(staged).toBe(true);
    expect(m.afterCommit).toHaveBeenCalledWith('alert-outbox.dispatch', expect.any(Function));
  });

  it('stageRetiredSubjectResolution notes it once the envelope is in the retirement outbox', async () => {
    m.execute.mockResolvedValueOnce([{ id: 'envelope-1' }]);
    m.update.mockReturnValueOnce({ set: () => ({ where: async () => undefined }) });
    const { staged } = await trackAlertOutboxStaging(() => stageRetiredSubjectResolution('alert-1'));
    expect(staged).toBe(true);
  });
});
