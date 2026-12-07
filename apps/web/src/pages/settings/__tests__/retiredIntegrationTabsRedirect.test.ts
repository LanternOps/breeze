import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

it.each([
  ['communication', '/alerts/channels'],
  ['monitoring', '/integrations'],
])('settings/integrations/%s.astro redirects to %s', (page, target) => {
  const src = readFileSync(resolve(__dirname, `../integrations/${page}.astro`), 'utf-8');
  expect(src).toContain(`Astro.redirect('${target}', 301)`);
});
