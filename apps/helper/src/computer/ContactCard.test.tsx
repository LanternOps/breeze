// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import supportFixture from '../../../../packages/shared/src/fixtures/prompt-host/v2/branding_sync.support.json';
import { CATALOG_LOCALES } from '../i18n';
import { setUiContext } from '../i18n/uiContext';
import { supportFromWire, type SupportContact } from '../prompt/identity';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { CONTACT_CACHE_KEY, ContactCard, formatSupportHours } from './ContactCard';

const SUPPORT = supportFromWire(supportFixture.support)!;

const identity = (support: SupportContact | null = SUPPORT): ShellIdentity => ({
  identity: { partnerName: 'Example IT Services', primaryColor: null, logo: null, support },
  logoUrl: null,
  locale: 'en',
});

function wrap(node: ReactNode, value: ShellIdentity) {
  return <ShellIdentityContext.Provider value={value}>{node}</ShellIdentityContext.Provider>;
}

// Wednesday 2026-12-02, 10:00 in Chicago.
const WEDNESDAY = new Date('2026-12-02T16:00:00Z');
// Saturday 2026-12-05.
const SATURDAY = new Date('2026-12-05T16:00:00Z');

beforeEach(() => {
  localStorage.clear();
  act(() => setUiContext({ locale: 'en' }));
});
afterEach(() => act(() => setUiContext(null)));

describe('ContactCard', () => {
  it('the contact card shows name, phone, email and hours from the identity', () => {
    render(wrap(<ContactCard now={WEDNESDAY} />, identity()));
    const card = screen.getByTestId('contact-card');
    expect(card).toHaveTextContent('Your IT team');
    expect(card).toHaveTextContent('Example IT Services');
    expect(card).toHaveTextContent('+1 555 0100');
    expect(card).toHaveTextContent('help@example.test');
    expect(card).toHaveTextContent('Today: 8:00 AM – 5:00 PM');
    expect(card).toHaveTextContent('Fri');
    expect(card).toHaveTextContent('Times shown in America/Chicago');
    // Plain text only: nothing in the card opens another app or a page.
    expect(card.querySelector('a')).toBeNull();
  });

  it('is hidden when the identity has no support block', () => {
    const { container } = render(wrap(<ContactCard now={WEDNESDAY} />, identity(null)));
    expect(container).toBeEmptyDOMElement();
    const none = render(wrap(<ContactCard now={WEDNESDAY} />, { identity: null, logoUrl: null, locale: null }));
    expect(none.container).toBeEmptyDOMElement();
  });

  it('says Closed today when today has no hours', () => {
    render(wrap(<ContactCard now={SATURDAY} />, identity()));
    expect(screen.getByTestId('contact-card')).toHaveTextContent('Closed today');
  });

  it('shows the contact without hours when the partner has no calendar', () => {
    render(wrap(<ContactCard now={WEDNESDAY} />, identity({ ...SUPPORT, hours: null })));
    const card = screen.getByTestId('contact-card');
    expect(card).toHaveTextContent('+1 555 0100');
    expect(card).not.toHaveTextContent('Today');
    expect(card).not.toHaveTextContent('Closed today');
  });

  it('keeps the last-known contact for when the identity is gone (no connection)', () => {
    const { unmount } = render(wrap(<ContactCard now={WEDNESDAY} />, identity()));
    unmount();
    expect(JSON.parse(localStorage.getItem(CONTACT_CACHE_KEY) ?? 'null')).toMatchObject({
      partnerName: 'Example IT Services',
      support: { phone: '+1 555 0100' },
    });
    render(wrap(<ContactCard now={WEDNESDAY} />, { identity: null, logoUrl: null, locale: null }));
    expect(screen.getByTestId('contact-card')).toHaveTextContent('+1 555 0100');
  });

  it('a cleared sync forgets the last-known contact', () => {
    localStorage.setItem(CONTACT_CACHE_KEY, JSON.stringify({ partnerName: 'Old MSP', support: SUPPORT }));
    // The agent synced that it has no identity for this device (re-enrolment,
    // another partner): the previous partner's phone is never shown.
    const { container } = render(
      wrap(<ContactCard now={WEDNESDAY} />, { identity: null, logoUrl: null, locale: 'en', cleared: true }),
    );
    expect(container).toBeEmptyDOMElement();
    expect(localStorage.getItem(CONTACT_CACHE_KEY)).toBeNull();
  });

  it('forgets the last-known contact when the partner removes it', () => {
    localStorage.setItem(CONTACT_CACHE_KEY, JSON.stringify({ partnerName: 'Old', support: SUPPORT }));
    const { container } = render(wrap(<ContactCard now={WEDNESDAY} />, identity(null)));
    expect(container).toBeEmptyDOMElement();
    expect(localStorage.getItem(CONTACT_CACHE_KEY)).toBeNull();
  });

  it('ignores a tampered last-known contact', () => {
    localStorage.setItem(CONTACT_CACHE_KEY, JSON.stringify({ partnerName: 'X', support: { phone: 'a‮b' } }));
    const { container } = render(wrap(<ContactCard now={WEDNESDAY} />, { identity: null, logoUrl: null, locale: null }));
    expect(container).toBeEmptyDOMElement();
  });
});

