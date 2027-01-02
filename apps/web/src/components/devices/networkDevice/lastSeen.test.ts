import { describe, expect, it } from 'vitest';
import { latestSighting } from './lastSeen';
import type { Reachability } from './types';

const OLD = '2026-12-01T00:00:00.000Z';
const NEW = '2026-12-20T00:00:00.000Z';
const reach = (over: Partial<Reachability>): Reachability =>
  ({ state: 'unverified', source: null, observedAt: null, lastKnown: null, detail: {}, ...over });

describe('latestSighting', () => {
  it('is the time of the last scan when nothing else saw the device', () => {
    expect(latestSighting(OLD, null)).toBe(OLD);
    expect(latestSighting(undefined, null)).toBeNull();
  });
  it('is a newer answer to a check or a poll', () => {
    expect(latestSighting(OLD, reach({ state: 'responding', observedAt: NEW }))).toBe(NEW);
    expect(latestSighting(undefined, reach({ lastKnown: { state: 'responding', source: 'snmp', observedAt: NEW } }))).toBe(NEW);
    expect(latestSighting(NEW, reach({ state: 'responding', observedAt: OLD }))).toBe(NEW);
  });
  it('is never a check without an answer', () => {
    expect(latestSighting(OLD, reach({ state: 'not_responding', observedAt: NEW }))).toBe(OLD);
    expect(latestSighting(OLD, reach({ lastKnown: { state: 'not_responding', source: 'snmp', observedAt: NEW } }))).toBe(OLD);
  });
});
