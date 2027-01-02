import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const PAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'pages', 'reports');

it('/reports/builder only leads to /reports/new', () => {
  const code = readFileSync(join(PAGES, 'builder.astro'), 'utf8').split('\n').filter((line) => !line.startsWith('//')).join('\n').trim();
  expect(code).toBe("---\nreturn Astro.redirect('/reports/new', 301);\n---");
  // Never a circle.
  expect(readFileSync(join(PAGES, 'new.astro'), 'utf8')).not.toContain('Astro.redirect');
});
