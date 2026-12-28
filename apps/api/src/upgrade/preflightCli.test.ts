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
  }, 20_000); // the refusal itself takes milliseconds; the time goes to the first, cold import of the db module

  // postgres() 4 accepts a malformed URL and fails on the first query. An
  // out-of-range port does so without the DNS lookup 'not a url' would make.
  it('returns the broad report for a malformed DATABASE_URL', async () => {
    const logger = { log: () => {}, warn: () => {} };
    const { report, exitCode } = await runUpgradePreflight({
      databaseUrl: 'postgres://breeze:breeze@127.0.0.1:99999/breeze',
      currentVersion: '0.116.0',
      logger,
      strict: true,
    });
    expect(report.historyKnown).toBe(false);
    expect(report.historyNote).toMatch(/could not read breeze_version_history: Port should be >= 0 and < 65536/);
    expect(exitCode).toBe(1);
  });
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
