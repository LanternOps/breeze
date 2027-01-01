import { describe, expect, it } from 'vitest';
import {
  softwareInventoryBulkSchema,
  softwareInventoryTargetsSchema,
  softwarePolicyStatusFilterSchema,
  normalizeTitleKey,
  titleKeyIdentity,
} from './softwareInventoryBulk';

const titles = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, vendor: null }));
const ORG = '5b3f2c1e-1111-4222-8333-444455556666';

describe('softwareInventoryBulkSchema', () => {
  it('accepts 1000 titles', () => {
    expect(softwareInventoryBulkSchema.safeParse({ action: 'approve', titles: titles(1000) }).success).toBe(true);
  });
  it('rejects 1001', () => {
    expect(softwareInventoryBulkSchema.safeParse({ action: 'approve', titles: titles(1001) }).success).toBe(false);
  });
  it('carries the codes of the questions, each a short string', () => {
    const base = { action: 'deny', titles: titles(1) };
    const confirm = { takeover: 'a'.repeat(64), otherVendors: 'b' };
    expect(softwareInventoryBulkSchema.parse({ ...base, confirm }).confirm).toEqual(confirm);
    expect(softwareInventoryBulkSchema.parse(base)).not.toHaveProperty('confirm');
    for (const bad of [true, { takeover: 1 }, { takeover: 'a'.repeat(129) }]) {
      expect(softwareInventoryBulkSchema.safeParse({ ...base, confirm: bad }).success).toBe(false);
    }
  });
  it('rejects an empty titles array', () => {
    expect(softwareInventoryBulkSchema.safeParse({ action: 'deny', titles: [] }).success).toBe(false);
  });
  it('rejects an unknown action', () => {
    expect(softwareInventoryBulkSchema.safeParse({ action: 'purge', titles: titles(1) }).success).toBe(false);
  });
  it('vendor null and "" are one key after normalization', () => {
    expect(normalizeTitleKey({ name: ' Zoom ', vendor: '  ' })).toEqual({ name: 'Zoom', vendor: null });
    expect(normalizeTitleKey({ name: 'Zoom' }).vendor).toBeNull();
    expect(titleKeyIdentity({ name: 'Zoom', vendor: null })).toBe(titleKeyIdentity({ name: 'zoom', vendor: '' }));
    const parsed = softwareInventoryBulkSchema.parse({ action: 'clear', titles: [{ name: 'Zoom', vendor: '' }] });
    expect(parsed.titles[0]).toEqual({ name: 'Zoom', vendor: null });
  });
  it('targets rejects 1001 excluded', () => {
    const base = { query: { orgId: ORG }, action: 'approve' };
    expect(softwareInventoryTargetsSchema.safeParse({ ...base, excluded: titles(1000) }).success).toBe(true);
    expect(softwareInventoryTargetsSchema.safeParse({ ...base, excluded: titles(1001) }).success).toBe(false);
    expect(softwareInventoryTargetsSchema.parse(base).excluded).toEqual([]);
  });
  it('policyStatus accepts each of the four values and rejects others', () => {
    for (const v of ['no_policy', 'allowed', 'blocked', 'audit']) {
      expect(softwarePolicyStatusFilterSchema.safeParse(v).success).toBe(true);
    }
    expect(softwarePolicyStatusFilterSchema.safeParse('other').success).toBe(false);
  });
});
