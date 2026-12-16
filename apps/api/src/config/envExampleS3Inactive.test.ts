import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// #12756: the root .env.example shipped live S3_* values pointing at
// localhost:9000. Object storage is not bundled, so a copied file made every
// software-package upload fail with a 502. The block must stay commented out.
const REPO_ROOT = resolve(__dirname, '../../../..');

describe.each(['.env.example', 'deploy/.env.example'])('%s object storage block', (file) => {
  const text = readFileSync(resolve(REPO_ROOT, file), 'utf8');

  it('does not ship active S3_* assignments', () => {
    const active = text
      .split(/\r?\n/)
      .filter((l) => /^\s*(?:export\s+)?(?:ARTIFACT_)?S3_[A-Z0-9_]*\s*[=:]/.test(l));
    expect(active).toEqual([]);
  });

  it('still documents the commented-out block', () => {
    expect(text).toMatch(/^#\s*S3_BUCKET=/m);
  });
});
