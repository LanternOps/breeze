import { describe, expect, it } from 'vitest';
import { crashExitCode, strictRequested } from './preflightCli';
import { runUpgradePreflight } from './upgradePreflightRunner';

describe('runUpgradePreflight with an unreachable database', () => {
  // A database failure must become the broad report, not a crash. Port 1 refuses
  // at once, so the case needs no DNS.
  it('returns the broad report when the database is unreachable', async () => {
    const logger = { log: () => {}, warn: () => {} };
    const { report, exitCode } = await runUpgradePreflight({
      databaseUrl: 'postgres://breeze:breeze@127.0.0.1:1/breeze',
      currentVersion: '0.116.0',
      logger,
      strict: true,
    });
    expect(report.historyKnown).toBe(false);
    expect(report.historyNote).toMatch(/could not read breeze_version_history: connect ECONNREFUSED/);
    expect(exitCode).toBe(1);
  }, 20_000); // retries against the refused port wait out postgres.js' reconnect backoff; stay above the runner's 15s DEFAULT_TIMEOUT_MS
});

describe('strictRequested', () => {
  it('is off by default', () => {
    expect(strictRequested([], {})).toBe(false);
    expect(strictRequested(['--json'], { BREEZE_UPGRADE_PREFLIGHT_STRICT: 'false' })).toBe(false);
    expect(strictRequested([], { BREEZE_UPGRADE_PREFLIGHT_STRICT: 'yes please' })).toBe(false);
  });

  it('turns on with --strict', () => {
    expect(strictRequested(['--strict'], {})).toBe(true);
  });

  it('turns on with BREEZE_UPGRADE_PREFLIGHT_STRICT=true or 1, tolerating case and whitespace', () => {
    expect(strictRequested([], { BREEZE_UPGRADE_PREFLIGHT_STRICT: 'true' })).toBe(true);
    expect(strictRequested([], { BREEZE_UPGRADE_PREFLIGHT_STRICT: ' TRUE ' })).toBe(true);
    expect(strictRequested([], { BREEZE_UPGRADE_PREFLIGHT_STRICT: '1' })).toBe(true);
  });
});

describe('crashExitCode', () => {
  it('fails only a strict run', () => {
    expect(crashExitCode(false)).toBe(0);
    expect(crashExitCode(true)).toBe(1);
  });
});
