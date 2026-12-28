import { describe, it, expect } from 'vitest';
import { hasSlaTarget, slaScopeChanged, summarizeSlaCompliance, SLA_EMPTY_SCOPE_MESSAGE } from './backupSlaSummary';

const DEV = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const NOW = new Date('2026-12-08T00:00:00Z');
const GRP = '77777777-7777-4777-8777-777777777777';

describe('slaScopeChanged (#13573)', () => {
  const before = { targetDevices: [DEV], targetGroups: [GRP] };
  it('same targets, in any order or repeated, are not a change', () => {
    expect(slaScopeChanged(before, [DEV], [GRP])).toBe(false);
    expect(slaScopeChanged({ targetDevices: [DEV, GRP], targetGroups: [] }, [GRP, DEV, DEV], [])).toBe(false);
  });
  it('an added, removed or swapped target is a change', () => {
    expect(slaScopeChanged(before, [DEV, GRP], [GRP])).toBe(true);
    expect(slaScopeChanged(before, [DEV], [])).toBe(true);
    expect(slaScopeChanged(before, [], [GRP, DEV])).toBe(true);
  });
  it('a missing or null list equals an empty one', () => {
    expect(slaScopeChanged({ targetDevices: [DEV], targetGroups: null }, [DEV], [])).toBe(false);
  });
});

describe('hasSlaTarget', () => {
  it('is false for empty, null and non-array scopes', () => {
    expect(hasSlaTarget([], [])).toBe(false);
    expect(hasSlaTarget(null, undefined)).toBe(false);
    expect(hasSlaTarget('x', {})).toBe(false);
  });
  it('is true when either a device or a group is named', () => {
    expect(hasSlaTarget([DEV], [])).toBe(true);
    expect(hasSlaTarget([], [GRP])).toBe(true);
  });
  it('has a stable user-facing refusal message', () => {
    expect(SLA_EMPTY_SCOPE_MESSAGE).toMatch(/at least one device or device group/i);
  });
});

describe('summarizeSlaCompliance', () => {
  it('returns null compliance for zero configs', () => {
    expect(summarizeSlaCompliance([], [])).toEqual({
      activeConfigs: 0, measuredConfigs: 0, unscopedConfigs: 0, unevaluatedConfigs: 0, compliantConfigs: 0, compliancePercent: null,
    });
  });
  it('returns null compliance when every config targets nothing, and reports them', () => {
    const r = summarizeSlaCompliance(
      [{ id: 'a', targetDevices: [], targetGroups: [] }, { id: 'b', targetDevices: null, targetGroups: null }],
      [],
    );
    expect(r).toMatchObject({ activeConfigs: 2, measuredConfigs: 0, unscopedConfigs: 2, compliantConfigs: 0, compliancePercent: null });
  });
  it('measures only targeted configs: 1 of 2 breached = 50%, unscoped config ignored', () => {
    const r = summarizeSlaCompliance(
      [
        { id: 'ok', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW },
        { id: 'bad', targetDevices: [], targetGroups: [GRP], lastEvaluatedAt: NOW },
        { id: 'empty', targetDevices: [], targetGroups: [] },
      ],
      ['bad'],
    );
    expect(r).toEqual({ activeConfigs: 3, measuredConfigs: 2, unscopedConfigs: 1, unevaluatedConfigs: 0, compliantConfigs: 1, compliancePercent: 50 });
  });
  it('does not let a breach on an unscoped config reduce the measured percentage', () => {
    const r = summarizeSlaCompliance(
      [{ id: 'ok', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW }, { id: 'empty', targetDevices: [], targetGroups: [] }],
      ['empty'],
    );
    expect(r.compliancePercent).toBe(100);
    expect(r.compliantConfigs).toBe(1);
  });

  it('a scoped config that was never evaluated is not measured: null, not 100', () => {
    const r = summarizeSlaCompliance([{ id: 'new', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: null }], []);
    expect(r).toEqual({ activeConfigs: 1, measuredConfigs: 0, unscopedConfigs: 0, unevaluatedConfigs: 1, compliantConfigs: 0, compliancePercent: null });
    expect(summarizeSlaCompliance([{ id: 'new', targetDevices: [DEV], targetGroups: [] }], []).compliancePercent).toBeNull();
  });
  it('an evaluated config with no breach is 100', () => {
    const r = summarizeSlaCompliance([{ id: 'ok', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW }], []);
    expect(r).toMatchObject({ measuredConfigs: 1, compliantConfigs: 1, compliancePercent: 100 });
  });
  it('an evaluated config with a breach is below 100', () => {
    const r = summarizeSlaCompliance([{ id: 'bad', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW }], ['bad']);
    expect(r.compliancePercent).toBe(0);
  });
  it('fleet aggregate ignores a never-evaluated config instead of counting it compliant', () => {
    const r = summarizeSlaCompliance(
      [
        { id: 'ok', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW },
        { id: 'bad', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: NOW },
        { id: 'new', targetDevices: [DEV], targetGroups: [], lastEvaluatedAt: null },
      ],
      ['bad'],
    );
    expect(r).toMatchObject({ measuredConfigs: 2, unevaluatedConfigs: 1, compliantConfigs: 1, compliancePercent: 50 });
  });
});
