import { describe, expect, it } from 'vitest';
import type { Permission } from '@/stores/auth';
import { SITE_RECORD_TABS, TAB_PERMISSION, tabFromHash, visibleTabs } from './siteRecordTabs';

const ADMIN: Permission[] = [{ resource: '*', action: '*' } as Permission];
const grants = (...pairs: Array<[string, string]>): Permission[] =>
  pairs.map(([resource, action]) => ({ resource, action }) as Permission);

describe('siteRecordTabs', () => {
  it('declares overview, devices, policies, details in that order', () => {
    expect([...SITE_RECORD_TABS]).toEqual(['overview', 'devices', 'policies', 'details']);
  });

  it('every tab has a permission entry (an empty array means sites:read only)', () => {
    for (const tab of SITE_RECORD_TABS) expect(TAB_PERMISSION[tab]).toBeDefined();
    expect(TAB_PERMISSION.overview).toEqual([]);
    expect(TAB_PERMISSION.details).toEqual([]);
  });

  it('devices and policies need devices:read', () => {
    expect(TAB_PERMISSION.devices).toEqual([{ resource: 'devices', action: 'read' }]);
    expect(TAB_PERMISSION.policies).toEqual([{ resource: 'devices', action: 'read' }]);
    expect(visibleTabs(grants(['sites', 'read']))).toEqual(['overview', 'details']);
    expect(visibleTabs(grants(['sites', 'read'], ['devices', 'read']))).toEqual([...SITE_RECORD_TABS]);
  });

  it('gives a wildcard admin every tab in declaration order', () => {
    expect(visibleTabs(ADMIN)).toEqual([...SITE_RECORD_TABS]);
  });

  it('keeps gated tabs hidden while permissions are still loading', () => {
    expect(visibleTabs(undefined)).toEqual(['overview', 'details']);
  });

  it('tabFromHash reads the owning tab of a list hash', () => {
    expect(tabFromHash('#devices&devices.filters=x')).toBe('devices');
  });

  it('the old #details, #policies, #devices still select their tab', () => {
    expect(tabFromHash('#details')).toBe('details');
    expect(tabFromHash('#policies')).toBe('policies');
    expect(tabFromHash('devices')).toBe('devices');
  });

  it('an unknown hash is undefined', () => {
    expect(tabFromHash('')).toBeUndefined();
    expect(tabFromHash('#nope')).toBeUndefined();
    expect(tabFromHash('#&devices.page=2')).toBeUndefined();
  });
});
