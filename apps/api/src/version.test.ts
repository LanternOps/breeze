import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('BUILD_STAMP', () => {
  const saved = process.env.BUILD_STAMP;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.BUILD_STAMP;
    else process.env.BUILD_STAMP = saved;
  });

  it('uses a well-formed BUILD_STAMP', async () => {
    process.env.BUILD_STAMP = 'DT-202612291944-9087cf3a47';
    const { BUILD_STAMP } = await import('./version');
    expect(BUILD_STAMP).toBe('DT-202612291944-9087cf3a47');
  });

  it('returns an empty BUILD_STAMP when unset or malformed', async () => {
    delete process.env.BUILD_STAMP;
    const { BUILD_STAMP: unset } = await import('./version');
    expect(unset).toBe('');
    process.env.BUILD_STAMP = '202612291944-9087cf3a47';
    const { BUILD_STAMP: malformed } = await import('./version');
    expect(malformed).toBe('');
  });
});