describe('formatSupportHours', () => {
  it('groups windows by day in the device locale and finds today in the partner timezone', () => {
    const hours = {
      timezone: 'America/Chicago',
      days: [
        { day: 1, open: '08:00', close: '12:00' },
        { day: 1, open: '13:00', close: '17:00' },
        { day: 3, open: '08:00', close: '24:00' },
      ],
    };
    const out = formatSupportHours(hours, 'en', WEDNESDAY);
    expect(out.lines).toEqual(['Mon 8:00 AM – 12:00 PM, 1:00 PM – 5:00 PM', 'Wed 8:00 AM – midnight']);
    expect(out.today).toBe('8:00 AM – midnight');
    // German weekday and 24-hour times (the exact abbreviation follows the ICU data).
    const de = formatSupportHours(hours, 'de-DE', WEDNESDAY);
    expect(de.lines[0]).toMatch(/^Mo\.? 0?8:00 – 12:00, 13:00 – 17:00$/);
  });

  it('Today uses the partner\'s time zone, not UTC or the device clock', () => {
    // 2026-12-03T03:00Z: Wednesday 21:00 in Chicago, Thursday 03:00 UTC,
    // Thursday 12:00 in Tokyo. The device zone is the same for both calls,
    // so only the partner's zone can make the answers differ.
    const instant = new Date('2026-12-03T03:00:00Z');
    const days = [
      { day: 3, open: '08:00', close: '22:00' },
      { day: 4, open: '09:00', close: '17:00' },
    ];
    expect(formatSupportHours({ timezone: 'America/Chicago', days }, 'en', instant).today).toBe('8:00 AM – 10:00 PM');
    expect(formatSupportHours({ timezone: 'Asia/Tokyo', days }, 'en', instant).today).toBe('9:00 AM – 5:00 PM');
  });

  it.each(CATALOG_LOCALES)('a 24:00 close reads as the end of the day in %s', (locale) => {
    const hours = { timezone: 'America/Chicago', days: [{ day: 3, open: '08:00', close: '24:00' }] };
    const out = formatSupportHours(hours, locale, WEDNESDAY);
    const close = out.today!.split(' – ')[1]!;
    // Never the start-of-day form ("12:00 AM", "00:00", "0:00").
    expect(close).not.toMatch(/^(12:00|0?0:00)/);
    expect(close).not.toMatch(/AM|a\.\s?m\./i);
    expect(out.lines[0]).toContain(close);
  });

  it('hides Today for an unknown time zone', () => {
    const out = formatSupportHours({ timezone: 'Not/AZone', days: [] }, 'en', WEDNESDAY);
    expect(out.today).toBeNull();
    expect(out.lines).toEqual([]);
  });
});
