import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #13444: the Add integration picker hides OpenDNS and Quad9 (the server
// cannot sync them yet), so the page copy must not offer them or a count.
const here = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(here, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

describe.each(locales)('%s DNS Security copy', (locale) => {
  const json = JSON.parse(readFileSync(join(here, locale, 'security.json'), 'utf8'));

  it('names no provider the picker hides', () => {
    expect(json.dnsSecurityDnsSecurityPage.description).not.toMatch(/OpenDNS|Quad9/);
  });

  it('states no provider count', () => {
    expect(json.dnsSecurityDnsSecurityIntegrationsTab.empty.description).not.toMatch(/\d/);
  });
});
