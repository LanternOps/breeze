import { createInstance } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import tickets from '../../locales/en/tickets.json';
import { ticketSourceLabel } from './ticketSourceLabel';

describe('ticketSourceLabel', () => {
  const i18n = createInstance();

  beforeAll(async () => {
    await i18n.init({ lng: 'en', resources: { en: { tickets } } });
  });

  it.each([
    ['assist', 'Breeze Assist'],
    ['portal', 'Portal'],
    ['email', 'Email'],
    ['alert', 'Alert'],
    ['manual', 'Manual'],
    ['api', 'API'],
    ['ai', 'AI'],
  ])('labels the %s source', (source, label) => {
    expect(ticketSourceLabel(source, i18n.t)).toBe(label);
  });

  it('shows a future source as received', () => {
    expect(ticketSourceLabel('future.source', i18n.t)).toBe('future.source');
  });
});
