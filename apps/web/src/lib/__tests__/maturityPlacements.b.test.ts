import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Source-reference assertions for Beta placements with no render harness: the
// two `.astro` headers and the ticket AI draft card. They prove the placement
// exists, not that it renders.
const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

describe('Beta label placements without a render harness', () => {
  it('ticket AI draft card header carries ai_helpdesk', () => {
    const source = read('components/tickets/TicketComposerZone.tsx');
    const start = source.indexOf('{aiDrafts.map(');
    const end = source.indexOf('<textarea', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).toContain('<MaturityBadge feature="ai_helpdesk"');
  });

  it.each([
    ['pages/settings/connected-apps.astro', 'mcp_oauth'],
    ['pages/alerts/correlations.astro', 'alert_correlations'],
  ])('%s h1 carries %s through the Astro badge', (path, key) => {
    const source = read(path);
    expect(source).toMatch(/import MaturityBadge from '[./]+components\/shared\/MaturityBadge\.astro';/);
    const heading = source.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? '';
    expect(heading).toContain(`<MaturityBadge feature="${key}"`);
  });
});
