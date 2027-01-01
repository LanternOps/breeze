import { describe, it, expect, beforeEach, vi } from 'vitest';

// Deliberately does NOT mock this module itself (unlike abuseSignalsSweep.test.ts) —
// these tests exercise runAbuseDigest's real branches around ops-alert config.
const { dbExecute, isOpsAlertingConfigured, sendOpsAlert } = vi.hoisted(() => ({
  dbExecute: vi.fn().mockResolvedValue([]),
  isOpsAlertingConfigured: vi.fn(),
  sendOpsAlert: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: { execute: dbExecute },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));

vi.mock('../opsAlerts', async (orig) => ({
  ...(await orig<typeof import('../opsAlerts')>()),
  isOpsAlertingConfigured,
  sendOpsAlert,
}));

import { runAbuseDigest } from './index';
import { opsText } from '../opsAlerts';

const HOSTILE = '[click](http://evil.example) `x`\n@everyone';

beforeEach(() => {
  vi.clearAllMocks();
  dbExecute.mockResolvedValue([]);
});

describe('runAbuseDigest', () => {
  it('skips and warns without throwing when ops alerting is not configured', async () => {
    isOpsAlertingConfigured.mockReturnValue(false);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(runAbuseDigest()).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith('[AbuseSignals] Digest skipped — ops alerting not configured');
    expect(sendOpsAlert).not.toHaveBeenCalled();
    expect(dbExecute).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('throws when configured but delivery fails, so the job lands in the failed set', async () => {
    isOpsAlertingConfigured.mockReturnValue(true);
    sendOpsAlert.mockResolvedValue(false);

    await expect(runAbuseDigest()).rejects.toThrow('[AbuseSignals] Weekly digest delivery failed');
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  });

  it('does not throw when configured and delivery succeeds', async () => {
    isOpsAlertingConfigured.mockReturnValue(true);
    sendOpsAlert.mockResolvedValue(true);

    await expect(runAbuseDigest()).resolves.toBeUndefined();
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  });

  it('escapes partner names in the watch-tier lines', async () => {
    isOpsAlertingConfigured.mockReturnValue(true);
    sendOpsAlert.mockResolvedValue(true);
    dbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ signal_key: 'k', score: 5, name: HOSTILE }])
      .mockResolvedValueOnce([{ count: '1' }]);
    await runAbuseDigest();
    const { body } = sendOpsAlert.mock.calls[0]![0] as { body: string };
    expect(body).toContain(opsText(HOSTILE));
    expect(body).not.toContain('](http');
    expect(body).not.toContain('`x`');
    expect(body).not.toContain('\n@everyone');
  });

  it('lists only watch signals first fired this week and says how many it left out', async () => {
    isOpsAlertingConfigured.mockReturnValue(true);
    sendOpsAlert.mockResolvedValue(true);
    dbExecute
      .mockResolvedValueOnce([{ severity: 'watch', count: '134' }])
      .mockResolvedValueOnce([{ signal_key: 'k', score: 55, name: 'New Co', total: '23' }])
      .mockResolvedValueOnce([{ count: '12' }]);
    await runAbuseDigest();
    const { body } = sendOpsAlert.mock.calls[0]![0] as { body: string };
    expect(body).toContain('watch: 134');
    expect(body).toContain('New watch signals this week:\n- New Co: k (score 55)\n(+22 more not listed)');
    expect(body).toContain('Older watch signals still open: 111');
  });

  it('says so when no watch signal is new this week', async () => {
    isOpsAlertingConfigured.mockReturnValue(true);
    sendOpsAlert.mockResolvedValue(true);
    await runAbuseDigest();
    const { body } = sendOpsAlert.mock.calls[0]![0] as { body: string };
    expect(body).toContain('New watch signals this week: none');
  });
});
