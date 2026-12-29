import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The caller verification notice links to /security/incidents. Notices that
// were sent keep that address, so it leads to the Security Response page.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('/security/incidents', () => {
  it('leads to the incidents page, which exists', () => {
    const page = join(SRC, 'pages/security/incidents.astro');
    expect(existsSync(page)).toBe(true);
    expect(readFileSync(page, 'utf8')).toContain("return Astro.redirect('/incidents', 301);");
    expect(existsSync(join(SRC, 'pages/incidents/index.astro'))).toBe(true);
  });
});
