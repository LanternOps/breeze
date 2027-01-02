import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../constants/errorCodes';
import {
  MAX_FILTER_CONDITIONS,
  MAX_FILTER_DEPTH,
  checkFilterBounds,
  jsonNestingExceeds,
} from './filterBounds';
import {
  automationTargetConfigSchema,
  createDeploymentSchema,
  createSavedFilterSchema,
  deploymentTargetConfigSchema,
  filterConditionGroupSchema,
  filterConditionGroupShapeSchema,
  filterPreviewSchema,
  filterRootSchema,
  updateSavedFilterSchema,
} from './filters';

const leaf = { field: 'hostname', operator: 'equals', value: 'a' };

/** One group holding `count` leaf conditions. */
function flat(count: number) {
  return { operator: 'AND' as const, conditions: Array.from({ length: count }, () => leaf) };
}

/** `groups` condition groups nested inside one another, a leaf at the bottom. */
function nested(groups: number): Record<string, unknown> {
  let node: Record<string, unknown> = { operator: 'AND', conditions: [leaf] };
  for (let i = 1; i < groups; i++) node = { operator: 'OR', conditions: [node] };
  return node;
}

/** The JSON nesting levels (objects and arrays) of `nested(groups)`: two per group, one for the leaf. */
const levelsOf = (groups: number) => groups * 2 + 1;

function issueCodes(result: { success: boolean; error?: { issues: ReadonlyArray<object> } }) {
  return (result.error?.issues ?? []).map((issue) => ('params' in issue ? (issue.params as { code?: string } | undefined)?.code : undefined));
}

describe('filter request limits', () => {
  it('sets one count and one depth limit', () => {
    expect(MAX_FILTER_CONDITIONS).toBe(500);
    expect(MAX_FILTER_DEPTH).toBe(200);
  });

  it(`accepts ${MAX_FILTER_CONDITIONS} conditions and refuses one more`, () => {
    expect(checkFilterBounds(flat(MAX_FILTER_CONDITIONS))).toBeNull();
    expect(checkFilterBounds(flat(MAX_FILTER_CONDITIONS + 1))).toMatchObject({ kind: 'conditions' });
  });

  it('counts conditions at every level, nested groups included', () => {
    // 250 groups of one leaf each, under one root: 250 group entries + 250 leaves.
    const groups = Array.from({ length: MAX_FILTER_CONDITIONS / 2 }, () => ({ operator: 'AND', conditions: [leaf] }));
    expect(checkFilterBounds({ operator: 'OR', conditions: groups })).toBeNull();
    expect(checkFilterBounds({ operator: 'OR', conditions: [...groups, leaf] })).toMatchObject({ kind: 'conditions' });
  });

  it(`accepts nesting of ${MAX_FILTER_DEPTH} levels and refuses deeper`, () => {
    const deepest = Math.floor((MAX_FILTER_DEPTH - 1) / 2);
    expect(levelsOf(deepest)).toBeLessThanOrEqual(MAX_FILTER_DEPTH);
    expect(checkFilterBounds(nested(deepest))).toBeNull();
    expect(levelsOf(deepest + 1)).toBeGreaterThan(MAX_FILTER_DEPTH);
    expect(checkFilterBounds(nested(deepest + 1))).toMatchObject({ kind: 'depth' });
  });

  it('answers for a 10,000-deep filter without recursing', () => {
    expect(() => checkFilterBounds(nested(10_000))).not.toThrow();
    expect(checkFilterBounds(nested(10_000))).toMatchObject({ kind: 'depth' });
  });

  it('measures nesting in objects and arrays alike', () => {
    let deep: unknown = 1;
    for (let i = 0; i < MAX_FILTER_DEPTH; i++) deep = [deep];
    expect(jsonNestingExceeds(deep, MAX_FILTER_DEPTH)).toBe(false);
    expect(jsonNestingExceeds([deep], MAX_FILTER_DEPTH)).toBe(true);
    expect(jsonNestingExceeds({ a: { b: 1 } }, 2)).toBe(false);
    expect(jsonNestingExceeds({ a: { b: {} } }, 2)).toBe(true);
  });

  it('leaves non-objects to the schema', () => {
    expect(checkFilterBounds(null)).toBeNull();
    expect(checkFilterBounds('x')).toBeNull();
  });
});

describe('request schemas apply the filter limits', () => {
  const tooMany = flat(MAX_FILTER_CONDITIONS + 1);
  const tooDeep = nested(10_000);

  it.each([
    ['filterConditionGroupSchema', (v: unknown) => filterConditionGroupSchema.safeParse(v)],
    ['filterRootSchema', (v: unknown) => filterRootSchema.safeParse(v)],
    ['filterPreviewSchema', (v: unknown) => filterPreviewSchema.safeParse({ conditions: v })],
    ['createSavedFilterSchema', (v: unknown) => createSavedFilterSchema.safeParse({ name: 'n', conditions: v })],
    ['updateSavedFilterSchema', (v: unknown) => updateSavedFilterSchema.safeParse({ conditions: v })],
    ['automationTargetConfigSchema', (v: unknown) => automationTargetConfigSchema.safeParse({ type: 'filter', filter: v })],
  ])('%s refuses too many conditions and too deep a filter with FILTER_TOO_LARGE', (_name, parse) => {
    for (const value of [tooMany, tooDeep]) {
      let result: ReturnType<typeof parse> | undefined;
      expect(() => { result = parse(value); }).not.toThrow();
      expect(result!.success).toBe(false);
      expect(issueCodes(result!)).toContain(ERROR_CODES.FILTER_TOO_LARGE);
    }
  });

  it('createDeploymentSchema refuses an oversized target filter', () => {
    const result = createDeploymentSchema.safeParse({
      name: 'd', type: 'script', payload: { type: 'script', scriptId: '00000000-0000-4000-8000-000000000001' },
      targetConfig: { type: 'filter', filter: tooMany }, rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false, retryConfig: {} },
    });
    expect(issueCodes(result)).toContain(ERROR_CODES.FILTER_TOO_LARGE);
  });

  it(`still accepts ${MAX_FILTER_CONDITIONS} conditions`, () => {
    expect(filterConditionGroupSchema.safeParse(flat(MAX_FILTER_CONDITIONS)).success).toBe(true);
  });

  it('still reports a missing filter as missing', () => {
    expect(filterPreviewSchema.safeParse({}).success).toBe(false);
  });
});

describe('stored documents are read without the request limits', () => {
  it('reads a stored rule above the limits with the shape schema', () => {
    expect(filterConditionGroupShapeSchema.safeParse(flat(MAX_FILTER_CONDITIONS + 100)).success).toBe(true);
  });

  it('reads a stored target config above the limits (flow steps are re-read at run time)', () => {
    expect(deploymentTargetConfigSchema.safeParse({ type: 'filter', filter: flat(MAX_FILTER_CONDITIONS + 100) }).success).toBe(true);
  });
});
