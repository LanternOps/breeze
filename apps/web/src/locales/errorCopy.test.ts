import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// `errors:MFA_REQUIRED` is shown wherever an action needs a session with a second
// factor. It says what to do next, not only what is missing.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

describe('errors:MFA_REQUIRED copy', () => {
  it.each(locales)('%s says what is missing and then what to do', (locale) => {
    const text = (JSON.parse(readFileSync(join(dir, locale, 'errors.json'), 'utf8')) as Record<string, string>).MFA_REQUIRED;
    expect(text).toMatch(/^[^.]+\. [^.]+\.$/);
  });

  it('in English', () => {
    const en = JSON.parse(readFileSync(join(dir, 'en', 'errors.json'), 'utf8')) as Record<string, string>;
    expect(en.MFA_REQUIRED).toBe('Multi-factor authentication is required. Sign out and sign in again with your second factor.');
  });
});

describe('errors:RUN_AS_REQUIRES_SCRIPTS_WRITE copy', () => {
  it.each(locales)('%s says the same as the hint beside the control', (locale) => {
    const read = (file: string) => JSON.parse(readFileSync(join(dir, locale, file), 'utf8'));
    const { needsScriptWrite } = (read('common.json') as { runContext: { needsScriptWrite: string } }).runContext;
    expect((read('errors.json') as Record<string, string>).RUN_AS_REQUIRES_SCRIPTS_WRITE).toBe(needsScriptWrite);
  });
});
