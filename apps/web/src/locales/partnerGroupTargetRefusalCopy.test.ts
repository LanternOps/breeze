import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// #13184: `errors:PARTNER_GROUP_TARGET_UNSUPPORTED` is shown on every target
// surface that refuses a partner-wide device group. Partner-wide automations
// and fleet-scope script runs accept those groups now, so copy that says
// configuration policies are the only thing that can target them is false.
// This pins that no shipped locale names the accepting surfaces.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

// "configuration policy" in each shipped language (de, es, fr, it, pt, tr).
const CONFIGURATION_POLICY_WORDS = [
  'configuration polic', 'konfigurationsrichtlinie', 'políticas de configuración', 'politiques de configuration',
  'criteri di configurazione', 'políticas de configuração', 'yapılandırma ilke',
];

describe('errors:PARTNER_GROUP_TARGET_UNSUPPORTED copy (#13184)', () => {
  it('ships in every locale folder', () => {
    expect(locales.length).toBeGreaterThanOrEqual(8);
  });

  it('en copy is the sentence the API answers with', () => {
    const en = JSON.parse(readFileSync(join(dir, 'en', 'errors.json'), 'utf8')) as Record<string, string>;
    expect(en.PARTNER_GROUP_TARGET_UNSUPPORTED).toBe('Partner-wide device groups cannot be used as a target here');
  });

  it.each(locales)('%s does not say configuration policies are the only target', (locale) => {
    const errors = JSON.parse(readFileSync(join(dir, locale, 'errors.json'), 'utf8')) as Record<string, string>;
    const copy = errors.PARTNER_GROUP_TARGET_UNSUPPORTED;
    expect(typeof copy).toBe('string');
    expect(copy.length).toBeGreaterThan(0);
    const lower = copy.toLocaleLowerCase();
    for (const word of CONFIGURATION_POLICY_WORDS) expect(lower, `${locale}: "${copy}"`).not.toContain(word);
  });
});
