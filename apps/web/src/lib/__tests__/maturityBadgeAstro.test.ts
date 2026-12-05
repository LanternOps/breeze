import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Source-level checks on the Astro twin of MaturityBadge, used in `.astro`
// page headers. It resolves the label server-side, so it must use tServer and
// the same style constants as the React badge.
const WEB_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = readFileSync(join(WEB_SRC, 'components/shared/MaturityBadge.astro'), 'utf-8');

describe('MaturityBadge.astro', () => {
  it('resolves the Beta label through tServer', () => {
    expect(src).toMatch(/tServer\([^)]*'maturity\.beta'\)/);
    expect(src).toContain("from '../../lib/i18n/server'");
  });

  it('uses the shared badge style constants', () => {
    expect(src).toMatch(/from '\.\/maturityBadgeStyles'/);
  });

  it('emits the same testid as the React badge', () => {
    expect(src).toContain('data-testid={`maturity-badge-${feature}`}');
  });

  it('accepts beta keys only (a hidden key needs the runtime store)', () => {
    expect(src).toMatch(/feature:\s*BetaFeatureKey/);
    expect(src).not.toMatch(/feature:\s*FeatureKey/);
  });
});
