import { describe, expect, it } from 'vitest';
import { protectedResourcesNarrowed, scriptLaneEnableGrantResource, scriptLaneWidening } from './scriptLaneGrant';

const EMPTY = { services: [], paths: [], registryKeys: [], deviceTags: [] };

describe('protectedResourcesNarrowed', () => {
  it('counts removing one entry while others remain', () => {
    expect(protectedResourcesNarrowed(
      { ...EMPTY, services: ['spooler', 'wuauserv'] },
      { ...EMPTY, services: ['wuauserv'] },
    )).toBe(true);
  });

  it('counts emptying the set', () => {
    expect(protectedResourcesNarrowed({ ...EMPTY, deviceTags: ['dc'] }, EMPTY)).toBe(true);
  });

  it('counts editing an entry as removing it', () => {
    expect(protectedResourcesNarrowed({ ...EMPTY, paths: ['C:\\Keep'] }, { ...EMPTY, paths: ['C:\\Kept'] })).toBe(true);
  });

  it('does not count adding or reordering entries', () => {
    expect(protectedResourcesNarrowed(
      { ...EMPTY, registryKeys: ['HKLM\\A', 'HKLM\\B'] },
      { ...EMPTY, registryKeys: ['HKLM\\B', 'HKLM\\A', 'HKLM\\C'], services: ['spooler'] },
    )).toBe(false);
  });

  it('treats a null or partial stored value as the entries it carries', () => {
    expect(protectedResourcesNarrowed(null, EMPTY)).toBe(false);
    expect(protectedResourcesNarrowed({ services: ['spooler'] }, EMPTY)).toBe(true);
    expect(protectedResourcesNarrowed({ services: ['spooler'] }, { services: ['spooler'] })).toBe(false);
  });
});

describe('scriptLaneWidening protected-resources rule', () => {
  const saved = {
    proposingEnabled: true,
    maxUnattendedRiskTier: 'low',
    unattendedAllowedClasses: ['services'],
    maxUnattendedPerHour: 5,
    protectedResources: { ...EMPTY, services: ['spooler', 'wuauserv'] },
  };
  const body = { ...saved, maxUnattendedRiskTier: 'low' as const };

  it('returns a delta when a save drops all but one protected entry', () => {
    expect(scriptLaneWidening(saved, { ...body, protectedResources: { ...EMPTY, services: ['wuauserv'] } }))
      .toEqual({
        maxUnattendedRiskTier: 'low',
        unattendedAllowedClasses: ['services'],
        maxUnattendedPerHour: 5,
        protectedResourcesEmptied: false,
        protectedResources: { ...EMPTY, services: ['wuauserv'] },
        proposingEnabled: true,
      });
  });

  it('returns null when a save only adds protected entries', () => {
    expect(scriptLaneWidening(saved, { ...body, protectedResources: { ...EMPTY, services: ['spooler', 'wuauserv', 'bits'] } })).toBeNull();
  });

  it('the enable resource carries the protected resources the save arms', () => {
    expect(scriptLaneEnableGrantResource('org-1', body).widening.protectedResources)
      .toEqual({ ...EMPTY, services: ['spooler', 'wuauserv'] });
  });
});
