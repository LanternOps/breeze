import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../..');
const files = (dir: string): string[] =>
  readdirSync(join(SRC, dir), { withFileTypes: true, recursive: true })
    .filter((f) => f.isFile() && /\.(tsx|astro)$/.test(f.name) && !f.name.includes('.test.'))
    .map((f) => relative(SRC, join(f.parentPath, f.name)));

describe('settings pages', () => {
  it('draw their title with the shared PageHeader, never with a heading of their own', () => {
    const all = [...files('pages/settings'), ...files('components/settings')];
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((f) => /<h1\b/.test(readFileSync(join(SRC, f), 'utf8')))).toEqual([]);
  });
});
