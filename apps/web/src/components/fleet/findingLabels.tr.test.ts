import { describe, expect, it } from 'vitest';
import tr from '@/locales/tr-TR/common.json';

describe('the Turkish words of the findings list', () => {
  it('names the organization as the switcher does', () => {
    expect(tr.layout.org.organizations).toBe('Kuruluşlar');
    expect(tr.fleetFindingFilters.organization).toBe('Kuruluş');
    expect(JSON.stringify(tr.fleetFindingFilters)).not.toMatch(/organizasyon/i);
  });

  it('shows open as a state, not as the verb "to open"', () => {
    expect(tr.longTail.fleet.FindingsFeed.statuses.open).toBe('Açık');
  });
});
