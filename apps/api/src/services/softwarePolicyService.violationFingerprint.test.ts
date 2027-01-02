import { describe, expect, it } from 'vitest';
import { sameFindings, withStableViolationTimestamps } from './softwarePolicyService';
import type { SoftwarePolicyViolation } from '../db/schema';

/**
 * Contract D9 guard (feature #5505). W01 adds `catalogId` to the `rule` object
 * of an emitted `missing` violation. violationFingerprint keys on
 * type + rule.name + rule.minVersion + rule.maxVersion and NOTHING else, so
 * that addition must not change which stored violation a fresh one matches.
 *
 * Why this matters beyond tidiness: the install grace clock
 * (readEarliestViolationDetection(v, 'missing')) reads detectedAt off the
 * STABILISED violation. If catalogId ever joined the fingerprint, editing a
 * policy rule's catalogId would reset every device's install grace window and
 * restart the attempt budget — re-arming exactly the reinstall loop the
 * give-up counter exists to terminate.
 */
describe('withStableViolationTimestamps — catalogId is not part of the match key (D9)', () => {
  const STORED: SoftwarePolicyViolation[] = [{
    type: 'missing',
    rule: { name: 'Google Chrome', minVersion: '120.0' },
    severity: 'high',
    detectedAt: '2026-09-01T00:00:00.000Z',
  }];

  it('carries the stored detectedAt onto a fresh violation that now also has catalogId', () => {
    const next: SoftwarePolicyViolation[] = [{
      type: 'missing',
      rule: { name: 'Google Chrome', minVersion: '120.0', catalogId: 'catalog-abc' },
      severity: 'high',
      detectedAt: '2026-09-10T12:00:00.000Z',
    }];

    const stabilized = withStableViolationTimestamps(next, STORED);

    expect(stabilized[0]?.detectedAt).toBe('2026-09-01T00:00:00.000Z');
    // and the field itself must survive — W03 resolves the install target from it
    expect(stabilized[0]?.rule?.catalogId).toBe('catalog-abc');
  });

  it('is symmetric: a stored violation WITH catalogId still matches a fresh one without', () => {
    const stored: SoftwarePolicyViolation[] = [{
      type: 'missing',
      rule: { name: 'Google Chrome', minVersion: '120.0', catalogId: 'catalog-abc' },
      severity: 'high',
      detectedAt: '2026-09-01T00:00:00.000Z',
    }];
    const next: SoftwarePolicyViolation[] = [{
      type: 'missing',
      rule: { name: 'Google Chrome', minVersion: '120.0' },
      severity: 'high',
      detectedAt: '2026-09-10T12:00:00.000Z',
    }];

    expect(withStableViolationTimestamps(next, stored)[0]?.detectedAt)
      .toBe('2026-09-01T00:00:00.000Z');
  });

  it('still separates violations that differ in a field the fingerprint DOES read', () => {
    const next: SoftwarePolicyViolation[] = [{
      type: 'missing',
      rule: { name: 'Google Chrome', minVersion: '121.0', catalogId: 'catalog-abc' },
      severity: 'high',
      detectedAt: '2026-09-10T12:00:00.000Z',
    }];

    // minVersion changed, so this is a genuinely different requirement and must
    // start its own clock. Without this control the two cases above would pass
    // against a fingerprint that returned a constant.
    expect(withStableViolationTimestamps(next, STORED)[0]?.detectedAt)
      .toBe('2026-09-10T12:00:00.000Z');
  });
});

describe('withStableViolationTimestamps: a wait that a denial started goes on when the denial is taken away (#15435)', () => {
  const [OLD, NEW, NEWER] = ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'] as const;
  const finding = (since?: string, over: Partial<SoftwarePolicyViolation> = {}): SoftwarePolicyViolation => ({
    type: 'unauthorized', severity: 'critical', detectedAt: NEWER,
    software: { name: 'App', version: '1', vendor: null, catalogId: null },
    rule: { name: 'App', list: 'software', ...(since ? { since } : {}) },
    ...over,
  });
  const next = (violation: SoftwarePolicyViolation, previous: unknown) => withStableViolationTimestamps([violation], previous)[0]!;

  it('keeps the later start when an older denial, or none, makes the finding now', () => {
    expect(next(finding(OLD), [finding(NEW)]).waitsSince).toBe(NEW);
    expect(next(finding(), [finding(NEW)]).waitsSince).toBe(NEW);
    expect(next(finding(undefined, { rule: undefined }), [finding(NEW)]).waitsSince).toBe(NEW);
  });

  it('keeps it from pass to pass, and of two copies the later one', () => {
    expect(next(finding(OLD), [finding(OLD, { waitsSince: NEW })]).waitsSince).toBe(NEW);
    expect(next(finding(OLD), [finding(NEW), finding(OLD)]).waitsSince).toBe(NEW);
    expect(next(finding(OLD), [finding(OLD), finding(OLD, { waitsSince: NEW })]).waitsSince).toBe(NEW);
  });

  it('says nothing where the rule started as late, or nothing started later', () => {
    for (const previous of [[finding(OLD)], [finding(NEW)], [finding(OLD, { waitsSince: NEW })], [finding()]]) {
      expect(next(finding(NEW), previous)).not.toHaveProperty('waitsSince');
    }
    expect(next(finding(), [finding()])).not.toHaveProperty('waitsSince');
  });

  it('a damaged start is no start to keep', () => {
    expect(next(finding(OLD), [finding('soon', { waitsSince: 'x' })])).not.toHaveProperty('waitsSince');
  });

  it('keeps nothing for another version, whose finding is new', () => {
    const update = finding(OLD, { software: { name: 'App', version: '2', vendor: null, catalogId: null } });
    expect(next(update, [finding(NEW)])).not.toHaveProperty('waitsSince');
  });
});

describe('sameFindings', () => {
  const found = (name: string, version = '1.0', detectedAt = '2026-09-01T00:00:00.000Z'): SoftwarePolicyViolation =>
    ({ type: 'unauthorized', severity: 'critical', detectedAt, software: { name, version, vendor: null, catalogId: null } });

  it('ignores order, copies and detectedAt', () => {
    expect(sameFindings([found('A'), found('B')], [found('B', '1.0', '2026-09-02T00:00:00.000Z'), found('A')])).toBe(true);
    expect(sameFindings([found('A'), found('A')], [found('A')])).toBe(true);
  });

  it.each([
    ['another title', [found('B')]],
    ['another version', [found('A', '2.0')]],
    ['one more title', [found('A'), found('B')]],
    ['one title less', []],
  ])('tells %s apart', (_what, next) => {
    expect(sameFindings([found('A')], next)).toBe(false);
  });

  it('a damaged stored value is a change, never an error', () => {
    for (const previous of [null, undefined, 'x', {}, [null], [{}], [found('A'), 7]]) {
      expect(sameFindings(previous, [found('A')])).toBe(false);
    }
  });
});
