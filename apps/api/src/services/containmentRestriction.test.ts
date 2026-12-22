import { describe, expect, it } from 'vitest';
import { CONTAINMENT_POLICY_DEFAULTS, type ContainmentInlineSettings } from '@breeze/shared';
import { containmentRestrictionFallback, stricterContainmentSettings } from './containmentRestriction';

const BASE: ContainmentInlineSettings = {
  ...CONTAINMENT_POLICY_DEFAULTS,
  extraAllow: [
    { host: 'Updates.example.test', proto: 'tcp', ports: [443, 80], label: 'Updates' },
    { cidr: '10.20.0.0/16', proto: 'udp', ports: [53], label: 'DNS' },
    { host: 'backup.example.test', proto: 'udp+tcp', ports: [9000, 9001], label: 'Backup' },
  ],
  defaultTtlHours: 48,
  deadManMinutes: 60,
  remoteRelay: true,
  requireSignedReleaseToken: false,
};

describe('stricterContainmentSettings', () => {
  it('keeps only the permits both sides allow, port by port, with the base label', () => {
    const merged = stricterContainmentSettings(BASE, {
      ...BASE,
      extraAllow: [{ host: 'updates.example.test', proto: 'tcp', ports: [443, 8443], label: 'Other label' }],
    });
    expect(merged.extraAllow).toEqual([{ host: 'Updates.example.test', proto: 'tcp', ports: [443], label: 'Updates' }]);
  });

  it('never adds a permit the base does not have', () => {
    const merged = stricterContainmentSettings({ ...BASE, extraAllow: [] }, BASE);
    expect(merged.extraAllow).toEqual([]);
  });

  it('lets a udp+tcp permit cover a tcp or udp permit, and keeps a udp+tcp permit only on ports allowed for both', () => {
    const merged = stricterContainmentSettings(BASE, {
      ...BASE,
      extraAllow: [
        { host: 'updates.example.test', proto: 'udp+tcp', ports: [80], label: 'x' },
        { host: 'backup.example.test', proto: 'tcp', ports: [9000, 9001], label: 'x' },
        { host: 'backup.example.test', proto: 'udp', ports: [9001], label: 'x' },
      ],
    });
    expect(merged.extraAllow).toEqual([
      { host: 'Updates.example.test', proto: 'tcp', ports: [80], label: 'Updates' },
      { host: 'backup.example.test', proto: 'udp+tcp', ports: [9001], label: 'Backup' },
    ]);
  });

  it('matches a network only by the same CIDR, never by a broader or narrower one', () => {
    const merged = stricterContainmentSettings(BASE, {
      ...BASE,
      extraAllow: [{ cidr: '10.20.0.0/8', proto: 'udp', ports: [53], label: 'x' }],
    });
    expect(merged.extraAllow.some((entry) => 'cidr' in entry)).toBe(false);
  });

  it('requires a signed release token when either side does, and keeps the relay only when both allow it', () => {
    expect(stricterContainmentSettings(BASE, { ...BASE, requireSignedReleaseToken: true }).requireSignedReleaseToken).toBe(true);
    expect(stricterContainmentSettings({ ...BASE, requireSignedReleaseToken: true }, BASE).requireSignedReleaseToken).toBe(true);
    expect(stricterContainmentSettings(BASE, { ...BASE, remoteRelay: false }).remoteRelay).toBe(false);
    expect(stricterContainmentSettings({ ...BASE, remoteRelay: false }, BASE).remoteRelay).toBe(false);
  });

  it('turns the dead-man window off when either side turns it off, otherwise keeps the longer window', () => {
    expect(stricterContainmentSettings(BASE, { ...BASE, deadManMinutes: 0 }).deadManMinutes).toBe(0);
    expect(stricterContainmentSettings({ ...BASE, deadManMinutes: 0 }, { ...BASE, deadManMinutes: 15 }).deadManMinutes).toBe(0);
    expect(stricterContainmentSettings(BASE, { ...BASE, deadManMinutes: 240 }).deadManMinutes).toBe(240);
    expect(stricterContainmentSettings({ ...BASE, deadManMinutes: 240 }, { ...BASE, deadManMinutes: 15 }).deadManMinutes).toBe(240);
  });

  it('leaves the default isolation length as the base resolved it (no path reads it from the policy)', () => {
    expect(stricterContainmentSettings(BASE, { ...BASE, defaultTtlHours: 720 }).defaultTtlHours).toBe(48);
    expect(stricterContainmentSettings(BASE, { ...BASE, defaultTtlHours: 1 }).defaultTtlHours).toBe(48);
  });
});

describe('containmentRestrictionFallback', () => {
  it('stands for no extra permits, no relay, a required release token and no dead-man window', () => {
    expect(containmentRestrictionFallback(BASE)).toEqual({
      ...BASE,
      extraAllow: [],
      remoteRelay: false,
      requireSignedReleaseToken: true,
      deadManMinutes: 0,
    });
    const merged = stricterContainmentSettings(BASE, containmentRestrictionFallback(BASE));
    expect(merged.extraAllow).toEqual([]);
    expect(merged.deadManMinutes).toBe(0);
    expect(merged.defaultTtlHours).toBe(48);
  });
});
