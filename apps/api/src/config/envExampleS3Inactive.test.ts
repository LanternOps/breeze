import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// #12756: the root .env.example shipped live S3_* values pointing at
// localhost:9000. Object storage is not bundled, so a copied file made every
// software-package upload fail with a 502. The block must stay commented out.
const REPO_ROOT = resolve(__dirname, '../../../..');

describe.each(['.env.example', 'deploy/.env.example'])('%s object storage block', (file) => {
  it('does not ship active S3_* assignments', () => {
    const active = readFileSync(resolve(REPO_ROOT, file), 'utf8')
      .split('\n')
      .filter((l) => /^S3_[A-Z_]+=/.test(l));
    expect(active).toEqual([]);
  });
});
