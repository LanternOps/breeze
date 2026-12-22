import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANNEL_TEMPLATE_PLACEHOLDERS } from '@breeze/shared';

describe('channel template placeholders', () => {
  it('the shared list equals the keys the dispatcher passes to interpolateTemplate', () => {
    const src = readFileSync(resolve(__dirname, 'notificationDispatcher.ts'), 'utf8');
    const start = src.indexOf('interpolateTemplate(channelTemplates.alert_triggered, {');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf('});', start));
    const keys = [...block.matchAll(/^\s{6}([A-Za-z]+):/gm)].map((m) => m[1]);
    expect([...keys].sort()).toEqual([...CHANNEL_TEMPLATE_PLACEHOLDERS].sort());
  });
});
