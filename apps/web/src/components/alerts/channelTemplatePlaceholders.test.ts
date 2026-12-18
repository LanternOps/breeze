import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANNEL_TEMPLATE_PLACEHOLDERS } from '@breeze/shared';

const names = (s: string) => [...s.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
const supported = new Set<string>(CHANNEL_TEMPLATE_PLACEHOLDERS);

const alerts = JSON.parse(
  readFileSync(resolve(__dirname, '../../locales/en/alerts.json'), 'utf8'),
);
const form = readFileSync(resolve(__dirname, 'NotificationChannelForm.tsx'), 'utf8');

describe('channel template placeholders advertised by the form', () => {
  it.each([
    'alertValueValueIsValueThresholdValue',
    'resolvedValueValueHasReturnedToNormal',
  ])('en example %s only uses dispatcher-supplied names', (key) => {
    const text: string = alerts.notificationChannelForm[key];
    expect(text).toBeTruthy();
    expect(names(text).filter((n) => !supported.has(n))).toEqual([]);
  });

  it('help list in the form only names dispatcher-supplied placeholders', () => {
    const listed = [...form.matchAll(/\{'\{\{([A-Za-z0-9_]+)\}\}'\}/g)]
      .map((m) => m[1])
      .filter((n) => n !== 'variable');
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((n) => !supported.has(n))).toEqual([]);
  });
});
