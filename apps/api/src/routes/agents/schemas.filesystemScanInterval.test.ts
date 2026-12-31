import { afterEach, describe, expect, it, vi } from 'vitest';

const NAME = 'FILESYSTEM_ANALYSIS_THRESHOLD_COOLDOWN_MINUTES';

async function intervalWith(value: string | undefined): Promise<number> {
  vi.resetModules();
  vi.stubEnv(NAME, value);
  return (await import('./schemas')).filesystemThresholdCooldownMinutes;
}

describe('minimum time between automatic disk scans of a nearly full device (#15467)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('is one day when nothing is set', async () => {
    expect(await intervalWith(undefined)).toBe(24 * 60);
  });

  it('is one day when the value cannot be used', async () => {
    expect(await intervalWith('soon')).toBe(24 * 60);
    expect(await intervalWith('0')).toBe(24 * 60);
  });

  it('follows the setting', async () => {
    expect(await intervalWith('120')).toBe(120);
  });
});

// Compose passes an unset name as an empty string.
describe('empty disk scan settings mean the defaults (#15467)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['', ' '])('value %j', async (value) => {
    vi.resetModules();
    vi.stubEnv('FILESYSTEM_ANALYSIS_DISK_THRESHOLD', value);
    vi.stubEnv(NAME, value);
    vi.stubEnv('FILESYSTEM_ANALYSIS_AUTO_RESUME_MAX_RUNS', value);
    const schemas = await import('./schemas');
    expect(schemas.filesystemDiskThresholdPercent).toBe(85);
    expect(schemas.filesystemThresholdCooldownMinutes).toBe(1440);
    expect(schemas.filesystemAutoResumeMaxRuns).toBe(200);
  });
});
