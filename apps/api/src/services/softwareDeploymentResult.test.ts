import { beforeEach, describe, expect, it, vi } from 'vitest';

const updateMock = vi.fn();
const applyAutomationActionTerminalMock = vi.fn().mockResolvedValue(true);

vi.mock('../db', () => ({
  db: {
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
}));

vi.mock('../db/schema', () => ({
  deploymentResults: {
    id: 'deployment_results.id',
    deploymentId: 'deployment_results.deployment_id',
    deviceId: 'deployment_results.device_id',
    status: 'deployment_results.status',
    retryCount: 'deployment_results.retry_count',
  },
}));

vi.mock('./automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

import { and, eq } from 'drizzle-orm';
import { deploymentResults } from '../db/schema';
import {
  applySoftwareInstallResult,
  reconcileSoftwareInstallResult,
} from './softwareDeploymentResult';

const DEPLOYMENT_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';

// A complete, well-formed PEM private-key block that the redaction chokepoint
// must strip from persisted output/errorMessage.
const PRIVATE_KEY_BLOCK = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDexampleAAAA1234',
  '-----END PRIVATE KEY-----',
].join('\n');

/** Legacy shape: `.where()` resolves directly, with no `.returning()` method — matches the pre-#returning callers this helper originally modeled. */
function riggedUpdate() {
  const whereMock = vi.fn().mockResolvedValue(undefined);
  const setMock = vi.fn().mockReturnValue({ where: whereMock });
  updateMock.mockReturnValue({ set: setMock });
  return { setMock, whereMock };
}

/** Modern shape: `.where()` returns an object exposing `.returning()`, so the guard's row-count check (and its rejection logging) actually exercises. */
function riggedUpdateWithReturning(returningRows: unknown[]) {
  const returningMock = vi.fn().mockResolvedValue(returningRows);
  const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
  const setMock = vi.fn().mockReturnValue({ where: whereMock });
  updateMock.mockReturnValue({ set: setMock });
  return { setMock, whereMock, returningMock };
}

describe('reconcileSoftwareInstallResult installer secrecy (#8170)', () => {
  const FILE_NAME = 'setupdownloader_[aHR0cHM6Ly9leGFtcGxlLnRlc3Q=-synthetic].exe';
  const URL_ = 'https://download.example.test/Packages/setupdownloader_%5BaHR0cHM6Ly9leGFtcGxlLnRlc3Q%3D-synthetic%5D.exe';
  const leak = `fork/exec C:\\Temp\\${FILE_NAME}: fetched from ${URL_}`;
  const scrubbed = 'fork/exec C:\\Temp\\[installer]: fetched from [installer]';
  const reconcile = (payload: Record<string, unknown>, result: Record<string, unknown>) => reconcileSoftwareInstallResult(
    { id: 'command-1', type: 'software_install', payload: { deploymentId: DEPLOYMENT_ID, retryCount: 0, fileName: FILE_NAME, downloadUrl: URL_, ...payload } },
    DEVICE_ID,
    { status: 'failed', exitCode: 1, ...result },
    undefined,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    applyAutomationActionTerminalMock.mockResolvedValue(true);
  });

  it('a framework provider result stores no file name or link in output, error or the automation terminal', async () => {
    const { setMock } = riggedUpdateWithReturning([{ id: 'result-1' }]);
    await reconcile({ integrationProvider: 'bitdefender' }, { stdout: leak, error: leak });
    expect(setMock.mock.calls[0]![0]).toMatchObject({ output: scrubbed, errorMessage: scrubbed });
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({ output: scrubbed, error: scrubbed }));
  });

  it('stderr is scrubbed too when the agent sent no error', async () => {
    const { setMock } = riggedUpdate();
    await reconcile({ integrationProvider: 'bitdefender' }, { stderr: leak });
    expect(setMock.mock.calls[0]![0].errorMessage).toBe(scrubbed);
  });

  it('a result with no framework provider on its payload is untouched', async () => {
    const { setMock } = riggedUpdate();
    await reconcile({}, { stdout: leak, error: leak });
    expect(setMock.mock.calls[0]![0]).toMatchObject({ output: leak, errorMessage: leak });
  });
});

