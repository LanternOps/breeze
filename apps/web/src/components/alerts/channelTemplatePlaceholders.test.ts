import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANNEL_TEMPLATE_PLACEHOLDERS } from '@breeze/shared';

const names = (s: string) => [...s.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
const supported = new Set<string>(CHANNEL_TEMPLATE_PLACEHOLDERS);

const form = readFileSync(resolve(__dirname, 'NotificationChannelForm.tsx'), 'utf8');

describe('channel template placeholders advertised by the form', () => {
  it.each([
    'alertValueValueIsValueThresholdValue',
    'resolvedValueValueHasReturnedToNormal',
  ])('every locale example %s only uses dispatcher-supplied names', (key) => {
    const localesDir = resolve(__dirname, '../../locales');
    const locales = readdirSync(localesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(locales.length).toBeGreaterThanOrEqual(8);
    for (const loc of locales) {
      const json = JSON.parse(readFileSync(resolve(localesDir, loc, 'alerts.json'), 'utf8'));
      const text: string = json.notificationChannelForm[key];
      expect(text, `${loc}.${key}`).toBeTruthy();
      expect(names(text).filter((n) => !supported.has(n)), `${loc}.${key}`).toEqual([]);
    }
  });

  it('the shared list equals the keys the dispatcher passes to interpolateTemplate', () => {
    const src = readFileSync(
      resolve(__dirname, '../../../../api/src/services/notificationDispatcher.ts'),
      'utf8',
    );
    const start = src.indexOf('interpolateTemplate(channelTemplates.alert_triggered, {');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf('});', start));
    const keys = [...block.matchAll(/^\s{6}([A-Za-z]+):/gm)].map((m) => m[1]);
    expect([...keys].sort()).toEqual([...CHANNEL_TEMPLATE_PLACEHOLDERS].sort());
  });

  it('help list in the form only names dispatcher-supplied placeholders', () => {
    const listed = [...form.matchAll(/\{'\{\{([A-Za-z0-9_]+)\}\}'\}/g)]
      .map((m) => m[1])
      .filter((n) => n !== 'variable');
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((n) => !supported.has(n))).toEqual([]);
  });
});
