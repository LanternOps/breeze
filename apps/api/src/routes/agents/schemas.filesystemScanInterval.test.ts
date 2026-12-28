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