describe('applySoftwareInstallResult', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyAutomationActionTerminalMock.mockResolvedValue(true);
  });

  it('maps completed + exit code 0 to completed', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
      stdout: 'installed ok',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.status).toBe('completed');
    expect(stored.exitCode).toBe(0);
    expect(stored.output).toBe('installed ok');
    expect(stored.completedAt).toBeInstanceOf(Date);
  });

  it('maps completed + non-zero exit code to failed', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 1603,
      stderr: 'msi fatal error',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.status).toBe('failed');
    expect(stored.exitCode).toBe(1603);
    // No error field → stderr becomes the errorMessage.
    expect(stored.errorMessage).toBe('msi fatal error');
  });

  it.each(['failed', 'timeout'] as const)('maps agent status %s to failed', async (status) => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status,
      error: 'download failed',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.status).toBe('failed');
    expect(stored.errorMessage).toBe('download failed');
    expect(stored.exitCode).toBeNull();
  });

  it('guards the UPDATE on status=pending AND retryCount=attempt (default 0) so double delivery is a no-op', async () => {
    const { whereMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
    });

    expect(whereMock).toHaveBeenCalledWith(
      and(
        eq(deploymentResults.deploymentId, DEPLOYMENT_ID),
        eq(deploymentResults.deviceId, DEVICE_ID),
        eq(deploymentResults.status, 'pending'),
        eq(deploymentResults.retryCount, 0),
      ),
    );
  });

  it('guards the UPDATE on the explicit attemptNumber when provided', async () => {
    const { whereMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
      attemptNumber: 3,
    });

    expect(whereMock).toHaveBeenCalledWith(
      and(
        eq(deploymentResults.deploymentId, DEPLOYMENT_ID),
        eq(deploymentResults.deviceId, DEVICE_ID),
        eq(deploymentResults.status, 'pending'),
        eq(deploymentResults.retryCount, 3),
      ),
    );
  });

  // Race-condition coverage (retry re-dispatch under a new command id): a
  // late result carrying a superseded attempt number must never be applied,
  // even though its deploymentId/deviceId and status='pending' would
  // otherwise match — this is what stops attempt-1's late completion from
  // landing on attempt-2's fresh 'pending' row after a retry.
  describe('retry-race attempt guard', () => {
    it('(a) rejects a late result carrying the OLD attempt suffix after a retry bumped retryCount', async () => {
      // The row is currently on its 2nd attempt (retryCount=2, i.e. one
      // retry happened after the original dispatch). A stale result from the
      // superseded attempt-1 command id arrives late and must not apply —
      // simulated here by the UPDATE's retryCount=1 condition matching zero
      // real rows (the row is actually at retryCount=2).
      const { whereMock, returningMock } = riggedUpdateWithReturning([]);

      const effectiveId = await applySoftwareInstallResult({
        deploymentId: DEPLOYMENT_ID,
        deviceId: DEVICE_ID,
        status: 'completed',
        exitCode: 0,
        attemptNumber: 1,
      });

      expect(effectiveId).toBeNull();

      expect(whereMock).toHaveBeenCalledWith(
        and(
          eq(deploymentResults.deploymentId, DEPLOYMENT_ID),
          eq(deploymentResults.deviceId, DEVICE_ID),
          eq(deploymentResults.status, 'pending'),
          eq(deploymentResults.retryCount, 1),
        ),
      );
      expect(returningMock).toHaveBeenCalled();
    });

    it('(b) applies a result whose attempt number matches the row current retryCount', async () => {
      const { setMock, whereMock } = riggedUpdateWithReturning([{ id: 'dr-row-1' }]);

      const effectiveId = await applySoftwareInstallResult({
        deploymentId: DEPLOYMENT_ID,
        deviceId: DEVICE_ID,
        status: 'completed',
        exitCode: 0,
        stdout: 'installed ok',
        attemptNumber: 2,
      });

      expect(effectiveId).toBe('dr-row-1');
      expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
        source: 'deployment_result',
        deploymentResultId: 'dr-row-1',
        terminalStatus: 'succeeded',
      }));

      expect(whereMock).toHaveBeenCalledWith(
        and(
          eq(deploymentResults.deploymentId, DEPLOYMENT_ID),
          eq(deploymentResults.deviceId, DEVICE_ID),
          eq(deploymentResults.status, 'pending'),
          eq(deploymentResults.retryCount, 2),
        ),
      );
      const stored = setMock.mock.calls[0]![0];
      expect(stored.status).toBe('completed');
      expect(stored.output).toBe('installed ok');
    });

    it('(c) defaults an omitted attempt number to the first attempt', async () => {
      const { setMock, whereMock } = riggedUpdateWithReturning([{ id: 'dr-row-1' }]);

      await applySoftwareInstallResult({
        deploymentId: DEPLOYMENT_ID,
        deviceId: DEVICE_ID,
        status: 'completed',
        exitCode: 0,
      });

      expect(whereMock).toHaveBeenCalledWith(
        and(
          eq(deploymentResults.deploymentId, DEPLOYMENT_ID),
          eq(deploymentResults.deviceId, DEVICE_ID),
          eq(deploymentResults.status, 'pending'),
          eq(deploymentResults.retryCount, 0),
        ),
      );
      const stored = setMock.mock.calls[0]![0];
      expect(stored.status).toBe('completed');
    });

    it('logs a rejection warning when the attempt guard drops a result', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      riggedUpdateWithReturning([]);

      await applySoftwareInstallResult({
        deploymentId: DEPLOYMENT_ID,
        deviceId: DEVICE_ID,
        status: 'completed',
        exitCode: 0,
        attemptNumber: 1,
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('attempt=1'));
      warnSpy.mockRestore();
    });

    it('does not warn when the update applies normally', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      riggedUpdateWithReturning([{ id: 'dr-row-1' }]);

      await applySoftwareInstallResult({
        deploymentId: DEPLOYMENT_ID,
        deviceId: DEVICE_ID,
        status: 'completed',
        exitCode: 0,
        attemptNumber: 2,
      });

      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  it('prefers agent-reported startedAt over durationMs reconstruction', async () => {
    const { setMock } = riggedUpdate();
    const startedAt = '2026-07-28T10:00:00.000Z';

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
      startedAt,
      durationMs: 60_000,
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.startedAt).toEqual(new Date(startedAt));
  });

  it('reconstructs startedAt from durationMs for pre-startedAt agents', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
      durationMs: 30_000,
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.completedAt.getTime() - stored.startedAt.getTime()).toBe(30_000);
  });

  it('falls back to completedAt when neither startedAt nor durationMs is present', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'failed',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.startedAt).toEqual(stored.completedAt);
  });

  it('redacts private-key blocks from output and errorMessage before persisting', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
      stdout: `install-log ${PRIVATE_KEY_BLOCK} done`,
      error: `install-error ${PRIVATE_KEY_BLOCK} boom`,
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.output).toBe('install-log [PRIVATE_KEY_REDACTED] done');
    expect(stored.errorMessage).toBe('install-error [PRIVATE_KEY_REDACTED] boom');
    expect(JSON.stringify(stored)).not.toContain('BEGIN PRIVATE KEY');
  });

  it('strips ANSI colour escapes from output and errorMessage before persisting (#10307)', async () => {
    const { setMock } = riggedUpdateWithReturning([{ id: 'dr-ansi' }]);
    const ESC = '\u001b';

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'failed',
      exitCode: 1,
      stdout: `${ESC}[90m14:03${ESC}[0m ${ESC}[31mERR${ESC}[0m Invalid provisioning code\r\n`,
      stderr: `${ESC}[31mfatal${ESC}[0m`,
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.output).toBe('14:03 ERR Invalid provisioning code\n');
    expect(stored.errorMessage).toBe('fatal');
    const terminal = applyAutomationActionTerminalMock.mock.calls[0]![0];
    expect(terminal.output).toBe('14:03 ERR Invalid provisioning code\n');
    expect(terminal.error).toBe('fatal');
    expect(JSON.stringify({ stored, terminal })).not.toContain(ESC);
  });

  it('normalizes a manager_unavailable-prefixed error to the web-facing badge string', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'failed',
      error: 'manager_unavailable: winget.exe not found under WindowsApps',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.errorMessage).toBe(
      'Package manager unavailable on this device: winget.exe not found under WindowsApps',
    );
    expect(stored.status).toBe('failed');
  });

  it('passes through a plain (non-manager_unavailable) error unchanged', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'failed',
      error: 'download failed: connection reset',
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.errorMessage).toBe('download failed: connection reset');
    expect(stored.status).toBe('failed');
  });

  it('stores null output/errorMessage when the agent supplied none', async () => {
    const { setMock } = riggedUpdate();

    await applySoftwareInstallResult({
      deploymentId: DEPLOYMENT_ID,
      deviceId: DEVICE_ID,
      status: 'completed',
      exitCode: 0,
    });

    const stored = setMock.mock.calls[0]![0];
    expect(stored.output).toBeNull();
    expect(stored.errorMessage).toBeNull();
  });
});
