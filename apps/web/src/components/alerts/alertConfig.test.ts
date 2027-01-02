import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import { formatRelativeTime, severityConfig, statusConfig } from './alertConfig';
import { expectReadable, PANE_BASES, QUEUE_BASES } from '../../testUtils/themeContrast';

describe('the status marks can be read', () => {
  it.each(Object.entries(statusConfig))('%s, in both themes and in a hovered or selected row', (status, { color }) => {
    expectReadable(status, color, [], [...new Set([...PANE_BASES, ...QUEUE_BASES])]);
  });
});

describe('the severity chips can be read', () => {
  it.each(Object.entries(severityConfig))('%s, in both themes and in a hovered or selected row', (severity, { bg, border, color }) => {
    expectReadable(severity, `${bg} ${border} ${color}`, [], [...new Set([...PANE_BASES, ...QUEUE_BASES])]);
  });
});

describe('formatRelativeTime', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T12:00:00.000Z'));
    await i18n.changeLanguage('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await i18n.changeLanguage('en');
  });

  it('localizes compact alert ages in Brazilian Portuguese', async () => {
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');

    expect(formatRelativeTime('2026-07-11T11:55:00.000Z')).toBe('há 5 min');
    expect(formatRelativeTime('2026-07-11T10:00:00.000Z')).toBe('há 2 h');
    expect(formatRelativeTime('2026-07-09T12:00:00.000Z')).toBe('há 2 d');
  });
});
