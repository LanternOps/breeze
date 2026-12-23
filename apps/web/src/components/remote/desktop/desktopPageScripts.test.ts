import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(import.meta.dirname, '../../../pages/remote/desktop/[deviceId].astro'), 'utf8');

/** The page can control a device, so it loads its own island and nothing else (spec §5.6). */
describe('/remote/desktop/[deviceId] loads only what it needs', () => {
  it('imports exactly the layout, the sign-in overlay, the toast host and the island', () => {
    const names = [...source.matchAll(/^import (?:\{ )?(\w+)(?: \})? from/gm)].map(([, name]) => name).sort();
    expect(names).toEqual(['AuthOverlay', 'BrowserDesktopPage', 'Layout', 'ToastContainer', 'tServer']);
    expect(source.match(/\bimport\b/g)).toHaveLength(names.length);
  });

  it('has no script of its own and three islands', () => {
    expect(source).not.toMatch(/<script/);
    expect(source).not.toContain('DashboardLayout');
    expect(source.match(/client:/g)).toHaveLength(3);
    expect(source).toMatch(/<BrowserDesktopPage[^>]*client:only="react"/);
  });
});
