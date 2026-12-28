import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '@breeze/shared';

// The BitLocker restart refusals (#12321, #13203) ride a machine `code`, and
// runAction shows `errors:<CODE>` instead of the server prose when the key
// exists. Each code is registered in ERROR_CODES and translated in every
// shipped locale (not left as English outside `en`).
//
// AGENT_UPGRADE_REQUIRED is deliberately not here: its server message names
// the minimum agent version, which a fixed translation would drop, and other
// features send the same code.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

const BITLOCKER_CODES = [
  'BITLOCKER_SUSPEND_DELAY',
  'BITLOCKER_SUSPEND_NOT_ALLOWED',
  'BITLOCKER_CHOICE_NOT_APPLICABLE',
  'BITLOCKER_CHOICE_MISPLACED',
  'BITLOCKER_CHOICE_NOT_ACCEPTED',
] as const;

function errors(locale: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, locale, 'errors.json'), 'utf8'));
}

describe('BitLocker refusal codes', () => {
  it('are registered in ERROR_CODES', () => {
    for (const code of BITLOCKER_CODES) {
      expect((ERROR_CODES as Record<string, string>)[code], code).toBe(code);
    }
  });

  it('ships in every locale folder', () => {
    expect(locales.length).toBeGreaterThanOrEqual(8);
  });

  it.each(locales)('%s translates every BitLocker refusal code', (locale) => {
    const own = errors(locale);
    const en = errors('en');
    for (const code of BITLOCKER_CODES) {
      expect(typeof own[code], `${locale}: ${code}`).toBe('string');
      expect((own[code] as string).trim().length, `${locale}: ${code}`).toBeGreaterThan(0);
      if (locale !== 'en') expect(own[code], `${locale}: ${code} is still English`).not.toBe(en[code]);
    }
  });
});
